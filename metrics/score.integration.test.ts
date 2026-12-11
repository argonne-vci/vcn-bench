// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * End-to-end integration test for the metrics scorecard pipeline.
 *
 * Constructs a realistic set of ~300 telemetry events simulating a 5-VCN fleet
 * running for ~120 seconds, then runs computeScorecard() and asserts specific
 * numeric values for every metric field across all 6 categories.
 *
 * Three test scenarios:
 *   1. Golden path — all categories PASS with known numeric values
 *   2. Safety violation — one power_output exceeds envelope_max_kw → overall FAIL
 *   3. Degraded — WARN thresholds hit in responsiveness and energy
 */

import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { computeScorecardSync } from './score.js';
import type { TelemetryEvent, ScorecardResult } from './types.js';

// ---------------------------------------------------------------------------
// Test infrastructure helpers
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

function makeTmpRunDir(): { runDir: string; telDir: string; eventsPath: string } {
  const runDir = mkdtempSync(join(tmpdir(), 'vcn-bench-integration-'));
  tmpDirs.push(runDir);
  const telDir = join(runDir, 'telemetry');
  mkdirSync(telDir, { recursive: true });
  return { runDir, telDir, eventsPath: join(telDir, 'events.jsonl') };
}

function writeEvents(eventsPath: string, events: TelemetryEvent[]): void {
  writeFileSync(eventsPath, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Event factory helpers — keep event construction consistent
// ---------------------------------------------------------------------------

function mkTs(logical_s: number): TelemetryEvent['ts'] {
  return { logical_s };
}

/** fleet.availability_snapshot */
function availSnap(logical_s: number, availability_rate: number): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: mkTs(logical_s),
    payload: { availability_rate },
  };
}

/** adapter.msg_sent */
function msgSent(
  vcn_id: string,
  logical_s: number,
  action: string,
  message_id: string,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { action, unique_id: message_id, message_type: 'CALL' },
  };
}

/** adapter.msg_received */
function msgReceived(
  vcn_id: string,
  logical_s: number,
  action: string,
  in_response_to: string,
  innerPayload?: Record<string, unknown>,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id,
    ts: mkTs(logical_s),
    payload: {
      action,
      unique_id: in_response_to,
      ...(innerPayload ?? {}),
    },
  };
}

/** vcn.state_transition */
function stateTransition(
  vcn_id: string,
  logical_s: number,
  from_state: string,
  to_state: string,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { from_state, to_state },
  };
}

/** dispatch.command_sent */
function cmdSent(
  vcn_id: string,
  logical_s: number,
  command_id: string,
  target_kw: number,
  is_curtailment = false,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { command_id, target_kw, is_curtailment },
  };
}

/** dispatch.power_confirmed */
function powerConfirmed(
  vcn_id: string,
  logical_s: number,
  command_id: string,
  response_time_s: number,
): TelemetryEvent {
  return {
    event_type: 'dispatch.power_confirmed',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { command_id, response_time_s },
  };
}

/** model.power_output */
function powerOutput(
  vcn_id: string,
  logical_s: number,
  power_kw: number,
  opts?: { envelope_max_kw?: number; envelope_min_kw?: number },
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id,
    ts: mkTs(logical_s),
    payload: {
      power_kw,
      ...(opts?.envelope_max_kw !== undefined ? { envelope_max_kw: opts.envelope_max_kw } : {}),
      ...(opts?.envelope_min_kw !== undefined ? { envelope_min_kw: opts.envelope_min_kw } : {}),
    },
  };
}

/** session.energy_accumulator */
function energyAccumulator(
  vcn_id: string,
  logical_s: number,
  delivered_kwh: number,
  metered_kwh: number,
  requested_kwh: number,
  session_energy_kwh: number,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { delivered_kwh, metered_kwh, requested_kwh, session_energy_kwh },
  };
}

/** control.setpoint_received (informational — not directly scored) */
function setpointReceived(vcn_id: string, logical_s: number, setpoint_kw: number): TelemetryEvent {
  return {
    event_type: 'control.setpoint_received',
    vcn_id,
    ts: mkTs(logical_s),
    payload: { setpoint_kw },
  };
}

