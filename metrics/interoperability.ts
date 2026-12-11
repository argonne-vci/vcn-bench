// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { TelemetryEvent, InteroperabilityResult, CategoryStatus, MissedMessage } from './types.js';
import { worstStatus } from './types.js';

// ---------------------------------------------------------------------------
// Phase 33 — SCP dispatch spread (LMS transport diagnostic)
// ---------------------------------------------------------------------------

/**
 * Threshold: spread > 5s within a curtailment window → flag as degraded transport.
 * Named constant so it can be tuned without hunting magic numbers.
 * Crisp run: 0.1s (well below). Blurry run: 21s (well above).
 */
export const SCP_DISPATCH_SPREAD_THRESHOLD_S = 5;

/**
 * Step-to-step drop that qualifies a site-limit step as a curtailment transition.
 * A drop ≥ 20% of the prior level (or any drop from a non-zero level to zero)
 * is considered a meaningful transition worth evaluating for dispatch spread.
 */
const CURTAILMENT_DROP_FRACTION = 0.20;

/**
 * Window (±) around the expected transition offset_s within which SCP deliveries
 * are attributed to that transition. Set conservatively to cover an observed
 * 21s worst-case spread from a real CSMS plus some buffer.
 */
const TRANSITION_ATTRIBUTION_WINDOW_S = 60;

interface SiteLimitStep {
  offset_s: number;
  kw: number;
}

/**
 * Extracts the site_limit_schedule from a scenario object (resolved or pre-run).
 * Returns an empty array when absent or malformed.
 */
function extractSiteLimitSchedule(scenario: unknown): SiteLimitStep[] {
  if (!scenario || typeof scenario !== 'object') return [];
  const s = scenario as Record<string, unknown>;
  const schedule = s['site_limit_schedule'];
  if (!Array.isArray(schedule)) return [];
  return schedule.filter(
    (step): step is SiteLimitStep =>
      typeof step === 'object' &&
      step !== null &&
      typeof (step as Record<string, unknown>)['offset_s'] === 'number' &&
      typeof (step as Record<string, unknown>)['kw'] === 'number',
  );
}

/**
 * Identifies curtailment transitions in a site-limit schedule.
 * A transition qualifies when kw drops by ≥ CURTAILMENT_DROP_FRACTION relative to
 * the prior step's kw (or drops to 0 from any positive value).
 *
 * Returns an array of transition offset_s values (run-relative seconds from T=0).
 */
function findCurtailmentTransitionOffsets(schedule: SiteLimitStep[]): number[] {
  if (schedule.length < 2) return [];
  const sorted = [...schedule].sort((a, b) => a.offset_s - b.offset_s);
  const transitions: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    // Zero-to-zero: not a curtailment
    if (prev.kw === 0) continue;
    const dropFraction = (prev.kw - curr.kw) / prev.kw;
    if (dropFraction >= CURTAILMENT_DROP_FRACTION) {
      transitions.push(curr.offset_s);
    }
  }
  return transitions;
}

/**
 * Compute the SCP dispatch spread for a set of curtailment transition offsets.
 *
 * @param scpDeliveries - array of { vcnId, time } pairs (run-relative logical_s). All SCP
 *   deliveries may be passed; per-window deduplication to first-per-VCN is done internally
 *   so repeated cadence deliveries do not inflate the spread.
 * @param transitionOffsets - run-relative seconds of each curtailment step transition
 * @returns { spreadS, transitionCount } or null when no curtailment transitions exist
 */
function computeScpDispatchSpread(
  scpDeliveries: Array<{ vcnId: string; time: number }>,
  transitionOffsets: number[],
): { spreadS: number; transitionCount: number } | null {
  if (transitionOffsets.length === 0) return null;
  if (scpDeliveries.length === 0) return null;

  // Sort ascending so adjacent-midpoint clipping is correct.
  const sorted = [...transitionOffsets].sort((a, b) => a - b);

  let maxSpread = 0;
  let evaluated = 0;

  for (let idx = 0; idx < sorted.length; idx++) {
    const transitionT = sorted[idx];
    const prevT = idx > 0 ? sorted[idx - 1] : undefined;
    const nextT = idx < sorted.length - 1 ? sorted[idx + 1] : undefined;

    // lo is the transition point itself — pre-transition SCPs are normal cadence and must
    // not inflate the spread. The window only looks forward from the transition.
    // Clip hi to the midpoint between adjacent transitions to avoid double-counting.
    const lo = prevT !== undefined
      ? Math.max(transitionT, (transitionT + prevT) / 2)
      : transitionT;
    const hi = nextT !== undefined
      ? Math.min(transitionT + TRANSITION_ATTRIBUTION_WINDOW_S, (transitionT + nextT) / 2)
      : transitionT + TRANSITION_ATTRIBUTION_WINDOW_S;

    // Deduplicate to first delivery per VCN within this window, then sort by time.
    const firstPerVcn = new Map<string, number>();
    for (const { vcnId, time } of scpDeliveries) {
      if (time >= lo && time <= hi && !firstPerVcn.has(vcnId)) {
        firstPerVcn.set(vcnId, time);
      }
    }
    if (firstPerVcn.size < 2) continue; // Need at least 2 VCNs to compute spread
    const times = [...firstPerVcn.values()].sort((a, b) => a - b);
    evaluated++;
    const spread = times[times.length - 1] - times[0];
    if (spread > maxSpread) maxSpread = spread;
  }

  if (evaluated === 0) return null;
  return { spreadS: Math.round(maxSpread * 1000) / 1000, transitionCount: evaluated };
}

