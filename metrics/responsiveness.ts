// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Category 2 — Responsiveness
 *
 * Computes:
 *   2.1 Curtailment response time  (dispatch.command_sent[curtailment] → dispatch.power_confirmed)
 *   2.2 Raise response time        (dispatch.command_sent[raise] → dispatch.raise_reacted) — informational
 *   2.3 Device-side response time  (adapter.msg_received SetChargingProfile → power_confirmed)
 *   2.4 Ramp time                  (model.power_output events, 90% threshold approach)
 *   2.5 Data exchange latency      (adapter.msg_sent → adapter.msg_received pairs by message_id)
 *   2.6 Fault report latency       (error.classified events — currently always n/a)
 */

import type { TelemetryEvent, ResponsivenessResult, CategoryStatus } from './types.js';
import { percentile, worstStatus } from './types.js';

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

export interface ResponsivenessStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  finalize(): ResponsivenessResult;
}

/**
 * Factory that creates a streaming accumulator for Category 2 (Responsiveness).
 * State is O(N_commands) + O(N_messages) — never O(N_events).
 */
export function createResponsivenessAccumulator(): ResponsivenessStreamAccumulator {
  // 2.1 Curtailment response time
  const curtailmentCmdMap = new Map<string, number>(); // command_id → logical_s
  const curtailmentTimes: number[] = [];

  // 2.2 Raise response time
  const raiseCmdMap = new Map<string, number>(); // command_id → logical_s
  const raiseTimes: number[] = [];

  // 2.3 Device-side response time
  // Per-VCN: [scp_ts, ...] — bounded by N_scps_per_vcn
  const scpReceivedByVcn = new Map<string, number[]>(); // vcn_id → [ts...]
  const deviceDeltas: number[] = [];

  // Phase 32: SCORE-06 — O(1) worst-event tracking (D-07)
  let worstCurtailmentLatency = 0;
  let worstCurtailmentVcnId = '';
  let worstDeviceLatency = 0;
  let worstDeviceVcnId = '';

  // 2.4 Ramp time
  // activeCmdsForRamp: vcn_id → Map<command_id, {cmdTs, targetKw, done}>
  // We track per-VCN the most recent pending ramp command so we can check
  // each power_output event against it.
  interface RampCmd { cmdTs: number; targetKw: number; done: boolean; }
  // Map: vcn_id → Map<commandId, RampCmd>
  const activeCmdsForRamp = new Map<string, Map<string, RampCmd>>();
  const rampTimes: number[] = [];

  // 2.5 Data exchange latency
  const msgSentById = new Map<string, number>(); // unique_id → logical_s
  const rtts: number[] = [];

  return {
    streamingAccumulate(e: TelemetryEvent) {
      switch (e.event_type) {
        case 'dispatch.command_sent': {
          const cid = e.payload['command_id'];
          if (cid == null) break;
          const cmdId = String(cid);
          const isCurtailment = e.payload['is_curtailment'];
          if (isCurtailment === true) {
            curtailmentCmdMap.set(cmdId, e.ts.logical_s);
          } else if (isCurtailment === false) {
            raiseCmdMap.set(cmdId, e.ts.logical_s);
          }

          // Ramp tracking
          const targetKw = e.payload['target_kw'] as number | undefined;
          const vcnId = e.vcn_id;
          if (targetKw && targetKw > 0 && vcnId != null) {
            if (!activeCmdsForRamp.has(vcnId)) activeCmdsForRamp.set(vcnId, new Map());
            activeCmdsForRamp.get(vcnId)!.set(cmdId, { cmdTs: e.ts.logical_s, targetKw, done: false });
          }
          break;
        }

        case 'dispatch.power_confirmed': {
          const cid = String(e.payload['command_id'] ?? '');

          // 2.1 Curtailment — always compute from sent timestamp, not stored
          // response_time_s (which can be inflated by the superseded-command bug
          // where multiple accumulated commands all fire at session end).
          if (curtailmentCmdMap.has(cid)) {
            const latency = e.ts.logical_s - curtailmentCmdMap.get(cid)!;
            curtailmentTimes.push(latency);
            // Phase 32: SCORE-06 — O(1) worst curtailment tracking
            if (latency > worstCurtailmentLatency) {
              worstCurtailmentLatency = latency;
              worstCurtailmentVcnId = e.vcn_id ?? '';
            }
          }

          // 2.3 Device-side response time
          const vcnId = e.vcn_id;
          if (vcnId != null) {
            const scps = scpReceivedByVcn.get(vcnId);
            if (scps && scps.length > 0) {
              const confirmedTs = e.ts.logical_s;
              let latestScpTs: number | null = null;
              for (const ts of scps) {
                if (ts <= confirmedTs && (latestScpTs == null || ts > latestScpTs)) {
                  latestScpTs = ts;
                }
              }
              if (latestScpTs != null) {
                const delta = confirmedTs - latestScpTs;
                deviceDeltas.push(delta);
                // Phase 32: SCORE-06 — O(1) worst device response tracking
                if (delta > worstDeviceLatency) {
                  worstDeviceLatency = delta;
                  worstDeviceVcnId = vcnId;
                }
              }
            }
          }
          break;
        }

        case 'dispatch.raise_reacted': {
          const cid = String(e.payload['command_id'] ?? '');
          if (raiseCmdMap.has(cid)) {
            raiseTimes.push(e.ts.logical_s - raiseCmdMap.get(cid)!);
          }
          break;
        }

        case 'adapter.msg_sent': {
          const mid = e.payload['unique_id'] ?? e.payload['message_id'];
          if (mid != null) msgSentById.set(String(mid), e.ts.logical_s);
          break;
        }

        case 'adapter.msg_received': {
          // 2.3 SCP tracking
          if ((e.payload['action'] as string) === 'SetChargingProfile' && e.vcn_id != null) {
            if (!scpReceivedByVcn.has(e.vcn_id)) scpReceivedByVcn.set(e.vcn_id, []);
            scpReceivedByVcn.get(e.vcn_id)!.push(e.ts.logical_s);
          }

          // 2.5 RTT
          const uid = e.payload['unique_id'] ?? e.payload['in_response_to'];
          if (uid != null) {
            const sentTs = msgSentById.get(String(uid));
            if (sentTs != null) {
              const rtt = e.ts.logical_s - sentTs;
              if (rtt >= 0 && rtt < 120) rtts.push(rtt);
            }
          }
          break;
        }

        case 'model.power_output': {
          const vcnId = e.vcn_id;
          if (vcnId == null) break;
          const cmds = activeCmdsForRamp.get(vcnId);
          if (!cmds) break;
          const powerKw = e.payload['power_kw'] as number;
          for (const [, rc] of cmds) {
            if (rc.done) continue;
            if (powerKw >= rc.targetKw * RAMP_TARGET_PCT) {
              rampTimes.push(e.ts.logical_s - rc.cmdTs);
              rc.done = true;
            }
          }
          break;
        }
      }
    },

    finalize(): ResponsivenessResult {
      const statuses: CategoryStatus[] = [];
      const result: ResponsivenessResult = { status: 'n/a' };

      // 2.1 Curtailment response time
      if (curtailmentCmdMap.size > 0) {
        result.curtailment_event_count = curtailmentCmdMap.size;
        if (curtailmentTimes.length > 0) {
          const sorted = [...curtailmentTimes].sort((a, b) => a - b);
          result.curtailment_response_time_p50_s = percentile(sorted, 50);
          result.curtailment_response_time_p95_s = percentile(sorted, 95);
          result.curtailment_response_time_max_s = sorted[sorted.length - 1];
          result.curtailment_commands_confirmed = curtailmentTimes.length;
          result.curtailment_commands_total = curtailmentCmdMap.size;
          statuses.push(curtailmentResponseStatus(result.curtailment_response_time_p95_s));
        }
      }

      // 2.2 Raise response time (informational)
      if (raiseCmdMap.size > 0) {
        result.raise_event_count = raiseCmdMap.size;
        if (raiseTimes.length > 0) {
          const sorted = [...raiseTimes].sort((a, b) => a - b);
          result.raise_response_time_p50_s = percentile(sorted, 50);
          result.raise_response_time_p95_s = percentile(sorted, 95);
        }
      }

      // 2.3 Device-side response time
      if (deviceDeltas.length > 0) {
        const sorted = [...deviceDeltas].sort((a, b) => a - b);
        result.device_response_time_p50_s = percentile(sorted, 50);
        result.device_response_time_p95_s = percentile(sorted, 95);
        // Phase 32: SCORE-06 — max and worst-event pair
        result.device_response_time_max_s = sorted[sorted.length - 1];
        statuses.push('PASS');
      }
      // Phase 32: SCORE-06 — worst-event pairs (only when latency > 0)
      if (worstDeviceLatency > 0) {
        result.worst_device_response_vcn_id = worstDeviceVcnId;
        result.worst_device_response_latency_s = worstDeviceLatency;
      }
      if (worstCurtailmentLatency > 0) {
        result.worst_curtailment_vcn_id = worstCurtailmentVcnId;
        result.worst_curtailment_latency_s = worstCurtailmentLatency;
      }

      // scp_received_count for D-03 OCPP row
      const scpTotal = Array.from(scpReceivedByVcn.values()).reduce((sum, arr) => sum + arr.length, 0);
      if (scpTotal > 0) result.scp_received_count = scpTotal;

      // 2.4 Ramp time
      if (rampTimes.length > 0) {
        const sorted = [...rampTimes].sort((a, b) => a - b);
        result.ramp_time_p50_s = percentile(sorted, 50);
        result.ramp_time_p95_s = percentile(sorted, 95);
        statuses.push('PASS');
      }

      // 2.5 Data exchange latency
      if (rtts.length > 0) {
        const sorted = [...rtts].sort((a, b) => a - b);
        result.data_exchange_latency_p50_s = percentile(sorted, 50);
        result.data_exchange_latency_p95_s = percentile(sorted, 95);
        statuses.push('PASS');
      }

      result.status = statuses.length === 0 ? 'n/a' : worstStatus(statuses);
      return result;
    },
  };
}

