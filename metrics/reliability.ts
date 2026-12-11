// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Category 1 — Reliability
 *
 * Computes:
 *   1.1 Control service uptime     (fleet.availability_snapshot)
 *   1.2 Event response reliability (dispatch.command_sent / dispatch.power_confirmed)
 *   1.3 Session start success rate (vcn.state_transition → ACTIVE)
 *   1.4 Session stop success rate  (OCPP StopTransaction sent → CALLRESULT, by
 *                                   unique_id; vcn.state_transition only as a
 *                                   fallback for runs with no OCPP layer — F130)
 *   1.5 Energy delivery reliability (session.energy_accumulator)
 *   Auth success rate (adapter.msg_sent Authorize / adapter.msg_received Authorize Accepted)
 */

import type { TelemetryEvent, ReliabilityResult, CategoryStatus } from './types.js';
import { worstStatus } from './types.js';

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

export interface ReliabilityStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  finalize(): ReliabilityResult;
}

/**
 * Factory that creates a streaming accumulator for Category 1 (Reliability).
 * Call streamingAccumulate(event) for each event in the JSONL stream, then
 * call finalize() to get the same ReliabilityResult as computeReliability().
 *
 * Internal state is O(N_vcns) + O(N_commands) — never O(N_events).
 */
export function createReliabilityAccumulator(): ReliabilityStreamAccumulator {
  // 1.1 Control service uptime
  let snapshotTotal = 0;
  let snapshotOperational = 0;

  // 1.3 Session start success rate
  let toActiveCount = 0;
  let successfulStartCount = 0;

  // 1.4 Session stop success rate
  let fromActiveCount = 0;
  let cleanStopCount = 0;

  // 1.4 (preferred) StopTransaction sent → CALLRESULT, correlated by unique_id.
  // See the sync path for why the state-transition count is only a fallback (F130).
  const stopSentIds = new Set<string>();
  const stopAckedIds = new Set<string>();

  // Auth success rate (METR-06)
  // authSentIds tracks unique_id / message_id of sent Authorize requests
  const authSentIds = new Set<string>();
  const authAcceptedIds = new Set<string>();

  // 1.2 Event response reliability
  // Same question as computeReliability: for each dispatch.command_sent, did any
  // setpoint_received for the same VCN arrive at or after the command ts?
  //
  // F148: this used to be a `Map` keyed on `payload.command_id`, populated only
  // when that id was non-null. Two shapes of `dispatch.command_sent` exist in real
  // telemetry and only one carries `command_id`, so the map dropped 57,092 of
  // 58,092 commands on a measured 1000-VCN run while the sync path counted all of
  // them. A retry reusing an id was also collapsed. Both halves now count events.
  interface CmdEntry { vcnId: string | null | undefined; logicalS: number; }
  const sentCmds: CmdEntry[] = []; // one entry per dispatch.command_sent event
  // lastSetpointTsByVcn mirrors the sync path's F103 hoist: "at least one
  // setpoint_received at or after cmdTs" is "the LAST one is at or after cmdTs".
  // Key is the raw vcn_id so null and undefined stay distinct, as in the sync half.
  const lastSetpointTsByVcn = new Map<string | null | undefined, number>();

  // 1.5 Energy delivery reliability
  let energyRatioSum = 0;
  let energyRatioCount = 0;

  const stateOf = (payload: Record<string, unknown>, key: 'from_state' | 'to_state'): string =>
    ((payload[key] as string | undefined) ?? '').toUpperCase();

  return {
    streamingAccumulate(e: TelemetryEvent) {
      switch (e.event_type) {
        case 'fleet.availability_snapshot': {
          snapshotTotal++;
          if ((e.payload['availability_rate'] as number) > 0) snapshotOperational++;
          break;
        }
        case 'vcn.state_transition': {
          const toState = stateOf(e.payload, 'to_state');
          const fromState = stateOf(e.payload, 'from_state');
          if (toState === 'ACTIVE') {
            toActiveCount++;
            if (fromState === 'ENROLLED' || fromState === 'IDLE') successfulStartCount++;
          }
          if (fromState === 'ACTIVE') {
            fromActiveCount++;
            if (toState === 'ENROLLED' || toState === 'IDLE' || toState === 'FINISHING') {
              cleanStopCount++;
            }
          }
          break;
        }
        case 'adapter.msg_sent': {
          const action = e.payload['action'] as string;
          if (action === 'Authorize') {
            const uid = e.payload['unique_id'] ?? e.payload['message_id'];
            if (uid != null) authSentIds.add(String(uid));
          } else if (action === 'StopTransaction') {
            const uid = e.payload['unique_id'] ?? e.payload['message_id'];
            if (uid != null) stopSentIds.add(String(uid));
          }
          break;
        }
        case 'adapter.msg_received': {
          const action = e.payload['action'] as string;
          if (action === 'Authorize') {
            const innerPayload = (e.payload['payload_full'] ?? e.payload['payload']) as Record<string, unknown> | undefined;
            const idTagInfo = innerPayload?.['idTagInfo'] as Record<string, unknown> | undefined;
            if (idTagInfo?.['status'] === 'Accepted') {
              const uid = e.payload['unique_id'] ?? e.payload['message_id'];
              if (uid != null && authSentIds.has(String(uid))) {
                authAcceptedIds.add(String(uid));
              }
            }
          } else if (action === 'StopTransaction') {
            // A CALLERROR is the CSMS rejecting the message, not acknowledging it.
            if ((e.payload['message_type'] as string) !== 'CALLERROR') {
              const uid = e.payload['unique_id'] ?? e.payload['message_id'];
              if (uid != null && stopSentIds.has(String(uid))) {
                stopAckedIds.add(String(uid));
              }
            }
          }
          break;
        }
        case 'dispatch.command_sent': {
          // Every event counts — `command_id` is optional in the emitted payload
          // and is not the identity of a dispatch (F148).
          sentCmds.push({ vcnId: e.vcn_id, logicalS: e.ts.logical_s });
          break;
        }
        case 'control.setpoint_received': {
          const prev = lastSetpointTsByVcn.get(e.vcn_id);
          if (prev === undefined || e.ts.logical_s > prev) {
            lastSetpointTsByVcn.set(e.vcn_id, e.ts.logical_s);
          }
          break;
        }
        case 'session.energy_accumulator': {
          const requested = e.payload['requested_kwh'] as number | null | undefined;
          // Writer emits delivered_kwh (telemetry/writer.js:277) since 43bfeb9;
          // runs before 2026-03 carry session_energy_kwh. Accept both — F011.
          const delivered = (e.payload['delivered_kwh'] ??
            e.payload['session_energy_kwh']) as number | null | undefined;
          if (requested == null || requested === 0) break;
          if (delivered == null) break;
          energyRatioSum += (delivered / requested) * 100;
          energyRatioCount++;
          break;
        }
      }
    },

    finalize(): ReliabilityResult {
      // Check if any events were relevant at all
      const hasSnapshots = snapshotTotal > 0;
      const hasSessions = toActiveCount > 0;
      const hasStops = fromActiveCount > 0 || stopSentIds.size > 0;
      const hasAuth = authSentIds.size > 0;
      const hasCommands = sentCmds.length > 0;
      const hasEnergy = energyRatioCount > 0;

      if (!hasSnapshots && !hasSessions && !hasStops && !hasAuth && !hasCommands && !hasEnergy) {
        return { status: 'n/a' };
      }

      const statuses: CategoryStatus[] = [];
      const result: ReliabilityResult = { status: 'n/a' };

      // 1.1 Uptime
      if (hasSnapshots) {
        const uptime_pct = (snapshotOperational / snapshotTotal) * 100;
        result.uptime_pct = Math.round(uptime_pct * 100) / 100;
        // Phase 32: SCORE-06 diagnostics
        result.uptime_snapshots_total = snapshotTotal;
        result.uptime_snapshots_operational = snapshotOperational;
        statuses.push(uptimeStatus(uptime_pct));
      }

      // 1.3 Session start success rate
      if (toActiveCount > 0) {
        const session_start_success_rate = (successfulStartCount / toActiveCount) * 100;
        result.session_start_success_rate = Math.round(session_start_success_rate * 100) / 100;
        result.sessions_started_successfully = successfulStartCount;
        result.sessions_started_total = toActiveCount;
        statuses.push(sessionRateStatus(session_start_success_rate));
      }

      // 1.4 Session stop success rate — OCPP ack correlation preferred,
      // state transitions only as a fallback for runs with no OCPP layer (F130).
      // Kept byte-for-byte equivalent to the sync path; `reliability.parity.test.ts`
      // now guards that, so a one-sided change to either half fails the suite.
      if (stopSentIds.size > 0) {
        const session_stop_success_rate = (stopAckedIds.size / stopSentIds.size) * 100;
        result.session_stop_success_rate = Math.round(session_stop_success_rate * 100) / 100;
        result.sessions_stopped_acked = stopAckedIds.size;
        result.sessions_stopped_total = stopSentIds.size;
        statuses.push(sessionRateStatus(session_stop_success_rate));
      } else if (fromActiveCount > 0) {
        const session_stop_success_rate = (cleanStopCount / fromActiveCount) * 100;
        result.session_stop_success_rate = Math.round(session_stop_success_rate * 100) / 100;
        result.session_stop_source = 'state_transitions';
        statuses.push(sessionRateStatus(session_stop_success_rate));
      }

      // Auth success rate
      if (authSentIds.size > 0) {
        const auth_success_rate = (authAcceptedIds.size / authSentIds.size) * 100;
        result.auth_success_rate = Math.round(auth_success_rate * 100) / 100;
        result.auth_sent = authSentIds.size;
        result.auth_accepted = authAcceptedIds.size;
        statuses.push(sessionRateStatus(auth_success_rate));
      }

      // 1.2 Event response reliability
      if (sentCmds.length > 0) {
        let confirmedCount = 0;
        for (const { vcnId, logicalS: cmdTs } of sentCmds) {
          const lastSpTs = lastSetpointTsByVcn.get(vcnId);
          if (lastSpTs !== undefined && lastSpTs >= cmdTs) confirmedCount++;
        }
        const event_reliability_pct = (confirmedCount / sentCmds.length) * 100;
        result.event_reliability_pct = Math.round(event_reliability_pct * 100) / 100;
        result.commands_confirmed = confirmedCount;
        result.commands_sent = sentCmds.length;
        statuses.push(eventReliabilityStatus(event_reliability_pct));
      }

      // 1.5 Energy delivery reliability
      if (energyRatioCount > 0) {
        const avg = energyRatioSum / energyRatioCount;
        result.energy_delivery_reliability_pct = Math.round(avg * 100) / 100;
        statuses.push(sessionRateStatus(avg));
      }

      result.status = statuses.length === 0 ? 'n/a' : worstStatus(statuses);
      return result;
    },
  };
}