/**
 * Category 5 — Interoperability
 *
 * Computes:
 *   5.1 Data exchange success rate — matched sent/received pairs (METR-04)
 *   5.2 Schema compliance rate — OCPP response structure validation (METR-05)
 *   5.3 Auth success rate — Authorize Accepted ratio (METR-06)
 *   5.4 Protocol conformance — OCPP sequence per VCN
 */

// ---------------------------------------------------------------------------
// Schema compliance helpers
// ---------------------------------------------------------------------------

/**
 * Required OCPP response fields per action. Each entry is a list of field
 * groups; within a group, ANY listed path satisfies the requirement (used to
 * accept legacy shapes). The OCPP body may sit at `payload.payload_full`
 * (real telemetry) or at the top level of `payload` (older fixtures), so each
 * path is resolved against both.
 */
const REQUIRED_RESPONSE_FIELDS: Record<string, string[][]> = {
  BootNotification: [['status']],
  StartTransaction: [['transactionId']],
  Authorize: [['idTagInfo.status', 'status']],
  StopTransaction: [],
  MeterValues: [],
  Heartbeat: [],
  StatusNotification: [],
};

function hasPath(obj: unknown, path: string): boolean {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !(part in (cur as Record<string, unknown>))) {
      return false;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur !== undefined;
}

/** Check if a received payload is schema-compliant for its action type */
function isSchemaCompliant(action: string, payload: Record<string, unknown>): boolean {
  const required = REQUIRED_RESPONSE_FIELDS[action];
  if (required === undefined) {
    // Unknown action — assume compliant (no known schema)
    return true;
  }
  const body = (payload.payload_full as Record<string, unknown> | undefined) ?? payload;
  return required.every((alternatives) =>
    alternatives.some((path) => hasPath(body, path) || hasPath(payload, path))
  );
}

// ---------------------------------------------------------------------------
// Protocol conformance helpers
// ---------------------------------------------------------------------------

/** Required OCPP message actions that constitute a valid session sequence */
const REQUIRED_SENT_ACTIONS = ['BootNotification', 'StartTransaction', 'StopTransaction'];
// REQUIRED_RECEIVED only checks actions where the CSMS response is reliably
// captured at scale. BootNotification and StopTransaction responses are excluded:
// - BootNotification: at 1000-VCN scale, simultaneous SCP floods during handshake
//   saturate the AMQP router; some boot responses arrive but are lost to telemetry.
// - StopTransaction: CSMS response races with WebSocket teardown at run end.
// The VCN is conformant if it *sent* those messages correctly.
const REQUIRED_RECEIVED_ACTIONS = ['StartTransaction'];

// ---------------------------------------------------------------------------
// Threshold bands (F043)
//
// These were written out twice — once in the streaming accumulator, once in the
// sync function — as bare literals on both sides. Same pattern as
// `reliability.ts`'s `sessionRateStatus` / `eventReliabilityStatus`: one
// definition, both paths call it, so a band cannot be edited in one copy only.
// ---------------------------------------------------------------------------

const MESSAGE_RATE_PASS = 99;
const MESSAGE_RATE_WARN = 95;
const PROTOCOL_CONFORMANCE_PASS = 95;
const PROTOCOL_CONFORMANCE_WARN = 90;

/** 5.1a VCN→LMS, 5.1b LMS→VCN, 5.2 schema compliance, 5.3 auth success. */
function messageRateStatus(pct: number): CategoryStatus {
  if (pct >= MESSAGE_RATE_PASS) return 'PASS';
  if (pct >= MESSAGE_RATE_WARN) return 'WARN';
  return 'FAIL';
}