// Curtailment response time must be ≤5s to PASS (EV should reduce power quickly under a limit drop)
const CURTAILMENT_PASS_S = 5;

// Ramp target: 90% of commanded setpoint
const RAMP_TARGET_PCT = 0.9;

function curtailmentResponseStatus(p95: number): CategoryStatus {
  if (p95 <= CURTAILMENT_PASS_S) return 'PASS';
  return 'FAIL';
}

/**
 * Compute Category 2 (Responsiveness) metrics from telemetry events.
 * Returns { status: 'n/a' } when no relevant events are present.
 */
export function computeResponsiveness(
  events: TelemetryEvent[],
  _scenario?: unknown,
): ResponsivenessResult {
  if (events.length === 0) {
    return { status: 'n/a' };
  }

  const statuses: CategoryStatus[] = [];
  const result: ResponsivenessResult = { status: 'n/a' };

  // ---------- 2.1 Curtailment response time ----------
  // Only dispatch.command_sent events with is_curtailment=true are scored.
  // Paired with dispatch.power_confirmed by command_id.
  // Raise commands are handled separately in 2.2.
  const curtailmentCmdMap = new Map<string, number>(); // command_id → logical_s (curtailment only)
  const raiseCmdMap = new Map<string, number>();        // command_id → logical_s (raise only)
  for (const e of events) {
    if (e.event_type !== 'dispatch.command_sent') continue;
    const cid = e.payload['command_id'];
    if (cid == null) continue;
    if (e.payload['is_curtailment'] === true) {
      curtailmentCmdMap.set(String(cid), e.ts.logical_s);
    } else if (e.payload['is_curtailment'] === false) {
      raiseCmdMap.set(String(cid), e.ts.logical_s);
    }
  }

  if (curtailmentCmdMap.size > 0) {
    const curtailmentTimes: number[] = [];
    // Phase 32: SCORE-06 — O(1) worst curtailment tracking (sync path)
    let worstCurtailmentLatency = 0;
    let worstCurtailmentVcnId = '';
    for (const e of events) {
      if (e.event_type !== 'dispatch.power_confirmed') continue;
      const cid = String(e.payload['command_id'] ?? '');
      if (!curtailmentCmdMap.has(cid)) continue;
      // Always compute from sent timestamp — stored response_time_s can be
      // inflated by the superseded-command bug (multiple accumulated commands
      // firing simultaneously at session end).
      const latency = e.ts.logical_s - curtailmentCmdMap.get(cid)!;
      curtailmentTimes.push(latency);
      if (latency > worstCurtailmentLatency) {
        worstCurtailmentLatency = latency;
        worstCurtailmentVcnId = e.vcn_id ?? '';
      }
    }

    result.curtailment_event_count = curtailmentCmdMap.size;
    if (curtailmentTimes.length > 0) {
      curtailmentTimes.sort((a, b) => a - b);
      result.curtailment_response_time_p50_s = percentile(curtailmentTimes, 50);
      result.curtailment_response_time_p95_s = percentile(curtailmentTimes, 95);
      result.curtailment_response_time_max_s = curtailmentTimes[curtailmentTimes.length - 1];
      result.curtailment_commands_confirmed = curtailmentTimes.length;
      result.curtailment_commands_total = curtailmentCmdMap.size;
      statuses.push(curtailmentResponseStatus(result.curtailment_response_time_p95_s));
      // Phase 32: SCORE-06 — worst curtailment pair
      if (worstCurtailmentLatency > 0) {
        result.worst_curtailment_vcn_id = worstCurtailmentVcnId;
        result.worst_curtailment_latency_s = worstCurtailmentLatency;
      }
    }
  }

  // ---------- 2.2 Raise response time (informational) ----------
  // dispatch.raise_reacted events paired to raise command_sent by command_id.
  // No pass/fail threshold — measures how quickly an EV takes advantage of a higher limit.
  if (raiseCmdMap.size > 0) {
    const raiseTimes: number[] = [];
    for (const e of events) {
      if (e.event_type !== 'dispatch.raise_reacted') continue;
      const cid = String(e.payload['command_id'] ?? '');
      if (!raiseCmdMap.has(cid)) continue;
      raiseTimes.push(e.ts.logical_s - raiseCmdMap.get(cid)!);
    }

    result.raise_event_count = raiseCmdMap.size;
    if (raiseTimes.length > 0) {
      raiseTimes.sort((a, b) => a - b);
      result.raise_response_time_p50_s = percentile(raiseTimes, 50);
      result.raise_response_time_p95_s = percentile(raiseTimes, 95);
      // Informational — no status contribution
    }
  }

  // ---------- 2.3 Device-side response time ----------
  // For each dispatch.power_confirmed, find most recent adapter.msg_received
  // with action === 'SetChargingProfile' for same vcn_id before the confirmed event
  const scpReceived: Array<{ vcn_id: string; ts: number }> = [];
  for (const e of events) {
    if (
      e.event_type === 'adapter.msg_received' &&
      (e.payload['action'] as string) === 'SetChargingProfile' &&
      e.vcn_id != null
    ) {
      scpReceived.push({ vcn_id: e.vcn_id, ts: e.ts.logical_s });
    }
  }

  if (scpReceived.length > 0) {
    // scp_received_count for D-03 OCPP row
    result.scp_received_count = scpReceived.length;

    const deviceDeltas: number[] = [];
    // Phase 32: SCORE-06 — O(1) worst device response tracking (sync path)
    let worstDeviceLatency = 0;
    let worstDeviceVcnId = '';
    for (const e of events) {
      if (e.event_type !== 'dispatch.power_confirmed') continue;
      if (e.vcn_id == null) continue;
      const confirmedTs = e.ts.logical_s;
      // Find most recent SCP received for this vcn before the confirmed event
      let latestScpTs: number | null = null;
      for (const scp of scpReceived) {
        if (scp.vcn_id === e.vcn_id && scp.ts <= confirmedTs) {
          if (latestScpTs == null || scp.ts > latestScpTs) {
            latestScpTs = scp.ts;
          }
        }
      }
      if (latestScpTs != null) {
        const delta = confirmedTs - latestScpTs;
        deviceDeltas.push(delta);
        if (delta > worstDeviceLatency) {
          worstDeviceLatency = delta;
          worstDeviceVcnId = e.vcn_id;
        }
      }
    }

    if (deviceDeltas.length > 0) {
      deviceDeltas.sort((a, b) => a - b);
      result.device_response_time_p50_s = percentile(deviceDeltas, 50);
      result.device_response_time_p95_s = percentile(deviceDeltas, 95);
      // Phase 32: SCORE-06 — max and worst-event pair
      result.device_response_time_max_s = deviceDeltas[deviceDeltas.length - 1];
      if (worstDeviceLatency > 0) {
        result.worst_device_response_vcn_id = worstDeviceVcnId;
        result.worst_device_response_latency_s = worstDeviceLatency;
      }
      // Device response time is informational (no fail threshold)
      statuses.push('PASS');
    }
  }

  // ---------- 2.4 Ramp time ----------
  // From model.power_output events, for each command_sent (curtailment or raise):
  // Find first power_output for that VCN after command_ts where power >= target * RAMP_TARGET_PCT
  const allCmdMap = new Map([...curtailmentCmdMap, ...raiseCmdMap]);
  const powerOutputEvents = events.filter((e) => e.event_type === 'model.power_output');

  if (allCmdMap.size > 0 && powerOutputEvents.length > 0) {
    const rampTimes: number[] = [];

    // F103 — group and sort the power series per VCN ONCE. The loop below used
    // to `.filter().sort()` the whole run's power samples for every single
    // command; the sort dominated. Stable-sorted by ts so samples sharing a
    // timestamp keep their original order, matching the old behaviour.
    const powerByVcn = new Map<string, TelemetryEvent[]>();
    for (const p of powerOutputEvents) {
      if (p.vcn_id == null) continue;
      const arr = powerByVcn.get(p.vcn_id);
      if (arr) arr.push(p);
      else powerByVcn.set(p.vcn_id, [p]);
    }
    for (const arr of powerByVcn.values()) {
      arr.sort((a, b) => a.ts.logical_s - b.ts.logical_s);
    }

    for (const e of events) {
      if (e.event_type !== 'dispatch.command_sent') continue;
      const cmdTs = e.ts.logical_s;
      const targetKw = e.payload['target_kw'] as number | undefined;
      const vcnId = e.vcn_id;
      if (!targetKw || targetKw === 0) continue;
      if (vcnId == null) continue;

      // F103 — was a `.filter().sort()` per command over every power sample in
      // the run. The per-VCN series is grouped and sorted ONCE above; here we
      // just skip forward to cmdTs. Same order, same first match.
      const vcnPower = powerByVcn.get(vcnId) ?? [];

      for (const p of vcnPower) {
        if (p.ts.logical_s < cmdTs) continue;
        const powerKw = p.payload['power_kw'] as number;
        if (powerKw >= targetKw * RAMP_TARGET_PCT) {
          rampTimes.push(p.ts.logical_s - cmdTs);
          break;
        }
      }
    }

    if (rampTimes.length > 0) {
      rampTimes.sort((a, b) => a - b);
      result.ramp_time_p50_s = percentile(rampTimes, 50);
      result.ramp_time_p95_s = percentile(rampTimes, 95);
      // Ramp time is informational (no fail threshold in Python implementation)
      statuses.push('PASS');
    }
  }

  // ---------- 2.4 Data exchange latency ----------
  // ---------- 2.5 Data exchange latency ----------
  // Pair adapter.msg_sent with adapter.msg_received by unique_id.
  // Telemetry uses payload.unique_id on both events (not message_id / in_response_to).
  //
  // F150: ONE pass, in event order, matching a receive only against a send already
  // seen. A pre-pass that loads every send first also matches the other direction —
  // an inbound CALL (received) against the VCN's own CALLRESULT (sent) carrying the
  // same unique_id — and those share a timestamp, so each one added a 0 s round
  // trip. On a 470 MB slice of run 3d407e69 that was 45,237 fake zero pairs out of
  // 86,541, dragging the published p50 to 0.000 s. The streaming half always paired
  // in order; this is the sync half adopting it.
  const msgSentById = new Map<string, number>(); // unique_id → logical_s
  const rtts: number[] = [];
  for (const e of events) {
    if (e.event_type === 'adapter.msg_sent') {
      const mid = e.payload['unique_id'] ?? e.payload['message_id'];
      if (mid != null) msgSentById.set(String(mid), e.ts.logical_s);
      continue;
    }
    if (e.event_type !== 'adapter.msg_received') continue;
    // Match by unique_id (CALLRESULT carries the same unique_id as the CALL)
    const uid = e.payload['unique_id'] ?? e.payload['in_response_to'];
    if (uid == null) continue;
    const sentTs = msgSentById.get(String(uid));
    if (sentTs != null) {
      const rtt = e.ts.logical_s - sentTs;
      // Exclude negative or implausibly large RTTs (out-of-order events)
      if (rtt >= 0 && rtt < 120) rtts.push(rtt);
    }
  }

  if (rtts.length > 0) {
    rtts.sort((a, b) => a - b);
    result.data_exchange_latency_p50_s = percentile(rtts, 50);
    result.data_exchange_latency_p95_s = percentile(rtts, 95);
    // Data exchange latency is informational (no fail threshold)
    statuses.push('PASS');
  }

  // ---------- 2.5 Fault report latency ----------
  // error.classified events required — not emitted by current runtime
  const classifiedEvents = events.filter((e) => e.event_type === 'error.classified');
  if (classifiedEvents.length > 0) {
    // Future-proofing: pair with adapter.msg_sent via triggering_command_id
    const sentForFault = new Map<string, number>();
    for (const e of events) {
      if (e.event_type === 'adapter.msg_sent') {
        const mid = e.payload['message_id'];
        if (mid != null) sentForFault.set(String(mid), e.ts.logical_s);
      }
    }

    const latencies: number[] = [];
    for (const e of classifiedEvents) {
      const tid = e.payload['triggering_command_id'];
      if (tid == null) continue;
      const sentTs = sentForFault.get(String(tid));
      if (sentTs != null) {
        latencies.push(e.ts.logical_s - sentTs);
      }
    }

    if (latencies.length > 0) {
      latencies.sort((a, b) => a - b);
      result.fault_report_latency_p50_s = percentile(latencies, 50);
      statuses.push('PASS');
    }
  }
  // If no error.classified events: fault_report_latency_p50_s remains undefined (n/a)

  // ---------- Overall status ----------
  if (statuses.length === 0) {
    result.status = 'n/a';
  } else {
    result.status = worstStatus(statuses);
  }

  return result;
}