// Thresholds
const UPTIME_PASS = 95;
const UPTIME_WARN = 90;
const EVENT_RELIABILITY_PASS = 95;
const EVENT_RELIABILITY_WARN = 90;

function uptimeStatus(pct: number): CategoryStatus {
  if (pct >= UPTIME_PASS) return 'PASS';
  if (pct >= UPTIME_WARN) return 'WARN';
  return 'FAIL';
}

function eventReliabilityStatus(pct: number): CategoryStatus {
  if (pct >= EVENT_RELIABILITY_PASS) return 'PASS';
  if (pct >= EVENT_RELIABILITY_WARN) return 'WARN';
  return 'FAIL';
}

function sessionRateStatus(pct: number): CategoryStatus {
  if (pct >= 95) return 'PASS';
  if (pct >= 80) return 'WARN';
  return 'FAIL';
}

/**
 * Compute Category 1 (Reliability) metrics from telemetry events.
 * Returns { status: 'n/a' } when no relevant events are present.
 */
export function computeReliability(
  events: TelemetryEvent[],
  _scenario?: unknown,
): ReliabilityResult {
  if (events.length === 0) {
    return { status: 'n/a' };
  }

  const statuses: CategoryStatus[] = [];
  const result: ReliabilityResult = { status: 'n/a' };

  // ---------- 1.1 Control service uptime ----------
  const snapshots = events.filter((e) => e.event_type === 'fleet.availability_snapshot');
  if (snapshots.length > 0) {
    const operational = snapshots.filter(
      (e) => (e.payload['availability_rate'] as number) > 0,
    ).length;
    const uptime_pct = (operational / snapshots.length) * 100;
    result.uptime_pct = Math.round(uptime_pct * 100) / 100;
    // Phase 32: SCORE-06 diagnostics
    result.uptime_snapshots_total = snapshots.length;
    result.uptime_snapshots_operational = operational;
    statuses.push(uptimeStatus(uptime_pct));
  }

  // ---------- 1.3 Session start success rate ----------
  // Count all transitions to ACTIVE (= start attempts)
  // Successful = from ENROLLED (program-enrolled VCN) or IDLE (fleet-mode direct start).
  // VCN runtime emits lowercase ('active', 'enrolled') while older fixtures and
  // some tests use uppercase — accept either by normalising to upper case.
  const stateOf = (e: TelemetryEvent, key: 'from_state' | 'to_state'): string =>
    ((e.payload[key] as string | undefined) ?? '').toUpperCase();

  const toActive = events.filter(
    (e) => e.event_type === 'vcn.state_transition' && stateOf(e, 'to_state') === 'ACTIVE',
  );
  if (toActive.length > 0) {
    const successfulStarts = toActive.filter(
      (e) => stateOf(e, 'from_state') === 'ENROLLED' || stateOf(e, 'from_state') === 'IDLE',
    ).length;
    const session_start_success_rate = (successfulStarts / toActive.length) * 100;
    result.session_start_success_rate = Math.round(session_start_success_rate * 100) / 100;
    result.sessions_started_successfully = successfulStarts;
    result.sessions_started_total = toActive.length;
    statuses.push(sessionRateStatus(session_start_success_rate));
  }

  // ---------- 1.4 Session stop success rate ----------
  // Preferred: correlate OCPP StopTransaction sends against their CALLRESULTs by
  // unique_id — the same shape as the Authorize pairing below and as
  // interoperability.ts's vcnToLmsRate.
  //
  // The state-transition count is only a FALLBACK for runs with no OCPP layer
  // (stub adapter), because it cannot fail: vcn.js:222-231 calls cleanup() —
  // which sets ENROLLED — on BOTH the resolve and reject paths of
  // sendStopTransaction, and the ACTIVE→FINISHING transition above it is
  // unconditional. A run where every StopTransaction failed still scored 100
  // (F130). Confirmed on real data: tier-200vcn reported 100 while 147 of its
  // 200 stops were fabricated offline responses (F007).
  const stopSentEvents = events.filter(
    (e) =>
      e.event_type === 'adapter.msg_sent' &&
      (e.payload['action'] as string) === 'StopTransaction' &&
      (e.payload['unique_id'] ?? e.payload['message_id']) != null,
  );

  if (stopSentEvents.length > 0) {
    const stopSentIds = new Set<string>(
      stopSentEvents.map((e) => String(e.payload['unique_id'] ?? e.payload['message_id'])),
    );
    const stopAckedIds = new Set<string>();
    for (const e of events) {
      if (e.event_type !== 'adapter.msg_received') continue;
      if ((e.payload['action'] as string) !== 'StopTransaction') continue;
      // A CALLERROR is the CSMS rejecting the message, not acknowledging it.
      if ((e.payload['message_type'] as string) === 'CALLERROR') continue;
      const uid = e.payload['unique_id'] ?? e.payload['message_id'];
      if (uid != null && stopSentIds.has(String(uid))) stopAckedIds.add(String(uid));
    }
    const session_stop_success_rate = (stopAckedIds.size / stopSentIds.size) * 100;
    result.session_stop_success_rate = Math.round(session_stop_success_rate * 100) / 100;
    result.sessions_stopped_acked = stopAckedIds.size;
    result.sessions_stopped_total = stopSentIds.size;
    statuses.push(sessionRateStatus(session_stop_success_rate));
  } else {
    const fromActive = events.filter(
      (e) => e.event_type === 'vcn.state_transition' && stateOf(e, 'from_state') === 'ACTIVE',
    );
    if (fromActive.length > 0) {
      const cleanStops = fromActive.filter((e) => {
        const toState = stateOf(e, 'to_state');
        return toState === 'ENROLLED' || toState === 'IDLE' || toState === 'FINISHING';
      }).length;
      const session_stop_success_rate = (cleanStops / fromActive.length) * 100;
      result.session_stop_success_rate = Math.round(session_stop_success_rate * 100) / 100;
      result.session_stop_source = 'state_transitions';
      statuses.push(sessionRateStatus(session_stop_success_rate));
    }
  }

  // ---------- Auth success rate (METR-06) ----------
  // Pair adapter.msg_sent Authorize with adapter.msg_received Authorize Accepted
  // Correlation key: unique_id (the OCPP message unique ID written by the adapter).
  const authSentEvents = events.filter(
    (e) =>
      e.event_type === 'adapter.msg_sent' &&
      (e.payload['action'] as string) === 'Authorize',
  );
  if (authSentEvents.length > 0) {
    // Build set of sent unique IDs (adapter writes unique_id, not message_id)
    const sentIds = new Set<string>();
    for (const e of authSentEvents) {
      const uid = e.payload['unique_id'] ?? e.payload['message_id'];
      if (uid != null) sentIds.add(String(uid));
    }

    if (sentIds.size > 0) {
      // Count Accepted responses that match a sent unique_id
      const acceptedIds = new Set<string>();
      for (const e of events) {
        if (e.event_type !== 'adapter.msg_received') continue;
        if ((e.payload['action'] as string) !== 'Authorize') continue;
        // payload_full is the canonical field; fall back to legacy payload key
        const innerPayload = (e.payload['payload_full'] ?? e.payload['payload']) as Record<string, unknown> | undefined;
        const idTagInfo = innerPayload?.['idTagInfo'] as Record<string, unknown> | undefined;
        if (idTagInfo?.['status'] !== 'Accepted') continue;
        const uid = e.payload['unique_id'] ?? e.payload['message_id'];
        if (uid != null && sentIds.has(String(uid))) {
          acceptedIds.add(String(uid));
        }
      }

      const auth_success_rate = (acceptedIds.size / sentIds.size) * 100;
      result.auth_success_rate = Math.round(auth_success_rate * 100) / 100;
      result.auth_sent = sentIds.size;
      result.auth_accepted = acceptedIds.size;
      statuses.push(sessionRateStatus(auth_success_rate));
    }
  }

  // ---------- 1.2 Event response reliability (METR-14) ----------
  // A command is confirmed when the CSMS actually assigns a setpoint via SCP
  // (control.setpoint_received for the same vcn_id after the command timestamp).
  // Using dispatch.power_confirmed is incorrect for curtailment runs because the
  // VCN physics tracks the CSMS-assigned setpoint, not the VCN-BENCH-commanded
  // one — so power never reaches the commanded level when the CSMS curtails.
  const commandsSent = events.filter((e) => e.event_type === 'dispatch.command_sent');
  if (commandsSent.length > 0) {
    // F103 — one pass, not a `.some()` scan per command. "At least one
    // setpoint_received for this VCN at or after cmdTs" is exactly
    // "the VCN's LAST setpoint_received is at or after cmdTs", so the latest
    // timestamp per VCN is all that needs keeping. Was O(commands x setpoints);
    // at 1000 VCNs both sides run to tens of thousands.
    // Key type mirrors `vcn_id` exactly, null and undefined included — Map keeps
    // those distinct, which is what the old `e.vcn_id === vcnId` did.
    const lastSetpointTsByVcn = new Map<string | null | undefined, number>();
    for (const e of events) {
      if (e.event_type !== 'control.setpoint_received') continue;
      const prev = lastSetpointTsByVcn.get(e.vcn_id);
      if (prev === undefined || e.ts.logical_s > prev) {
        lastSetpointTsByVcn.set(e.vcn_id, e.ts.logical_s);
      }
    }

    let confirmedCount = 0;
    for (const cmd of commandsSent) {
      // Keyed on the raw vcn_id, so an undefined-on-both-sides command still
      // matches exactly as the old `e.vcn_id === vcnId` comparison did.
      const lastSpTs = lastSetpointTsByVcn.get(cmd.vcn_id);
      if (lastSpTs !== undefined && lastSpTs >= cmd.ts.logical_s) confirmedCount++;
    }
    const event_reliability_pct = (confirmedCount / commandsSent.length) * 100;
    result.event_reliability_pct = Math.round(event_reliability_pct * 100) / 100;
    result.commands_confirmed = confirmedCount;
    result.commands_sent = commandsSent.length;
    statuses.push(eventReliabilityStatus(event_reliability_pct));
  }

  // ---------- 1.5 Energy delivery reliability ----------
  const accumulators = events.filter((e) => e.event_type === 'session.energy_accumulator');
  if (accumulators.length > 0) {
    const ratios: number[] = [];
    for (const e of accumulators) {
      const requested = e.payload['requested_kwh'] as number | null | undefined;
      // See the streaming path above — accept both payload shapes (F011).
      const delivered = (e.payload['delivered_kwh'] ??
        e.payload['session_energy_kwh']) as number | null | undefined;
      if (requested == null || requested === 0) continue;
      if (delivered == null) continue;
      ratios.push((delivered / requested) * 100);
    }
    if (ratios.length > 0) {
      const avg = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
      result.energy_delivery_reliability_pct = Math.round(avg * 100) / 100;
      statuses.push(sessionRateStatus(avg));
    }
  }

  // ---------- Overall status ----------
  if (statuses.length === 0) {
    result.status = 'n/a';
  } else {
    result.status = worstStatus(statuses);
  }

  return result;
}