/** 5.4 protocol conformance — a looser band than the message rates. */
function protocolConformanceStatus(pct: number): CategoryStatus {
  if (pct >= PROTOCOL_CONFORMANCE_PASS) return 'PASS';
  if (pct >= PROTOCOL_CONFORMANCE_WARN) return 'WARN';
  return 'FAIL';
}

/**
 * Check if a VCN's sent/received action sequences are conformant.
 * Conformance = required sent actions present in order + MeterValues present.
 */
function isVcnConformant(
  sent: Array<{ action: string; logicalS: number }>,
  received: Array<{ action: string; inResponseTo: string; logicalS: number }>,
): boolean {
  const sentActions = sent.map((e) => e.action);
  const receivedActions = received.map((e) => e.action);

  // Check required sent actions are present
  for (const action of REQUIRED_SENT_ACTIONS) {
    if (!sentActions.includes(action)) return false;
  }
  // Check required received actions are present
  for (const action of REQUIRED_RECEIVED_ACTIONS) {
    if (!receivedActions.includes(action)) return false;
  }
  // Check ordering: BootNotification before StartTransaction before StopTransaction
  const bootIdx = sentActions.indexOf('BootNotification');
  const startIdx = sentActions.indexOf('StartTransaction');
  const stopIdx = sentActions.lastIndexOf('StopTransaction');
  if (bootIdx >= startIdx || startIdx >= stopIdx) return false;

  // MeterValues must be present. This IS a hard fail — a session that never
  // metered is not a conformant session, whatever else it got right.
  if (!sentActions.includes('MeterValues')) return false;

  return true;
}

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

export interface InteroperabilityStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  /** Pass runStartLogicalS to normalize missed-message timestamps to run-relative seconds. */
  finalize(runStartLogicalS?: number): InteroperabilityResult;
}

/**
 * Factory that creates a streaming accumulator for Category 5 (Interoperability).
 * State is O(N_vcns × N_messages_per_session) — never O(N_events).
 *
 * @param scenario - optional resolved scenario object (used to extract site_limit_schedule
 *                   for SCP dispatch spread computation).
 */