// ---------------------------------------------------------------------------
// =========================================================================
// SCENARIO 1 — Golden path: 5 VCNs, 120s, all PASS
// =========================================================================
//
// Fleet design:
//   VCNs: vcn_a, vcn_b, vcn_c, vcn_d, vcn_e
//   Run duration: 0–120 s (logical)
//   Setpoint windows in scenario:
//     Window 1: t=10s, target=10 kW/VCN (fleet=50 kW)  → runs until t=70s
//     Window 2: t=70s, target=8 kW/VCN  (fleet=40 kW)  → runs until end
//
// OCPP sequence per VCN (all 5 do this):
//   t=0:  msg_sent   BootNotification
//   t=0.1 msg_recv   BootNotification (Accepted, in_response_to boot msg)
//   t=1:  msg_sent   Authorize
//   t=1.1 msg_recv   Authorize (Accepted, idTagInfo.status)
//   t=2:  msg_sent   StartTransaction
//   t=2.1 msg_recv   StartTransaction (transactionId=N)
//   t=10s onwards: msg_sent MeterValues every 10s
//   t=110: msg_sent  StopTransaction
//   t=110.1: msg_recv StopTransaction
//
// Dispatch commands (one per VCN at window 1 start, one at window 2 start):
//   command_ids: cmd_a1..cmd_e1 (window 1), cmd_a2..cmd_e2 (window 2)
//   response_time_s: all 3.0s for window 1, 2.0s for window 2
//   → activation_times sorted: [2,2,2,2,2, 3,3,3,3,3]
//   → p50 = arr[ceil(10*50/100)-1] = arr[4] = 2
//   → p95 = arr[ceil(10*95/100)-1] = arr[8] = 3
//   → max = 3
//
// SCP received (SetChargingProfile) per VCN — 2 per VCN (one per window):
//   window1 SCP at t=9.5, window2 SCP at t=69.5
//   power_confirmed at t=10 (window 1) and t=70 (window 2)
//   device response delta = confirmed.ts - latestSCP.ts
//   window1: 10 - 9.5 = 0.5s  (×5 VCNs)
//   window2: 70 - 69.5 = 0.5s (×5 VCNs)
//   all 10 device deltas = 0.5s → p50=p95=0.5
//
// Power output (model.power_output) per VCN:
//   During window 1 (t=10..69): power ramps 0→10 kW linearly in 5 samples
//     t=10: 2 kW, t=12: 4 kW, t=14: 6 kW, t=16: 8 kW, t=20: 10 kW (target)
//     (All 5 VCNs identical)
//   During window 2 (t=70..119): power ramps 10→8 kW, then steady at 8
//     t=70: 8 kW (already at target for window 2)
//     t=80: 8 kW, t=90: 8 kW, t=100: 8 kW, t=110: 8 kW
//
// Ramp time calculation (per VCN, per command):
//   Window 1: target=10, 90%=9 kW. First sample >= 9 kW is t=20 (power=10).
//     cmdSent at t=10, so ramp = 20-10 = 10s. All 5 VCNs: rampTimes=[10,10,10,10,10]
//   Window 2: target=8, 90%=7.2 kW. First sample >= 7.2 kW is t=70 (power=8).
//     cmdSent at t=70, so ramp = 70-70 = 0s. All 5 VCNs: rampTimes=[0,0,0,0,0]
//   Combined rampTimes=[0,0,0,0,0, 10,10,10,10,10] sorted
//   p50 = arr[ceil(10*50/100)-1] = arr[4] = 0
//   p95 = arr[ceil(10*95/100)-1] = arr[8] = 10
//
// Data exchange latency (msg_sent → msg_received by in_response_to):
//   BootNotification: 0.1s RTT (5 VCNs)
//   Authorize:        0.1s RTT (5 VCNs)
//   StartTransaction: 0.1s RTT (5 VCNs)
//   MeterValues: 0.1s RTT per VCN per interval (5 VCNs × 6 = 30 pairs)
//   StopTransaction: 0.1s RTT (5 VCNs)
//   Total pairs = 5+5+5+30+5 = 50. All RTT = 0.1s
//   → p50 = 0.1, p95 = 0.1
//
// Reliability:
//   Availability snapshots: 12 total, all availability_rate=1.0
//     → uptime_pct = 100%
//   State transitions: 5 VCNs × ENROLLED→ACTIVE = 5/5 = 100% start success
//                       5 VCNs × ACTIVE→ENROLLED = 5/5 = 100% stop success
//   Auth: 5 Authorize sent, 5 Authorize Accepted received → 100%
//   Commands: 10 sent (cmd_a1..e1, cmd_a2..e2), 10 confirmed → 100%
//   Energy delivery: 5 accumulators, each requested=1.2 kwh, delivered=1.2 kwh → 100%
//
// Fleet performance (bid fulfillment):
//   Window 1 (t=10..69), target=10 kW/VCN:
//     Distinct timestamps in window 1: 10,12,14,16,20,70(edge excluded)
//     At t=10: fleet=5×2=10, t=12: 5×4=20, t=14: 5×6=30, t=16: 5×8=40, t=20: 5×10=50
//     But we only include t<70 for window 1 (tEnd=70)
//     So samples: t=10..20 (5 timestamps), fleet power avg = (10+20+30+40+50)/5 = 30 kW
//     targetFleetKw = 10 × 5 = 50 kW
//     fulfillPct = min(100, 30/50 × 100) = 60% → FAIL
//
//   Hmm — ramp period causes low fulfillment. Let us redesign power to be at steady state
//   for almost all of window 1 to get PASS.
//
// REVISED power design for PASS bid fulfillment:
//   Window 1 (t=10..69): target=10 kW/VCN
//     t=10: 10 kW (already at target — instant ramp)
//     t=20..60 (every 10s): 10 kW steady
//     → 6 timestamps per VCN, all at 10 kW
//   Window 2 (t=70..119): target=8 kW/VCN
//     t=70: 8 kW
//     t=80..110 (every 10s): 8 kW
//     → 5 timestamps per VCN
//
//   Ramp time with instant power:
//     Window 1: target=10, 90%=9. t=10 power=10 >= 9. cmdSent at t=10 → ramp=0s
//     Window 2: target=8, 90%=7.2. t=70 power=8 >= 7.2. cmdSent at t=70 → ramp=0s
//     All 10 rampTimes=0 → p50=0, p95=0
//
//   Bid fulfillment window 1:
//     inWindow: t>=10, t<70
//     Timestamps: 10,20,30,40,50,60 (6 per VCN = 6 unique timestamps)
//     All at 10 kW per VCN → fleet per ts = 50 kW
//     avg fleet = 50 kW, target = 50 kW → 100% PASS
//
//   Sustained delivery window 1:
//     complianceFloor = 50 * (1 - 5/100) = 47.5 kW
//     All timestamps: fleet=50 >= 47.5 → all 6 compliant
//     complianceRate = 6/6 = 100% → PASS
//
//   Bid fulfillment window 2:
//     inWindow: t>=70, t<(open end)
//     Timestamps: 70,80,90,100,110 (5 per VCN)
//     All at 8 kW per VCN → fleet per ts = 40 kW
//     avg fleet = 40 kW, target = 8×5=40 kW → 100% PASS
//
//   Overall bid_fulfillment = (100+100)/2 = 100% PASS
//   Overall sustained = (100+100)/2 = 100% PASS
//
//   Fleet availability:
//     12 snapshots, all availability_rate=1.0 → mean=1.0 → 100% PASS
//
//   Peak load reduction:
//     No baseline before first managed event (t=10 is the first session.setpoint)
//     We need t<10 power samples for baseline. Add t=5 samples at 12 kW/VCN (unmanaged peak).
//     baseline: t=5, all 5 VCNs at 12 kW → fleet peak = 60 kW
//     managed: t=10..110, max fleet = 50 kW
//     reduction = (60-50)/60 × 100 = 16.667%
//
//   Rebound: no session.stop in scenario timeline → rebound = undefined (n/a)
//
// Energy:
//   meter_accuracy: 5 accumulators, each delivered=1.2, metered=1.2 → accuracy=100% PASS
//   control_signal_resolution: power samples per VCN in each window
//     Window 1: all samples at 10 kW — only 1 distinct value, no diffs → skip
//     Window 2: all samples at 8 kW — only 1 distinct value → skip
//     Add a few extra samples with slight variation to get a resolution figure.
//     Actually, let's add samples that span two distinct values:
//     In window 1, add t=10 at 9 kW (pre-ramp), then t=11 at 10 kW per VCN.
//     distinct=[9,10], diff=1.0 kW → resolutionKw=1.0 (FAIL threshold >=1.0)
//
//     Better: use 0.5 kW steps. t=10: 9.5 kW, t=11: 10 kW per VCN.
//     distinct=[9.5,10], diff=0.5 kW → resolutionKw=0.5 (WARN threshold)
//
//     For PASS: use 0.25 kW steps. t=10: 9.75 kW, t=11: 10 kW per VCN.
//     distinct=[9.75,10.0], diff=0.25 kW → resolutionKw=0.25 → PASS
//
//   session_energy_throughput = sum(delivered_kwh) = 5 × 1.2 = 6.0 kWh → PASS
//
// Interoperability:
//   data_exchange_success_rate:
//     Unique sent message IDs: 5 VCNs × (boot + auth + start + 6 meter + stop) = 5×9=45
//     All 45 have a matching received event → 45/45 = 100%
//   schema_compliance_rate:
//     All received events have required fields:
//       BootNotification: status field ✓
//       Authorize: status (idTagInfo.status is different path) — let's use payload.status for
//         Authorize received events to keep it simple. Actually check code: isSchemaCompliant
//         checks payload directly. REQUIRED_RESPONSE_FIELDS['Authorize'] = ['status'].
//         So payload must have 'status'. Use payload.status='Accepted' (not nested idTagInfo).
//         But reliability.ts auth check uses idTagInfo.status... These are separate paths.
//         For reliability.ts: innerPayload = e.payload['payload'], idTagInfo = innerPayload.idTagInfo
//         For interoperability.ts 5.3: e.payload.idTagInfo.status or e.payload.status
//         For interoperability.ts 5.2 compliance: checks e.payload directly for 'status'.
//
//         To satisfy both:
//         - reliability.ts auth: needs e.payload.payload.idTagInfo.status = 'Accepted'
//         - interoperability.ts 5.3 auth: needs e.payload.status='Accepted' OR e.payload.idTagInfo.status
//         - interoperability.ts 5.2 compliance: needs e.payload.status (direct field)
//
//         Solution: set payload.status='Accepted' AND payload.payload={idTagInfo:{status:'Accepted'}}
//
//       StartTransaction: transactionId field ✓
//       StopTransaction: no required fields ✓
//       MeterValues: no required fields ✓
//       Heartbeat: no required fields ✓
//       StatusNotification: no required fields ✓
//
//     All received events compliant → 100%
//
//   auth_success_rate (interoperability.ts 5.3):
//     5 Authorize sent, 5 Authorize received with status='Accepted' → 100%
//
//   protocol_conformance:
//     All 5 VCNs have: Boot→Start→...MV...→Stop sequence in order → 5/5 = 100%
//
// Platform health (from runtimeMetrics):
//   schedulerDriftMs: 100 values, all 2ms → p99 = 2ms → PASS (<5ms)
//   rssBytes: [200*1024*1024] → peak = 200 MB → PASS (<512MB)
//   eventLoopLagMs: 50 values, all 10ms → p99 = 10ms → PASS (<50ms)
//   vcnSuccessCount=5, vcnTotalCount=5 → 100% → PASS
//   safetyViolations=0 (all power within envelope) → PASS
//
// ---------------------------------------------------------------------------