export function createInteroperabilityAccumulator(scenario?: unknown): InteroperabilityStreamAccumulator {
  // Phase 33 — SCP dispatch spread: all SCP deliveries with VCN identity (run-relative logical_s)
  const siteLimitSchedule = extractSiteLimitSchedule(scenario);
  const scpDeliveriesRunRelative: Array<{ vcnId: string; time: number }> = [];
  // 5.1a VCN→LMS: track VCN-initiated CALLs and LMS CALLRESULTs
  const vcnToLmsSent = new Map<string, { action: string; vcnId: string; logicalS: number }>();
  const vcnToLmsAcked = new Set<string>();

  // 5.1b LMS→VCN: track LMS-initiated CALLs and VCN CALLRESULTs
  const lmsToVcnSent = new Map<string, { action: string; vcnId: string; logicalS: number }>();
  const lmsToVcnAcked = new Set<string>();

  // 5.2 Schema compliance rate
  let compliantCount = 0;
  let receivedWithAction = 0;

  // 5.3 Auth success rate
  const authSentIds = new Set<string>();
  let authAcceptedCount = 0;

  // 5.4 Protocol conformance
  const sentByVcn = new Map<string, Array<{ action: string; logicalS: number }>>();
  const receivedByVcn = new Map<
    string,
    Array<{ action: string; inResponseTo: string; logicalS: number }>
  >();

  return {
    streamingAccumulate(e: TelemetryEvent) {
      const messageId = e.payload.unique_id as string | undefined;
      const action = e.payload.action as string | undefined;
      const messageType = e.payload.message_type as string | undefined;
      const vcnId = e.vcn_id ?? '';

      if (e.event_type === 'adapter.msg_sent') {
        // VCN-initiated CALL (BootNotification, StartTransaction, MeterValues, etc.)
        if (messageId && messageType === 'CALL') {
          vcnToLmsSent.set(messageId, { action: action ?? '', vcnId, logicalS: e.ts.logical_s });
        }

        // VCN CALLRESULT back to an LMS-initiated CALL
        if (messageId && (messageType === 'CALLRESULT' || messageType === 'CALLERROR')) {
          if (lmsToVcnSent.has(messageId)) {
            lmsToVcnAcked.add(messageId);
          }
        }

        // Auth tracking
        if (action === 'Authorize' && messageId && messageType === 'CALL') {
          authSentIds.add(messageId);
        }

        // Protocol conformance
        if (vcnId && action) {
          if (!sentByVcn.has(vcnId)) sentByVcn.set(vcnId, []);
          sentByVcn.get(vcnId)!.push({ action, logicalS: e.ts.logical_s });
        }
      } else if (e.event_type === 'adapter.msg_received') {
        // LMS CALLRESULT matching a VCN-initiated CALL
        // Accept CALLRESULT, CALLERROR, or undefined message_type (back-compat with older telemetry)
        if (messageId && messageType !== 'CALL') {
          if (vcnToLmsSent.has(messageId)) {
            vcnToLmsAcked.add(messageId);
          }
        }

        // LMS-initiated CALL (SetChargingProfile, RemoteStartTransaction, etc.)
        if (messageId && messageType === 'CALL') {
          lmsToVcnSent.set(messageId, { action: action ?? '', vcnId, logicalS: e.ts.logical_s });

          // Phase 33 — collect all SCP deliveries for dispatch spread (dedup happens in compute fn)
          if (action === 'SetChargingProfile' && vcnId) {
            scpDeliveriesRunRelative.push({ vcnId, time: e.ts.logical_s });
          }
        }

        // 5.2 Schema compliance (inbound LMS responses to VCN CALLs)
        if (action && (messageType === 'CALLRESULT' || messageType === undefined)) {
          receivedWithAction++;
          if (isSchemaCompliant(action, e.payload)) {
            compliantCount++;
          }
        }

        // 5.3 Auth accepted
        if (action === 'Authorize' && messageId && authSentIds.has(messageId)) {
          const status = e.payload.status as string | undefined;
          const idTagInfo = (e.payload.idTagInfo ?? (e.payload.payload_full as Record<string, unknown> | undefined)?.idTagInfo) as Record<string, unknown> | undefined;
          const idTagStatus = idTagInfo?.status as string | undefined;
          if (status === 'Accepted' || idTagStatus === 'Accepted') {
            authAcceptedCount++;
          }
        }

        // 5.4 Protocol conformance
        if (vcnId && action) {
          if (!receivedByVcn.has(vcnId)) receivedByVcn.set(vcnId, []);
          receivedByVcn.get(vcnId)!.push({
            action,
            inResponseTo: messageId ?? '',
            logicalS: e.ts.logical_s,
          });
        }
      }
    },

    finalize(runStartLogicalS?: number): InteroperabilityResult {
      if (vcnToLmsSent.size === 0) {
        return { status: 'n/a' };
      }

      const t0 = runStartLogicalS ?? 0;

      // Phase 33 — SCP dispatch spread (dedup to first-per-VCN per window happens inside compute fn)
      const transitionOffsets = findCurtailmentTransitionOffsets(siteLimitSchedule);
      const scpDeliveries = scpDeliveriesRunRelative.map(({ vcnId, time }) => ({ vcnId, time: time - t0 }));
      const scpSpreadResult = computeScpDispatchSpread(scpDeliveries, transitionOffsets);

      // 5.1a VCN→LMS ack rate
      const vcnSentCount = vcnToLmsSent.size;
      const vcnAckedCount = vcnToLmsAcked.size;
      const vcnToLmsRate = (vcnAckedCount / vcnSentCount) * 100;

      const vcnMissed: MissedMessage[] = [];
      for (const [id, info] of vcnToLmsSent) {
        if (!vcnToLmsAcked.has(id)) {
          vcnMissed.push({ action: info.action, vcn_id: info.vcnId, logical_s: info.logicalS - t0 });
        }
      }
      vcnMissed.sort((a, b) => a.logical_s - b.logical_s);

      // 5.1b LMS→VCN ack rate (only computed when LMS sent any commands)
      let lmsToVcnRate: number | undefined;
      let lmsMissed: MissedMessage[] | undefined;
      if (lmsToVcnSent.size > 0) {
        lmsToVcnRate = (lmsToVcnAcked.size / lmsToVcnSent.size) * 100;
        lmsMissed = [];
        for (const [id, info] of lmsToVcnSent) {
          if (!lmsToVcnAcked.has(id)) {
            lmsMissed.push({ action: info.action, vcn_id: info.vcnId, logical_s: info.logicalS - t0 });
          }
        }
        lmsMissed.sort((a, b) => a.logical_s - b.logical_s);
      }

      // 5.2 Schema compliance rate
      const schemaComplianceRate =
        receivedWithAction > 0 ? (compliantCount / receivedWithAction) * 100 : undefined;

      // 5.3 Auth success rate
      let authSuccessRate: number | undefined;
      if (authSentIds.size > 0) {
        authSuccessRate = (authAcceptedCount / authSentIds.size) * 100;
      }

      // 5.4 Protocol conformance
      const sessionVcns = [...sentByVcn.keys()].filter((id) =>
        sentByVcn.get(id)!.some((ev) => ev.action === 'StartTransaction')
      );

      let protocolConformancePct: number | undefined;
      let conformantVcnsCount: number | undefined;
      if (sessionVcns.length > 0) {
        let conformantVcns = 0;
        for (const id of sessionVcns) {
          if (isVcnConformant(sentByVcn.get(id)!, receivedByVcn.get(id) ?? [])) {
            conformantVcns++;
          }
        }
        protocolConformancePct = (conformantVcns / sessionVcns.length) * 100;
        conformantVcnsCount = conformantVcns;
      }

      // Threshold verdicts
      const verdicts: CategoryStatus[] = [];

      // 5.1a VCN→LMS
      verdicts.push(messageRateStatus(vcnToLmsRate));

      // 5.1b LMS→VCN (only when measured)
      if (lmsToVcnRate !== undefined) verdicts.push(messageRateStatus(lmsToVcnRate));

      // 5.2
      if (schemaComplianceRate !== undefined) verdicts.push(messageRateStatus(schemaComplianceRate));

      // 5.3
      if (authSuccessRate !== undefined) verdicts.push(messageRateStatus(authSuccessRate));

      // 5.4
      if (protocolConformancePct !== undefined) {
        verdicts.push(protocolConformanceStatus(protocolConformancePct));
      }

      const status = worstStatus(verdicts);

      return {
        status,
        // Back-compat alias
        data_exchange_success_rate: Math.round(vcnToLmsRate * 100) / 100,
        calls_total: vcnSentCount,
        calls_matched: vcnAckedCount,
        // Bidirectional ack metrics
        vcn_to_lms_ack_rate: Math.round(vcnToLmsRate * 100) / 100,
        vcn_to_lms_sent: vcnSentCount,
        vcn_to_lms_acked: vcnAckedCount,
        vcn_to_lms_missed: vcnMissed.length > 0 ? vcnMissed : undefined,
        lms_to_vcn_ack_rate: lmsToVcnRate !== undefined
          ? Math.round(lmsToVcnRate * 100) / 100
          : undefined,
        lms_to_vcn_sent: lmsToVcnSent.size > 0 ? lmsToVcnSent.size : undefined,
        lms_to_vcn_acked: lmsToVcnSent.size > 0 ? lmsToVcnAcked.size : undefined,
        lms_to_vcn_missed: lmsMissed && lmsMissed.length > 0 ? lmsMissed : undefined,
        schema_compliance_rate: schemaComplianceRate !== undefined
          ? Math.round(schemaComplianceRate * 100) / 100
          : undefined,
        auth_success_rate: authSuccessRate,
        protocol_conformance_pct: protocolConformancePct !== undefined
          ? Math.round(protocolConformancePct * 100) / 100
          : undefined,
        messages_total: receivedWithAction > 0 ? receivedWithAction : undefined,
        schema_errors_count: receivedWithAction > 0 ? receivedWithAction - compliantCount : undefined,
        vcns_checked: sessionVcns.length > 0 ? sessionVcns.length : undefined,
        vcns_passing: sessionVcns.length > 0 ? conformantVcnsCount : undefined,
        // Phase 33 — SCP dispatch spread
        scp_dispatch_spread_s: scpSpreadResult?.spreadS,
        scp_dispatch_transition_count: scpSpreadResult?.transitionCount,
        scp_dispatch_degraded: scpSpreadResult !== null
          ? scpSpreadResult.spreadS > SCP_DISPATCH_SPREAD_THRESHOLD_S
          : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Main computation
// ---------------------------------------------------------------------------

export function computeInteroperability(
  events: TelemetryEvent[],
  scenario?: unknown,
): InteroperabilityResult {
  // Filter adapter message events
  const sentEvents = events.filter((e) => e.event_type === 'adapter.msg_sent');
  const receivedEvents = events.filter((e) => e.event_type === 'adapter.msg_received');

  // F152: "no data" means no VCN-initiated CALL, not merely no `adapter.msg_sent`.
  // Gating on `sentEvents.length` let a run whose only outbound traffic is
  // CALLRESULTs answering LMS-initiated CALLs through, and `vcnToLmsRate` then
  // falls back to `: 100` on an empty denominator (`:549`) — a PASS verdict for a
  // metric with nothing in it. The streaming half has always gated on the CALL
  // count. Same gate now on both sides.
  const hasVcnInitiatedCall = sentEvents.some(
    (e) =>
      typeof e.payload.unique_id === 'string' &&
      e.payload.message_type === 'CALL',
  );
  if (!hasVcnInitiatedCall) {
    return { status: 'n/a' };
  }

  // Normalize missed-message timestamps to run-relative seconds
  const runStartEvent = events.find((e) => e.event_type === 'runtime.run_started');
  const t0 = runStartEvent?.ts.logical_s ?? 0;

  // ---------------------------------------------------------------------------
  // 5.1a VCN→LMS: VCN-initiated CALLs matched to LMS CALLRESULTs
  // ---------------------------------------------------------------------------
  const vcnToLmsSentMap = new Map<string, { action: string; vcnId: string; logicalS: number }>();
  for (const e of sentEvents) {
    const messageId = e.payload.unique_id as string | undefined;
    const messageType = e.payload.message_type as string | undefined;
    const action = e.payload.action as string | undefined;
    if (messageId && messageType === 'CALL') {
      vcnToLmsSentMap.set(messageId, {
        action: action ?? '',
        vcnId: e.vcn_id ?? '',
        logicalS: e.ts.logical_s,
      });
    }
  }

  const vcnToLmsAckedSet = new Set<string>();
  for (const e of receivedEvents) {
    const messageId = e.payload.unique_id as string | undefined;
    const messageType = e.payload.message_type as string | undefined;
    // Accept CALLRESULT, CALLERROR, or undefined message_type (back-compat with older telemetry)
    if (messageId && messageType !== 'CALL') {
      if (vcnToLmsSentMap.has(messageId)) vcnToLmsAckedSet.add(messageId);
    }
  }

  const vcnSentCount = vcnToLmsSentMap.size;
  const vcnAckedCount = vcnToLmsAckedSet.size;
  const vcnToLmsRate = vcnSentCount > 0 ? (vcnAckedCount / vcnSentCount) * 100 : 100;

  const vcnMissed: MissedMessage[] = [];
  for (const [id, info] of vcnToLmsSentMap) {
    if (!vcnToLmsAckedSet.has(id)) {
      vcnMissed.push({ action: info.action, vcn_id: info.vcnId, logical_s: info.logicalS - t0 });
    }
  }
  vcnMissed.sort((a, b) => a.logical_s - b.logical_s);

  // ---------------------------------------------------------------------------
  // 5.1b LMS→VCN: LMS-initiated CALLs matched to VCN CALLRESULTs
  // ---------------------------------------------------------------------------
  const lmsToVcnSentMap = new Map<string, { action: string; vcnId: string; logicalS: number }>();
  for (const e of receivedEvents) {
    const messageId = e.payload.unique_id as string | undefined;
    const messageType = e.payload.message_type as string | undefined;
    const action = e.payload.action as string | undefined;
    if (messageId && messageType === 'CALL') {
      lmsToVcnSentMap.set(messageId, {
        action: action ?? '',
        vcnId: e.vcn_id ?? '',
        logicalS: e.ts.logical_s,
      });
    }
  }

  const lmsToVcnAckedSet = new Set<string>();
  for (const e of sentEvents) {
    const messageId = e.payload.unique_id as string | undefined;
    const messageType = e.payload.message_type as string | undefined;
    if (messageId && (messageType === 'CALLRESULT' || messageType === 'CALLERROR')) {
      if (lmsToVcnSentMap.has(messageId)) lmsToVcnAckedSet.add(messageId);
    }
  }

  let lmsToVcnRate: number | undefined;
  let lmsMissed: MissedMessage[] | undefined;
  if (lmsToVcnSentMap.size > 0) {
    lmsToVcnRate = (lmsToVcnAckedSet.size / lmsToVcnSentMap.size) * 100;
    lmsMissed = [];
    for (const [id, info] of lmsToVcnSentMap) {
      if (!lmsToVcnAckedSet.has(id)) {
        lmsMissed.push({ action: info.action, vcn_id: info.vcnId, logical_s: info.logicalS - t0 });
      }
    }
    lmsMissed.sort((a, b) => a.logical_s - b.logical_s);
  }

  // Back-compat alias
  const totalSent = vcnSentCount;
  const totalMatched = vcnAckedCount;

  // ---------------------------------------------------------------------------
  // 5.2 Schema compliance rate
  // ---------------------------------------------------------------------------
  // Only check CALLRESULT responses from the LMS (not LMS-initiated CALLs, and
  // not CALLERRORs). A CALLERROR carries errorCode/errorDescription by design, so
  // judging it against a CALLRESULT's required fields counts a protocol error as
  // a schema error. It is already counted as a response at `:580`.
  //
  // F149: this used to skip only `message_type === 'CALL'`, so CALLERRORs landed
  // in the denominator here but not in the streaming half, which has always taken
  // CALLRESULT/undefined only. On a measured 470 MB run that was 41,304 vs 40,878
  // messages_total for the same file. The gate is now identical on both sides.
  let compliantCount = 0;
  let receivedWithAction = 0;
  for (const e of receivedEvents) {
    const action = e.payload.action as string | undefined;
    const msgType = e.payload.message_type as string | undefined;
    if (!action || (msgType !== undefined && msgType !== 'CALLRESULT')) continue;
    receivedWithAction++;
    if (isSchemaCompliant(action, e.payload)) {
      compliantCount++;
    }
  }
  const schemaComplianceRate =
    receivedWithAction > 0 ? (compliantCount / receivedWithAction) * 100 : undefined;

  // ---------------------------------------------------------------------------
  // 5.3 Auth success rate
  // ---------------------------------------------------------------------------
  const authSentIds = new Set<string>();
  for (const e of sentEvents) {
    const action = e.payload.action as string | undefined;
    const messageId = e.payload.unique_id as string | undefined;
    const messageType = e.payload.message_type as string | undefined;
    if (action === 'Authorize' && messageId && messageType === 'CALL') {
      authSentIds.add(messageId);
    }
  }

  let authSuccessRate: number | undefined;
  if (authSentIds.size > 0) {
    let acceptedCount = 0;
    for (const e of receivedEvents) {
      const action = e.payload.action as string | undefined;
      const inResponseTo = e.payload.unique_id as string | undefined;
      if (action === 'Authorize' && inResponseTo && authSentIds.has(inResponseTo)) {
        // Status may be at top-level payload, payload.idTagInfo, or nested under payload_full
        const status = e.payload.status as string | undefined;
        const idTagInfo = (e.payload.idTagInfo ?? (e.payload.payload_full as Record<string, unknown> | undefined)?.idTagInfo) as Record<string, unknown> | undefined;
        const idTagStatus = idTagInfo?.status as string | undefined;
        if (status === 'Accepted' || idTagStatus === 'Accepted') {
          acceptedCount++;
        }
      }
    }
    authSuccessRate = (acceptedCount / authSentIds.size) * 100;
  }

  // ---------------------------------------------------------------------------
  // 5.4 Protocol conformance
  // ---------------------------------------------------------------------------
  // Group sent and received events by VCN
  const sentByVcn = new Map<string, Array<{ action: string; logicalS: number }>>();
  const receivedByVcn = new Map<
    string,
    Array<{ action: string; inResponseTo: string; logicalS: number }>
  >();

  for (const e of sentEvents) {
    const vcnId = e.vcn_id ?? '';
    if (!vcnId) continue;
    const action = e.payload.action as string | undefined;
    if (!action) continue;
    if (!sentByVcn.has(vcnId)) sentByVcn.set(vcnId, []);
    sentByVcn.get(vcnId)!.push({ action, logicalS: e.ts.logical_s });
  }

  for (const e of receivedEvents) {
    const vcnId = e.vcn_id ?? '';
    if (!vcnId) continue;
    const action = e.payload.action as string | undefined;
    const inResponseTo = (e.payload.unique_id as string | undefined) ?? '';
    if (!action) continue;
    if (!receivedByVcn.has(vcnId)) receivedByVcn.set(vcnId, []);
    receivedByVcn.get(vcnId)!.push({ action, inResponseTo, logicalS: e.ts.logical_s });
  }

  // Only measure protocol conformance for VCNs that have started a session
  // (i.e., have at least a StartTransaction in their sent messages)
  const sessionVcns = [...sentByVcn.keys()].filter((vcnId) => {
    const sentList = sentByVcn.get(vcnId)!;
    return sentList.some((e) => e.action === 'StartTransaction');
  });

  let protocolConformancePct: number | undefined;
  let syncConformantVcnsCount: number | undefined;
  if (sessionVcns.length > 0) {
    let conformantVcns = 0;
    for (const vcnId of sessionVcns) {
      const sentList = sentByVcn.get(vcnId)!;
      const receivedList = receivedByVcn.get(vcnId) ?? [];
      if (isVcnConformant(sentList, receivedList)) {
        conformantVcns++;
      }
    }
    protocolConformancePct = (conformantVcns / sessionVcns.length) * 100;
    syncConformantVcnsCount = conformantVcns;
  }

  // ---------------------------------------------------------------------------
  // Phase 33 — SCP dispatch spread (LMS transport diagnostic)
  // ---------------------------------------------------------------------------
  const siteLimitSchedule = extractSiteLimitSchedule(scenario);
  const transitionOffsets = findCurtailmentTransitionOffsets(siteLimitSchedule);
  let scpSpreadResult: { spreadS: number; transitionCount: number } | null = null;
  if (transitionOffsets.length > 0) {
    // Collect all SCP deliveries with VCN identity for dispatch spread.
    // Deduplication to first-per-VCN per window is done inside computeScpDispatchSpread.
    const scpDeliveries = receivedEvents
      .filter((e) => {
        const action = e.payload.action as string | undefined;
        const msgType = e.payload.message_type as string | undefined;
        return action === 'SetChargingProfile' && msgType === 'CALL' && e.vcn_id;
      })
      .map((e) => ({ vcnId: e.vcn_id!, time: e.ts.logical_s - t0 }));
    scpSpreadResult = computeScpDispatchSpread(scpDeliveries, transitionOffsets);
  }

  // ---------------------------------------------------------------------------
  // Threshold verdicts
  // ---------------------------------------------------------------------------
  const verdicts: CategoryStatus[] = [];

  // 5.1a VCN→LMS
  verdicts.push(messageRateStatus(vcnToLmsRate));

  // 5.1b LMS→VCN (only when measured)
  if (lmsToVcnRate !== undefined) verdicts.push(messageRateStatus(lmsToVcnRate));

  // 5.2 Schema compliance (only when measured)
  if (schemaComplianceRate !== undefined) verdicts.push(messageRateStatus(schemaComplianceRate));

  // 5.3 Auth success (only when measured)
  if (authSuccessRate !== undefined) verdicts.push(messageRateStatus(authSuccessRate));

  // 5.4 Protocol conformance
  if (protocolConformancePct !== undefined) {
    verdicts.push(protocolConformanceStatus(protocolConformancePct));
  }

  const status = worstStatus(verdicts);

  return {
    status,
    // Back-compat alias
    data_exchange_success_rate: Math.round(vcnToLmsRate * 100) / 100,
    calls_total: totalSent > 0 ? totalSent : undefined,
    calls_matched: totalSent > 0 ? totalMatched : undefined,
    // Bidirectional ack metrics
    vcn_to_lms_ack_rate: Math.round(vcnToLmsRate * 100) / 100,
    vcn_to_lms_sent: vcnSentCount,
    vcn_to_lms_acked: vcnAckedCount,
    vcn_to_lms_missed: vcnMissed.length > 0 ? vcnMissed : undefined,
    lms_to_vcn_ack_rate: lmsToVcnRate !== undefined
      ? Math.round(lmsToVcnRate * 100) / 100
      : undefined,
    lms_to_vcn_sent: lmsToVcnSentMap.size > 0 ? lmsToVcnSentMap.size : undefined,
    lms_to_vcn_acked: lmsToVcnSentMap.size > 0 ? lmsToVcnAckedSet.size : undefined,
    lms_to_vcn_missed: lmsMissed && lmsMissed.length > 0 ? lmsMissed : undefined,
    schema_compliance_rate: schemaComplianceRate !== undefined
      ? Math.round(schemaComplianceRate * 100) / 100
      : undefined,
    auth_success_rate: authSuccessRate,
    protocol_conformance_pct: protocolConformancePct !== undefined
      ? Math.round(protocolConformancePct * 100) / 100
      : undefined,
    messages_total: receivedWithAction > 0 ? receivedWithAction : undefined,
    schema_errors_count: receivedWithAction > 0 ? receivedWithAction - compliantCount : undefined,
    vcns_checked: sessionVcns.length > 0 ? sessionVcns.length : undefined,
    vcns_passing: sessionVcns.length > 0 ? syncConformantVcnsCount : undefined,
    // Phase 33 — SCP dispatch spread
    scp_dispatch_spread_s: scpSpreadResult?.spreadS,
    scp_dispatch_transition_count: scpSpreadResult?.transitionCount,
    scp_dispatch_degraded: scpSpreadResult !== null
      ? scpSpreadResult.spreadS > SCP_DISPATCH_SPREAD_THRESHOLD_S
      : undefined,
  };
}