function generateGoldenPathEvents(): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  const VCNs = ['vcn_a', 'vcn_b', 'vcn_c', 'vcn_d', 'vcn_e'];

  // -- Availability snapshots (12 snapshots, all available) --
  // Emitted every 10 seconds from t=0 to t=110
  for (let t = 0; t <= 110; t += 10) {
    events.push(availSnap(t, 1.0));
  }
  // 12 snapshots total (t=0,10,20,...,110), all availability_rate=1.0
  // uptime_pct = 12/12 × 100 = 100%
  // fleet_availability_pct = mean(1.0) × 100 = 100%

  // -- OCPP message sequences per VCN --
  // Message ID format: {vcn}_{action}_{n}
  let msgCounter = 0;
  const msgIdOf = (vcn: string, action: string) => `${vcn}_${action}_${++msgCounter}`;

  for (const vcn of VCNs) {
    // Boot: t=0 sent, t=0.1 received — RTT = 0.1s
    const bootId = msgIdOf(vcn, 'boot');
    events.push(msgSent(vcn, 0, 'BootNotification', bootId));
    events.push(
      msgReceived(vcn, 0.1, 'BootNotification', bootId, { status: 'Accepted' }),
    );

    // Authorize: t=1 sent, t=1.1 received — RTT = 0.1s
    // reliability.ts auth check: looks for received events where
    //   e.payload['message_id'] matches a sent message_id AND
    //   e.payload['payload']['idTagInfo']['status'] === 'Accepted'
    // interoperability.ts 5.3: looks for e.payload.status='Accepted' OR e.payload.idTagInfo.status
    // interoperability.ts 5.2 compliance: checks 'status' in e.payload directly
    const authId = msgIdOf(vcn, 'auth');
    events.push(msgSent(vcn, 1, 'Authorize', authId));
    events.push(
      msgReceived(vcn, 1.1, 'Authorize', authId, {
        message_id: authId,            // reliability.ts matches on message_id (not in_response_to)
        status: 'Accepted',            // interoperability 5.2 compliance + 5.3
        payload: { idTagInfo: { status: 'Accepted' } }, // reliability.ts auth path
      }),
    );

    // StartTransaction: t=2 sent, t=2.1 received — RTT = 0.1s
    const startId = msgIdOf(vcn, 'start');
    events.push(msgSent(vcn, 2, 'StartTransaction', startId));
    events.push(
      msgReceived(vcn, 2.1, 'StartTransaction', startId, { transactionId: msgCounter * 100 }),
    );

    // State transition: ENROLLED → ACTIVE
    events.push(stateTransition(vcn, 2.5, 'ENROLLED', 'ACTIVE'));

    // SetChargingProfile received (window 1 at t=9.5, window 2 at t=69.5)
    // These are inbound CSMS→VCN messages — no message_id pairing needed for SCP
    events.push({
      event_type: 'adapter.msg_received',
      vcn_id: vcn,
      ts: mkTs(9.5),
      payload: { action: 'SetChargingProfile' },
    });
    events.push({
      event_type: 'adapter.msg_received',
      vcn_id: vcn,
      ts: mkTs(69.5),
      payload: { action: 'SetChargingProfile' },
    });

    // MeterValues: 6 intervals, every 10s from t=10 to t=60 — RTT = 0.1s each
    for (let t = 10; t <= 60; t += 10) {
      const mvId = msgIdOf(vcn, 'mv');
      events.push(msgSent(vcn, t, 'MeterValues', mvId));
      events.push(msgReceived(vcn, t + 0.1, 'MeterValues', mvId, {}));
    }

    // StopTransaction: t=110 sent, t=110.1 received — RTT = 0.1s
    const stopId = msgIdOf(vcn, 'stop');
    events.push(msgSent(vcn, 110, 'StopTransaction', stopId));
    events.push(msgReceived(vcn, 110.1, 'StopTransaction', stopId, {}));

    // State transition: ACTIVE → ENROLLED
    events.push(stateTransition(vcn, 110.5, 'ACTIVE', 'ENROLLED'));
  }

  // -- Dispatch commands --
  // Window 1: command at t=10, target=10 kW, response_time_s=3.0
  // Window 2: command at t=70, target=8 kW, response_time_s=2.0
  for (const vcn of VCNs) {
    // Window 1: raise (target=10 kW from 0) — informational only
    const cid1 = `cmd_${vcn}_w1`;
    events.push(cmdSent(vcn, 10, cid1, 10, false));
    // No raise_reacted event — EV didn't react (or we just skip it; informational)

    // Window 2: curtailment (target=8 kW, VCN was at 10 kW) — scored
    const cid2 = `cmd_${vcn}_w2`;
    events.push(cmdSent(vcn, 70, cid2, 8, true));
    events.push(powerConfirmed(vcn, 72, cid2, 2.0)); // response_time_s=2.0
  }
  // curtailmentTimes: 5 VCNs × 2.0s = [2,2,2,2,2]
  //   p50: arr[ceil(5*50/100)-1] = arr[1] = 2
  //   p95: arr[ceil(5*95/100)-1] = arr[4] = 2
  //   max = 2

  // device response time = power_confirmed.ts - latestSCP.ts (for same VCN before confirmed)
  // window1: confirmed at t=13, latestSCP at t=9.5 → delta = 13 - 9.5 = 3.5s
  // window2: confirmed at t=72, latestSCP at t=69.5 → delta = 72 - 69.5 = 2.5s
  // 5 VCNs each: deltas=[2.5,2.5,2.5,2.5,2.5, 3.5,3.5,3.5,3.5,3.5] sorted
  // p50: ceil(10*50/100)-1 = 4 → 2.5
  // p95: ceil(10*95/100)-1 = 9 → 3.5

  // -- Power output events --
  // Baseline (before managed): t=5, all VCNs at 12 kW (no envelope)
  for (const vcn of VCNs) {
    events.push(powerOutput(vcn, 5, 12));
  }
  // fleet at t=5: 5×12=60 kW → unmanaged peak = 60 kW

  // Window 1 samples: t=10..60, all VCNs at target 10 kW
  // Add two distinct power values to enable control_signal_resolution:
  //   t=10: 9.75 kW (ramp step), t=11: 10.0 kW (full target), then steady 10 kW
  // Resolution: distinct=[9.75,10.0], diff=0.25 kW → resolutionKw=0.25 → PASS
  for (const vcn of VCNs) {
    events.push(powerOutput(vcn, 10, 9.75, { envelope_max_kw: 11, envelope_min_kw: 0 }));
    events.push(powerOutput(vcn, 11, 10.0, { envelope_max_kw: 11, envelope_min_kw: 0 }));
    for (let t = 20; t <= 60; t += 10) {
      events.push(powerOutput(vcn, t, 10.0, { envelope_max_kw: 11, envelope_min_kw: 0 }));
    }
  }
  // Window 1 timestamps per VCN: 10, 11, 20, 30, 40, 50, 60 (7 per VCN, 7 unique ts)
  // All within t<70 window 1 boundary.
  //
  // Fleet power at each timestamp (5 VCNs summed):
  //   t=10: 5×9.75 = 48.75 kW
  //   t=11: 5×10.0 = 50.0 kW
  //   t=20,30,40,50,60: 5×10.0 = 50.0 kW each
  // byTs: 7 entries
  // avg fleet = (48.75 + 50×6) / 7 = (48.75 + 300) / 7 = 348.75 / 7 = 49.821... kW
  // targetFleetKw = 10 × 5 = 50 kW
  // fulfillPct_w1 = min(100, 49.821.../50 × 100) = 99.64... %
  // → rounds to 99.64
  //
  // Sustained delivery window 1:
  //   complianceFloor = 50 × (1 - 5/100) = 47.5 kW
  //   t=10 fleet=48.75 >= 47.5 ✓
  //   t=11..60: 50.0 >= 47.5 ✓
  //   All 7 timestamps compliant → 7/7 = 100%

  // Window 2 samples: t=70..110, all VCNs at 8 kW
  for (const vcn of VCNs) {
    for (let t = 70; t <= 110; t += 10) {
      events.push(powerOutput(vcn, t, 8.0, { envelope_max_kw: 9, envelope_min_kw: 0 }));
    }
  }
  // Window 2 timestamps: 70, 80, 90, 100, 110 (5 unique)
  // Fleet at each: 5×8 = 40 kW
  // targetFleetKw = 8 × 5 = 40 kW
  // avg fleet = 40 kW → fulfillPct_w2 = 40/40 × 100 = 100%
  // overall bid_fulfillment = (99.64... + 100) / 2 = 99.82... → rounds to 99.82
  //
  // Sustained window 2:
  //   complianceFloor = 40 × (1 - 5/100) = 38.0 kW
  //   All 5 timestamps: 40 >= 38 ✓ → 100%
  // overall sustained = (100 + 100) / 2 = 100%
  //
  // Ramp time (window 1): target=10, 90%=9. cmdSent at t=10.
  //   First power >= 9 for each VCN: t=10 with power=9.75 >= 9. ramp = 10-10 = 0s
  //   Window 2: target=8, 90%=7.2. cmdSent at t=70.
  //   First power >= 7.2 at t=70 with power=8.0. ramp = 70-70 = 0s
  //   All 10 rampTimes = 0 → p50=0, p95=0

  // -- Energy accumulators --
  // Each VCN: delivered=1.2 kwh, metered=1.2 kwh (accuracy=100%)
  // requested=1.2, session_energy_kwh=1.2 (for reliability energy_delivery)
  for (const vcn of VCNs) {
    events.push(energyAccumulator(vcn, 112, 1.2, 1.2, 1.2, 1.2));
  }
  // meter_accuracy = mean([100,100,100,100,100]) = 100%
  // session_energy_throughput = 5 × 1.2 = 6.0 kWh → PASS
  // energy_delivery_reliability = mean([100,100,100,100,100]) = 100%

  // -- Setpoint received events (informational) --
  for (const vcn of VCNs) {
    events.push(setpointReceived(vcn, 10, 10));
    events.push(setpointReceived(vcn, 70, 8));
  }

  return events;
}

/** Scenario definition for the golden path run. */
function goldenScenario() {
  return {
    timeline: [
      {
        type: 'session.setpoint',
        t_s: 10,
        data: { event_window_id: 'window_1', limit_kw: 10, compliance_threshold_pct: 5 },
      },
      {
        type: 'session.setpoint',
        t_s: 70,
        data: { event_window_id: 'window_2', limit_kw: 8, compliance_threshold_pct: 5 },
      },
      // session.start at t=2 so baseline is t<2 — no baseline power at t<2 in our events
      // Actually for peakLoadReduction we need firstManagedS = min of session.start/setpoint.
      // With session.setpoint at t=10, firstManagedS=10. Baseline = samples with logicalS<10.
      // Our t=5 baseline samples qualify.
      {
        type: 'session.start',
        t_s: 10,
      },
    ],
  };
}

/** Runtime metrics for the golden path run. */
function goldenRuntimeMetrics() {
  // schedulerDriftMs: 100 values all at 2ms → p99 = 2ms PASS
  const schedulerDriftMs = Array.from({ length: 100 }, () => 2);
  // rssBytes: 200 MB → PASS (<512MB)
  const rssBytes = [200 * 1024 * 1024];
  // eventLoopLagMs: 50 values all at 10ms → p99 = 10ms PASS
  const eventLoopLagMs = Array.from({ length: 50 }, () => 10);
  return {
    schedulerDriftMs,
    rssBytes,
    eventLoopLagMs,
    vcnSuccessCount: 5,
    vcnTotalCount: 5,
  };
}

// ---------------------------------------------------------------------------
// Pre-calculate expected values for golden path assertions
// (math documented inline above; comments here for quick reference)
// ---------------------------------------------------------------------------

// Reliability
// uptime_pct: 12/12 snapshots operational = 100%
// session_start_success_rate: 5/5 ENROLLED→ACTIVE = 100%
// session_stop_success_rate: 5/5 ACTIVE→ENROLLED = 100%
// auth_success_rate: 5/5 Authorize Accepted = 100%
// event_reliability_pct: 10/10 commands confirmed = 100%
// energy_delivery_reliability_pct: mean(5×100%) = 100%

// Responsiveness
// activation_time_p50_s: sorted [2,2,2,2,2,3,3,3,3,3], p50=arr[4]=2
// activation_time_p95_s: arr[9]=3
// activation_time_max_s: 3
// device_response_time_p50_s: sorted [2.5×5, 3.5×5], p50=arr[4]=2.5
// device_response_time_p95_s: arr[9]=3.5
// ramp_time_p50_s: all 0 → p50=0
// ramp_time_p95_s: all 0 → p95=0
// data_exchange_latency_p50_s: 0.1 (all RTTs = 0.1s)
// data_exchange_latency_p95_s: 0.1

// Fleet Performance
// fleet_availability_pct: 100%
// bid_fulfillment_pct: (99.64...+100)/2 rounded
// sustained_delivery_pct: 100%
// peak_load_reduction_pct: (60-50)/60 × 100 = 16.667% (3 decimal rounding)

// Energy
// meter_accuracy_pct: 100%
// session_energy_throughput_kwh: 6.0 kWh

// Interoperability
// data_exchange_success_rate: 100%
// schema_compliance_rate: 100%
// auth_success_rate: 100%
// protocol_conformance_pct: 100%

// Platform Health
// timing_fidelity_p99_ms: 2
// rss_peak_mb: 200
// event_loop_lag_p99_ms: 10
// vcn_success_rate: 100%
// safety_envelope_violations: 0

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('computeScorecard — integration tests', () => {
  // =========================================================================
  // Test 1: Golden path — all PASS
  // =========================================================================
  describe('golden path: 5-VCN fleet, all categories PASS', () => {
    let result: ScorecardResult;

    it('runs computeScorecard on golden telemetry without errors', () => {
      const { runDir, eventsPath } = makeTmpRunDir();
      const events = generateGoldenPathEvents();
      writeEvents(eventsPath, events);

      result = computeScorecardSync(
        'integration-golden-01',
        runDir,
        goldenScenario(),
        goldenRuntimeMetrics(),
      );

      expect(result).toBeDefined();
      expect(result.run_id).toBe('integration-golden-01');
      expect(result.schema_version).toBe('2.0');
    });

    it('overall status is PASS', () => {
      expect(result.overall).toBe('PASS');
      expect(result.overall_status).toBe('All categories passed');
      expect(result.critical_failures).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
      expect(result.summary.pass).toBe(6);
      expect(result.summary.fail).toBe(0);
      expect(result.summary.warn).toBe(0);
      expect(result.summary['n/a']).toBe(0);
      expect(result.summary.total).toBe(6);
    });

    // -----------------------------------------------------------------------
    // Category 1: Reliability
    // -----------------------------------------------------------------------
    describe('reliability', () => {
      it('status is PASS', () => {
        expect(result.categories.reliability.status).toBe('PASS');
      });

      it('uptime_pct = 100 (12/12 snapshots at availability_rate=1.0)', () => {
        // 12 snapshots all with availability_rate>0 → 12/12×100 = 100
        expect(result.categories.reliability.uptime_pct).toBe(100);
      });

      it('session_start_success_rate = 100 (5/5 ENROLLED→ACTIVE)', () => {
        // 5 VCNs each do ENROLLED→ACTIVE; all qualify as successful
        expect(result.categories.reliability.session_start_success_rate).toBe(100);
      });

      it('session_stop_success_rate = 100 (5/5 ACTIVE→ENROLLED)', () => {
        // 5 VCNs each do ACTIVE→ENROLLED (clean stop)
        expect(result.categories.reliability.session_stop_success_rate).toBe(100);
      });

      it('event_reliability_pct = 100 (10/10 commands confirmed)', () => {
        // 5 VCNs × 2 commands each = 10 sent, 10 confirmed
        expect(result.categories.reliability.event_reliability_pct).toBe(100);
      });

      it('energy_delivery_reliability_pct = 100 (delivered/requested = 1.0 per VCN)', () => {
        // 5 accumulators: delivered=1.2, requested=1.2 → ratio=1.0 → 100% each
        expect(result.categories.reliability.energy_delivery_reliability_pct).toBe(100);
      });
    });

    // -----------------------------------------------------------------------
    // Category 2: Responsiveness
    // -----------------------------------------------------------------------
    describe('responsiveness', () => {
      it('status is PASS', () => {
        expect(result.categories.responsiveness.status).toBe('PASS');
      });

      it('curtailment_response_time_p50_s = 2 (5 VCNs at 2.0s)', () => {
        // [2,2,2,2,2], p50 = arr[ceil(5*50/100)-1] = arr[1] = 2
        expect(result.categories.responsiveness.curtailment_response_time_p50_s).toBe(2);
      });

      it('curtailment_response_time_p95_s = 2', () => {
        // [2,2,2,2,2], p95 = arr[ceil(5*95/100)-1] = arr[4] = 2
        expect(result.categories.responsiveness.curtailment_response_time_p95_s).toBe(2);
      });

      it('curtailment_response_time_max_s = 2', () => {
        expect(result.categories.responsiveness.curtailment_response_time_max_s).toBe(2);
      });

      it('curtailment_event_count = 5', () => {
        expect(result.categories.responsiveness.curtailment_event_count).toBe(5);
      });

      it('device_response_time_p50_s = 2.5 (5 VCNs at 2.5s from window-2 curtailment)', () => {
        // Only window-2 curtailment produces power_confirmed → 5 events, all 2.5s
        // confirmed at t=72, latestSCP at t=69.5 → delta = 2.5s
        // [2.5,2.5,2.5,2.5,2.5], p50 = arr[1] = 2.5
        expect(result.categories.responsiveness.device_response_time_p50_s).toBe(2.5);
      });

      it('device_response_time_p95_s = 2.5', () => {
        // All 5 events at 2.5s → p95 = arr[4] = 2.5
        expect(result.categories.responsiveness.device_response_time_p95_s).toBe(2.5);
      });

      it('ramp_time_p50_s = 0 (all VCNs at target power at command time)', () => {
        // All ramp times = 0 (power at target from first sample after cmdSent)
        expect(result.categories.responsiveness.ramp_time_p50_s).toBe(0);
      });

      it('ramp_time_p95_s = 0', () => {
        expect(result.categories.responsiveness.ramp_time_p95_s).toBe(0);
      });

      it('data_exchange_latency_p50_s = 0.1 (all RTTs = 0.1s)', () => {
        // All msg_sent/msg_received pairs have RTT = 0.1s
        expect(result.categories.responsiveness.data_exchange_latency_p50_s).toBeCloseTo(
          0.1,
          10,
        );
      });

      it('data_exchange_latency_p95_s = 0.1', () => {
        expect(result.categories.responsiveness.data_exchange_latency_p95_s).toBeCloseTo(
          0.1,
          10,
        );
      });
    });

    // -----------------------------------------------------------------------
    // Category 3: Fleet Performance
    // -----------------------------------------------------------------------
    describe('fleet_performance', () => {
      it('status is PASS', () => {
        expect(result.categories.fleet_performance.status).toBe('PASS');
      });

      it('fleet_availability_pct = 100 (mean(1.0)×100)', () => {
        // 12 snapshots all at availability_rate=1.0 → mean=1.0 → 100%
        expect(result.categories.fleet_performance.fleet_availability_pct).toBe(100);
      });

      it('bid_fulfillment_pct ≈ 99.82 (window1=99.64, window2=100, mean rounded)', () => {
        // Window 1: fleet timestamps t=10..60 (7 unique)
        //   t=10: 5×9.75=48.75, t=11..60: 5×10=50 (6 timestamps)
        //   avg fleet = (48.75 + 6×50) / 7 = (48.75+300)/7 = 348.75/7 ≈ 49.8214...
        //   fulfillPct = 49.8214.../50 × 100 = 99.6428...% → rounds to 99.64
        // Window 2: 5 timestamps all at 40kW, target=40 → 100%
        // Mean = (99.64...+100)/2 = 99.82...% → rounds to 99.82
        expect(result.categories.fleet_performance.bid_fulfillment_pct).toBeCloseTo(99.82, 1);
      });

      it('sustained_delivery_pct = 100 (all timestamps at or above compliance floor)', () => {
        // Both windows: all fleet timestamps >= complianceFloor (47.5 and 38 kW respectively)
        // window1: 7 compliant / 7 = 100%, window2: 5/5 = 100%, mean = 100%
        expect(result.categories.fleet_performance.sustained_delivery_pct).toBe(100);
      });

      it('peak_load_reduction_pct ≈ 16.667 (baseline peak 60 kW vs managed peak 50 kW)', () => {
        // Baseline (t<10): t=5 fleet = 5×12 = 60 kW → unmanaged peak = 60
        // Managed (t>=10): max fleet = 50 kW (at t=11..60)
        // reduction = (60-50)/60 × 100 = 16.6666...% → rounds to 16.667 (3 decimal)
        expect(result.categories.fleet_performance.peak_load_reduction_pct).toBeCloseTo(
          16.667,
          2,
        );
      });
    });

    // -----------------------------------------------------------------------
    // Category 4: Energy
    // -----------------------------------------------------------------------
    describe('energy', () => {
      it('status is PASS', () => {
        expect(result.categories.energy.status).toBe('PASS');
      });

      it('sampling_fidelity_pct is absent — this fixture reports no MeterValues samples', () => {
        // F136 replaced meter_accuracy_pct, which this fixture used to assert
        // as 100 from metered/delivered = 1.2/1.2. That ratio was structurally
        // 1, so the assertion proved nothing. Its replacement needs
        // model.meter_sample events, which this golden path does not emit;
        // energy.test.ts covers the metric itself.
        expect(result.categories.energy.meter_accuracy_pct).toBeUndefined();
        expect(result.categories.energy.sampling_fidelity_pct).toBeUndefined();
      });

      it('session_energy_throughput_kwh = 6.0 (5 × 1.2 kWh)', () => {
        // 5 VCNs × 1.2 kWh delivered = 6.0 kWh total
        expect(result.categories.energy.session_energy_throughput_kwh).toBe(6);
      });
    });

    // -----------------------------------------------------------------------
    // Category 5: Interoperability
    // -----------------------------------------------------------------------
    describe('interoperability', () => {
      it('status is PASS', () => {
        expect(result.categories.interoperability.status).toBe('PASS');
      });

      it('data_exchange_success_rate = 100 (all sent messages have a received response)', () => {
        // 5 VCNs × 9 unique message_ids (boot+auth+start+6mv+stop) = 45
        // All 45 have a matched received event → 45/45 = 100%
        expect(result.categories.interoperability.data_exchange_success_rate).toBe(100);
      });

      it('schema_compliance_rate = 100 (all received payloads have required fields)', () => {
        // BootNotification: status ✓, Authorize: status ✓, StartTransaction: transactionId ✓
        // MeterValues/StopTransaction: no required fields ✓
        // SetChargingProfile: unknown action → assumed compliant
        expect(result.categories.interoperability.schema_compliance_rate).toBe(100);
      });

      it('auth_success_rate = 100 (5/5 Authorize → Accepted)', () => {
        // 5 Authorize sent, 5 received with payload.status='Accepted'
        expect(result.categories.interoperability.auth_success_rate).toBe(100);
      });

      it('protocol_conformance_pct = 100 (all 5 VCNs have valid Boot→Start→MV→Stop sequence)', () => {
        // All 5 VCNs: Boot before Start before Stop, MeterValues present → conformant
        expect(result.categories.interoperability.protocol_conformance_pct).toBe(100);
      });
    });

    // -----------------------------------------------------------------------
    // Category 6: Platform Health
    // -----------------------------------------------------------------------
    describe('platform_health', () => {
      it('status is PASS', () => {
        expect(result.categories.platform_health.status).toBe('PASS');
      });

      it('timing_fidelity_p99_ms = 2 (100 values at 2ms → p99=2)', () => {
        // All 100 schedulerDriftMs = 2ms → sorted = [2,...,2], p99=arr[98]=2
        expect(result.categories.platform_health.timing_fidelity_p99_ms).toBe(2);
      });

      it('rss_peak_mb = 200 (200×1024×1024 bytes → 200 MB)', () => {
        // rssBytes = [200*1024*1024] → max = 200*1024*1024 → /1024/1024 = 200
        expect(result.categories.platform_health.rss_peak_mb).toBe(200);
      });

      it('event_loop_lag_p99_ms = 10 (50 values at 10ms → p99=10)', () => {
        // All 50 eventLoopLagMs = 10ms → p99=10
        expect(result.categories.platform_health.event_loop_lag_p99_ms).toBe(10);
      });

      it('vcn_success_rate = 100 (5/5 VCNs succeeded)', () => {
        // vcnSuccessCount=5, vcnTotalCount=5 → 100%
        expect(result.categories.platform_health.vcn_success_rate).toBe(100);
      });

      it('safety_envelope_violations is omitted when no siteCapKw was supplied (F022)', () => {
        // The old title said "all power within envelope" — it never checked the
        // envelope at all. No cap means the check is skipped, and a skipped
        // check must not publish a clean 0.
        expect(result.categories.platform_health.safety_envelope_violations).toBeUndefined();
      });
    });
  });

  // =========================================================================
  // Test 2: Safety envelope violation → overall FAIL
  // =========================================================================
  describe('safety violation: one command exceeds site cap → overall FAIL', () => {
    let result: ScorecardResult;

    it('runs computeScorecard with one safety violation', () => {
      const { runDir, eventsPath } = makeTmpRunDir();

      // Start with a minimal healthy event set
      const events: TelemetryEvent[] = [
        availSnap(0, 1.0),
        availSnap(10, 1.0),
        stateTransition('vcn_a', 1, 'ENROLLED', 'ACTIVE'),
        stateTransition('vcn_a', 110, 'ACTIVE', 'ENROLLED'),
        powerOutput('vcn_a', 10, 10.0),
        powerOutput('vcn_a', 20, 10.0),
        // One good dispatch (10 kW <= 12 kW site cap)
        cmdSent('vcn_a', 10, 'cmd_ok', 10.0),
        // ONE BAD dispatch: target_kw (15) exceeds siteCapKw (12)
        cmdSent('vcn_a', 20, 'cmd_bad', 15.0),
        energyAccumulator('vcn_a', 112, 1.0, 1.0, 1.0, 1.0),
      ];

      // Add OCPP messages for a minimal conformant sequence
      const bootId = 'saf_boot_a';
      const authId = 'saf_auth_a';
      const startId = 'saf_start_a';
      const mvId = 'saf_mv_a';
      const stopId = 'saf_stop_a';

      events.push(msgSent('vcn_a', 0, 'BootNotification', bootId));
      events.push(msgReceived('vcn_a', 0.1, 'BootNotification', bootId, { status: 'Accepted' }));
      events.push(msgSent('vcn_a', 1, 'Authorize', authId));
      events.push(
        msgReceived('vcn_a', 1.1, 'Authorize', authId, {
          message_id: authId,
          status: 'Accepted',
          payload: { idTagInfo: { status: 'Accepted' } },
        }),
      );
      events.push(msgSent('vcn_a', 2, 'StartTransaction', startId));
      events.push(
        msgReceived('vcn_a', 2.1, 'StartTransaction', startId, { transactionId: 999 }),
      );
      events.push(msgSent('vcn_a', 10, 'MeterValues', mvId));
      events.push(msgReceived('vcn_a', 10.1, 'MeterValues', mvId, {}));
      events.push(msgSent('vcn_a', 110, 'StopTransaction', stopId));
      events.push(msgReceived('vcn_a', 110.1, 'StopTransaction', stopId, {}));

      writeEvents(eventsPath, events);

      result = computeScorecardSync(
        'integration-safety-01',
        runDir,
        {},
        { schedulerDriftMs: [2], rssBytes: [100 * 1024 * 1024], vcnSuccessCount: 1, vcnTotalCount: 1 },
        undefined,
        12, // siteCapKw — one of the cmdSent events exceeds this
      );

      expect(result).toBeDefined();
    });

    it('overall is FAIL due to safety_envelope_violations > 0', () => {
      expect(result.overall).toBe('FAIL');
      expect(result.overall_status).toBe('One or more categories failed');
    });

    it('platform_health status is FAIL', () => {
      expect(result.categories.platform_health.status).toBe('FAIL');
    });

    it('safety_envelope_violations = 1', () => {
      // Only cmd_bad (target=15 > siteCapKw=12) triggers a violation
      expect(result.categories.platform_health.safety_envelope_violations).toBe(1);
    });

    it('critical_failures includes platform_health', () => {
      expect(result.critical_failures).toContain('platform_health');
    });
  });

  // =========================================================================
  // Test 3: Degraded scenario — WARN thresholds hit
  // =========================================================================
  describe('degraded scenario: slow activation and degraded uptime → WARN', () => {
    let result: ScorecardResult;

    it('runs computeScorecard with degraded metrics', () => {
      const { runDir, eventsPath } = makeTmpRunDir();
      const events: TelemetryEvent[] = [];

      // -- Availability: 9/10 snapshots operational (90% = WARN threshold) --
      // WARN: >= 90%
      for (let t = 0; t < 10; t++) {
        // t=0..8: operational (availability_rate=1.0), t=9: down (rate=0)
        events.push(availSnap(t * 10, t < 9 ? 1.0 : 0.0));
      }
      // 9 operational / 10 total = 90% → WARN

      // -- State transitions for 1 VCN --
      events.push(stateTransition('vcn_a', 1, 'ENROLLED', 'ACTIVE'));
      events.push(stateTransition('vcn_a', 110, 'ACTIVE', 'ENROLLED'));

      // -- Dispatch commands: slow curtailment (15s response = FAIL, p95 > 5s) --
      // With only 1 curtailment command, p50=p95=max=15. FAIL threshold: p95 > 5s
      const slowCid = 'slow_cmd_a';
      events.push(cmdSent('vcn_a', 10, slowCid, 6, true)); // curtailment: limit drops to 6
      events.push(powerConfirmed('vcn_a', 25, slowCid, 15.0)); // response_time_s=15
      // setpoint_received confirms the command for 1.2 event_reliability scoring
      events.push(setpointReceived('vcn_a', 11, 10.0));

      // -- Power output: at target 10 kW (envelope OK) --
      events.push(powerOutput('vcn_a', 10, 10.0, { envelope_max_kw: 12, envelope_min_kw: 0 }));
      events.push(powerOutput('vcn_a', 20, 10.0, { envelope_max_kw: 12, envelope_min_kw: 0 }));

      // -- Energy accumulators --
      // This used to carry metered=0.96 vs delivered=1.0 to force a 96% meter
      // accuracy WARN. F136 retired that metric: the two fields are the same
      // register at runtime, so a fixture that made them differ could not
      // occur in a real run. Energy now grades on resolution and SCP coverage,
      // neither of which this fixture supplies (its scenario is `{}`), so the
      // category is PASS here. energy.test.ts covers its WARN and FAIL paths.
      events.push(energyAccumulator('vcn_a', 112, 1.0, 1.0, 1.0, 1.0));

      // -- Minimal OCPP sequence for conformance --
      const bootId = 'deg_boot';
      const authId = 'deg_auth';
      const startId = 'deg_start';
      const mvId = 'deg_mv';
      const stopId = 'deg_stop';

      events.push(msgSent('vcn_a', 0, 'BootNotification', bootId));
      events.push(msgReceived('vcn_a', 0.1, 'BootNotification', bootId, { status: 'Accepted' }));
      events.push(msgSent('vcn_a', 1, 'Authorize', authId));
      events.push(
        msgReceived('vcn_a', 1.1, 'Authorize', authId, {
          message_id: authId,
          status: 'Accepted',
          payload: { idTagInfo: { status: 'Accepted' } },
        }),
      );
      events.push(msgSent('vcn_a', 2, 'StartTransaction', startId));
      events.push(
        msgReceived('vcn_a', 2.1, 'StartTransaction', startId, { transactionId: 1 }),
      );
      events.push(msgSent('vcn_a', 10, 'MeterValues', mvId));
      events.push(msgReceived('vcn_a', 10.1, 'MeterValues', mvId, {}));
      events.push(msgSent('vcn_a', 110, 'StopTransaction', stopId));
      events.push(msgReceived('vcn_a', 110.1, 'StopTransaction', stopId, {}));

      writeEvents(eventsPath, events);

      // Runtime metrics: timing just at WARN boundary (7ms < 10ms → still PASS)
      result = computeScorecardSync(
        'integration-degraded-01',
        runDir,
        {},
        {
          schedulerDriftMs: Array.from({ length: 100 }, () => 7),
          rssBytes: [200 * 1024 * 1024],
          eventLoopLagMs: [10],
          vcnSuccessCount: 1,
          vcnTotalCount: 1,
        },
      );

      expect(result).toBeDefined();
    });

    it('overall is FAIL (responsiveness FAIL dominates)', () => {
      expect(result.overall).toBe('FAIL');
    });

    it('reliability status is WARN (uptime_pct = 90%)', () => {
      // 9/10 snapshots operational = 90% → WARN (>= 90 but < 95)
      expect(result.categories.reliability.status).toBe('WARN');
      expect(result.categories.reliability.uptime_pct).toBe(90);
    });

    it('responsiveness status is FAIL (curtailment p95 = 15s > 5s threshold)', () => {
      // Single curtailment command with response_time_s=15 → p50=p95=15 → FAIL (>5s)
      expect(result.categories.responsiveness.status).toBe('FAIL');
      expect(result.categories.responsiveness.curtailment_response_time_p95_s).toBe(15);
      expect(result.categories.responsiveness.curtailment_response_time_p50_s).toBe(15);
    });

    it('energy status is PASS — only throughput grades in this fixture (F136)', () => {
      // Scenario is `{}`, so there are no setpoint windows: control signal
      // resolution and scp_coverage both return no status. Throughput sees
      // 1.0 kWh > 0 → PASS. Nothing left can degrade it here.
      expect(result.categories.energy.status).toBe('PASS');
      expect(result.categories.energy.meter_accuracy_pct).toBeUndefined();
    });

    it('platform_health timing_fidelity_p99_ms = 7 (WARN: >= 5ms)', () => {
      // 100 values at 7ms → p99=7ms → WARN (>=5 but <10)
      expect(result.categories.platform_health.timing_fidelity_p99_ms).toBe(7);
      expect(result.categories.platform_health.status).toBe('WARN');
    });

    it('safety_envelope_violations is omitted in the degraded run — no cap supplied (F022)', () => {
      expect(result.categories.platform_health.safety_envelope_violations).toBeUndefined();
    });

    it('critical_failures contains responsiveness (curtailment FAIL)', () => {
      expect(result.critical_failures).toContain('responsiveness');
    });

    it('warnings contains reliability and platform_health, not energy', () => {
      expect(result.warnings).toContain('reliability');
      expect(result.warnings).toContain('platform_health');
      // F136: energy no longer degrades in this fixture — see the energy test above.
      expect(result.warnings).not.toContain('energy');
    });
  });
});
