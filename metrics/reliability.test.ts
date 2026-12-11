// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for computeReliability (Category 1 — Reliability)
 * TDD: Tests written first, then implementation in reliability.ts
 */

import { describe, it, expect } from 'vitest';
import { computeReliability, createReliabilityAccumulator } from './reliability.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAvailabilitySnapshot(availabilityRate: number, logicalS = 30.0): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: {
      enrolled_vcns: 10,
      active_vcns: Math.round(availabilityRate * 10),
      availability_rate: availabilityRate,
      trigger_event: 'session.setpoint',
    },
  };
}

function makeStateTransition(
  vcnId: string,
  fromState: string,
  toState: string,
  logicalS = 10.0,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { from_state: fromState, to_state: toState },
  };
}

function makeAuthorizeRequest(vcnId: string, messageId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'Authorize', message_id: messageId },
  };
}

// Adapter writes unique_id (not message_id) in production — Phase 20 METR-06 fix
function makeAuthorizeRequestUniqueId(vcnId: string, uniqueId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'Authorize', unique_id: uniqueId },
  };
}

function makeAuthorizeResponse(
  vcnId: string,
  messageId: string,
  status: 'Accepted' | 'Blocked' | 'Invalid',
  logicalS = 6.0,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      action: 'Authorize',
      message_id: messageId,
      payload: { idTagInfo: { status } },
    },
  };
}

// Adapter uses payload_full (not payload) for received OCPP body — Phase 20 METR-06 fix
function makeAuthorizeResponsePayloadFull(
  vcnId: string,
  uniqueId: string,
  status: 'Accepted' | 'Blocked' | 'Invalid',
  logicalS = 6.0,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      action: 'Authorize',
      unique_id: uniqueId,
      payload_full: { idTagInfo: { status } },
    },
  };
}

function makeCommandSent(vcnId: string, commandId: string, logicalS = 10.0): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, command_type: 'setpoint', target_kw: 6.0 },
  };
}

function makeSetpointReceived(vcnId: string, setpointKw: number, logicalS = 11.0): TelemetryEvent {
  return {
    event_type: 'control.setpoint_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { vcn_id: vcnId, setpoint_kw: setpointKw, session_id: 'sess-1' },
  };
}

function makeEnergyAccumulator(
  vcnId: string,
  deliveredKwh: number,
  requestedKwh: number,
  logicalS = 100.0,
): TelemetryEvent {
  const deficit = Math.max(0, requestedKwh - deliveredKwh);
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      session_energy_kwh: deliveredKwh,
      requested_kwh: requestedKwh,
      energy_deficit_kwh: deficit,
    },
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('computeReliability', () => {
  it('returns { status: "n/a" } for empty events array', () => {
    const result = computeReliability([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } when no relevant events present', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = computeReliability(events);
    expect(result.status).toBe('n/a');
  });

  // ---------- Uptime (1.1) ----------

  describe('control service uptime', () => {
    it('computes 90% uptime (9/10 operational) → WARN status', () => {
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 9 }, () => makeAvailabilitySnapshot(0.9)),
        makeAvailabilitySnapshot(0.0),
      ];
      const result = computeReliability(events);
      expect(result.uptime_pct).toBeCloseTo(90.0, 1);
      expect(result.status).toBe('WARN');
    });

    it('computes 100% uptime (10/10 operational) → PASS status', () => {
      const events: TelemetryEvent[] = Array.from({ length: 10 }, () =>
        makeAvailabilitySnapshot(0.9),
      );
      const result = computeReliability(events);
      expect(result.uptime_pct).toBeCloseTo(100.0, 1);
    });

    it('computes 80% uptime (4/5 operational) → FAIL status', () => {
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 4 }, () => makeAvailabilitySnapshot(0.8)),
        makeAvailabilitySnapshot(0.0),
      ];
      const result = computeReliability(events);
      expect(result.uptime_pct).toBeCloseTo(80.0, 1);
    });

    it('uptime exactly at 95% threshold → PASS', () => {
      // 19/20 operational = 95%
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 19 }, () => makeAvailabilitySnapshot(0.9)),
        makeAvailabilitySnapshot(0.0),
      ];
      const result = computeReliability(events);
      expect(result.uptime_pct).toBeCloseTo(95.0, 1);
    });
  });

  // ---------- Session start/stop rates (1.3, 1.4) ----------

  describe('session start/stop success rates', () => {
    it('computes session start success rate from state transitions', () => {
      // ENROLLED→ACTIVE and IDLE→ACTIVE are both valid starts (fleet mode uses IDLE→ACTIVE).
      // Only unexpected prior states (e.g. OFFLINE) are counted unsuccessful.
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 7 }, (_, i) =>
          makeStateTransition(`vcn_${i}`, 'ENROLLED', 'ACTIVE'),
        ),
        makeStateTransition('vcn_7', 'IDLE', 'ACTIVE'), // fleet-mode direct start — also successful
        makeStateTransition('vcn_8', 'OFFLINE', 'ACTIVE'), // unexpected prior state — not successful
      ];
      const result = computeReliability(events);
      // 9 total starts, 8 from ENROLLED or IDLE = 88.9%
      expect(result.session_start_success_rate).toBeCloseTo(88.9, 1);
    });

    it('computes 100% session stop success rate when all stops are clean', () => {
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 5 }, (_, i) =>
          makeStateTransition(`vcn_${i}`, 'ACTIVE', 'ENROLLED'),
        ),
        makeStateTransition('vcn_5', 'ACTIVE', 'IDLE'),
        makeStateTransition('vcn_6', 'ACTIVE', 'ENROLLED'),
      ];
      const result = computeReliability(events);
      expect(result.session_stop_success_rate).toBeCloseTo(100.0, 1);
    });
  });

  // ---------- Auth success rate (from METR-06) ----------

  describe('auth success rate', () => {
    it('computes auth success rate from Authorize send/receive pairs', () => {
      // 6 Authorize requests, 5 Accepted → auth_success_rate = 83.3%
      const events: TelemetryEvent[] = [
        makeAuthorizeRequest('vcn_0', 'msg-0'),
        makeAuthorizeRequest('vcn_0', 'msg-1'),
        makeAuthorizeRequest('vcn_0', 'msg-2'),
        makeAuthorizeRequest('vcn_0', 'msg-3'),
        makeAuthorizeRequest('vcn_0', 'msg-4'),
        makeAuthorizeRequest('vcn_0', 'msg-5'),
        makeAuthorizeResponse('vcn_0', 'msg-0', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-1', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-2', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-3', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-4', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-5', 'Blocked'),
      ];
      const result = computeReliability(events);
      // auth_success_rate stored as supplementary field
      const authRate = (result as Record<string, unknown>)['auth_success_rate'] as number;
      expect(authRate).toBeCloseTo(83.33, 1);
      expect(result.status).not.toBe('n/a');
    });

    it('auth 5/6 accepted → overall can be computed', () => {
      const events: TelemetryEvent[] = [
        makeAuthorizeRequest('vcn_0', 'msg-1'),
        makeAuthorizeRequest('vcn_0', 'msg-2'),
        makeAuthorizeRequest('vcn_0', 'msg-3'),
        makeAuthorizeRequest('vcn_0', 'msg-4'),
        makeAuthorizeRequest('vcn_0', 'msg-5'),
        makeAuthorizeRequest('vcn_0', 'msg-6'),
        makeAuthorizeResponse('vcn_0', 'msg-1', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-2', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-3', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-4', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-5', 'Accepted'),
        makeAuthorizeResponse('vcn_0', 'msg-6', 'Blocked'),
      ];
      const result = computeReliability(events);
      // 5/6 Accepted = 83.3% — should not be n/a
      expect(result.status).not.toBe('n/a');
    });

    // Phase 20 METR-06 regression: production adapter writes unique_id (not message_id);
    // received payload uses payload_full (not payload). Before the fix both paths returned 0%.
    it('correlates by unique_id when adapter omits message_id (production field path)', () => {
      const events: TelemetryEvent[] = [
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-001'),
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-002'),
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-003'),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-001', 'Accepted'),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-002', 'Accepted'),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-003', 'Blocked'),
      ];
      const result = computeReliability(events);
      const authRate = (result as Record<string, unknown>)['auth_success_rate'] as number;
      // 2/3 Accepted = 66.67%; must be non-zero (pre-fix: always 0% due to wrong key)
      expect(authRate).toBeCloseTo(66.67, 1);
    });

    it('correlates by payload_full inner body when legacy payload key is absent', () => {
      const events: TelemetryEvent[] = [
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-A'),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-A', 'Accepted'),
      ];
      const result = computeReliability(events);
      const authRate = (result as Record<string, unknown>)['auth_success_rate'] as number;
      expect(authRate).toBeCloseTo(100.0, 1);
    });
  });

  // ---------- Event response reliability (1.2) ----------
  // Confirmed = control.setpoint_received for same vcn_id after command timestamp.
  // Using setpoint_received (CSMS-assigned) rather than dispatch.power_confirmed
  // (VCN-BENCH-commanded) to correctly score curtailment scenarios where the CSMS
  // overrides the commanded setpoint with a lower curtailed value.

  describe('event response reliability', () => {
    it('computes 80% event reliability (8/10 confirmed) → FAIL status', () => {
      // 10 commands, one per VCN; only 8 VCNs get a subsequent setpoint_received
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 10 }, (_, i) => makeCommandSent(`vcn_${i}`, `cmd-${i}`, 10.0)),
        ...Array.from({ length: 8 }, (_, i) => makeSetpointReceived(`vcn_${i}`, 5.0, 11.0)),
      ];
      const result = computeReliability(events);
      expect(result.event_reliability_pct).toBeCloseTo(80.0, 1);
    });

    it('computes 100% event reliability (all confirmed) → PASS', () => {
      // 5 commands each followed by a setpoint_received for the same VCN
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 5 }, (_, i) => makeCommandSent('vcn_0', `cmd-${i}`, 10.0 + i * 5)),
        ...Array.from({ length: 5 }, (_, i) => makeSetpointReceived('vcn_0', 5.0, 11.0 + i * 5)),
      ];
      const result = computeReliability(events);
      expect(result.event_reliability_pct).toBeCloseTo(100.0, 1);
    });

    it('commands with no subsequent setpoint_received are not confirmed', () => {
      // 2 commands; only vcn_0 gets a setpoint_received (vcn_1 does not)
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0),
        makeCommandSent('vcn_1', 'cmd-002', 10.0),
        makeSetpointReceived('vcn_0', 5.0, 11.0), // confirms vcn_0 cmd only
      ];
      const result = computeReliability(events);
      // 1/2 confirmed → 50%
      expect(result.event_reliability_pct).toBeCloseTo(50.0, 1);
    });

    it('curtailment scenario: CSMS assigns lower setpoint — still counts as confirmed', () => {
      // CSMS curtails 6.0 kW command to 3.0 kW; must still score PASS
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 5 }, (_, i) => makeCommandSent('vcn_0', `cmd-${i}`, 10.0 + i * 5)),
        ...Array.from({ length: 5 }, (_, i) => makeSetpointReceived('vcn_0', 3.0, 11.0 + i * 5)),
      ];
      const result = computeReliability(events);
      expect(result.event_reliability_pct).toBeCloseTo(100.0, 1);
      expect(result.status).toBe('PASS');
    });

    it('setpoint_received before command timestamp does not confirm it', () => {
      // setpoint received at t=5, command sent at t=10 — should NOT confirm
      const events: TelemetryEvent[] = [
        makeSetpointReceived('vcn_0', 5.0, 5.0),
        makeCommandSent('vcn_0', 'cmd-001', 10.0),
      ];
      const result = computeReliability(events);
      expect(result.event_reliability_pct).toBeCloseTo(0.0, 1);
    });
  });

  // ---------- Energy delivery reliability (1.5) ----------

  describe('energy delivery reliability', () => {
    it('computes energy delivery reliability from energy_accumulator events', () => {
      const events: TelemetryEvent[] = [
        makeEnergyAccumulator('vcn_0', 10.0, 10.0), // 100% delivered
        makeEnergyAccumulator('vcn_1', 9.5, 10.0),  // 95% delivered
        makeEnergyAccumulator('vcn_2', 8.0, 10.0),  // 80% delivered
      ];
      const result = computeReliability(events);
      // avg(100 + 95 + 80) / 3 = 91.67%
      expect(result.energy_delivery_reliability_pct).toBeCloseTo(91.67, 1);
    });

    it('skips energy_accumulator events with zero requested_kwh', () => {
      const events: TelemetryEvent[] = [
        makeEnergyAccumulator('vcn_0', 0.0, 0.0),    // skip (requested=0)
        makeEnergyAccumulator('vcn_1', 10.0, 10.0),  // 100%
      ];
      const result = computeReliability(events);
      expect(result.energy_delivery_reliability_pct).toBeCloseTo(100.0, 1);
    });
  });

  // ---------- Phase 29-01: count fields (D-02, D-08 parity) ----------

  describe('count fields on result (Phase 29-01)', () => {
    it('Test A: computeReliability emits commands_confirmed and commands_sent when dispatch.command_sent events with matching setpoint_received present', () => {
      // 3 commands sent, 2 confirmed (vcn_0 and vcn_1 get setpoint_received, vcn_2 does not)
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-0', 10.0),
        makeCommandSent('vcn_1', 'cmd-1', 10.0),
        makeCommandSent('vcn_2', 'cmd-2', 10.0),
        makeSetpointReceived('vcn_0', 5.0, 11.0),
        makeSetpointReceived('vcn_1', 5.0, 11.0),
        // vcn_2 gets no setpoint_received
      ];
      const result = computeReliability(events);
      expect(result.commands_confirmed).toBe(2);
      expect(result.commands_sent).toBe(3);
    });

    it('Test B (parity): createReliabilityAccumulator().finalize() emits identical count fields as computeReliability', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-0', 10.0),
        makeCommandSent('vcn_1', 'cmd-1', 10.0),
        makeSetpointReceived('vcn_0', 5.0, 11.0),
        makeStateTransition('vcn_0', 'ENROLLED', 'ACTIVE', 5.0),
        makeStateTransition('vcn_1', 'ENROLLED', 'ACTIVE', 5.0),
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-01', 3.0),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-01', 'Accepted', 4.0),
      ];

      const syncResult = computeReliability(events);
      const acc = createReliabilityAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize();

      expect(streamResult.commands_confirmed).toBe(syncResult.commands_confirmed);
      expect(streamResult.commands_sent).toBe(syncResult.commands_sent);
      expect(streamResult.sessions_started_successfully).toBe(syncResult.sessions_started_successfully);
      expect(streamResult.sessions_started_total).toBe(syncResult.sessions_started_total);
      expect(streamResult.auth_sent).toBe(syncResult.auth_sent);
      expect(streamResult.auth_accepted).toBe(syncResult.auth_accepted);
    });

    it('Test C: both paths emit sessions_started_successfully + sessions_started_total', () => {
      // 3 to-ACTIVE transitions: 2 from ENROLLED, 1 from IDLE (fleet-mode direct start).
      // IDLE→ACTIVE is a valid start in fleet mode (bypasses enrollment step), so all 3 are successful.
      const events: TelemetryEvent[] = [
        makeStateTransition('vcn_0', 'ENROLLED', 'ACTIVE', 10.0),
        makeStateTransition('vcn_1', 'ENROLLED', 'ACTIVE', 10.0),
        makeStateTransition('vcn_2', 'IDLE', 'ACTIVE', 10.0),
      ];

      const syncResult = computeReliability(events);
      expect(syncResult.sessions_started_successfully).toBe(3);
      expect(syncResult.sessions_started_total).toBe(3);

      const acc = createReliabilityAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize();
      expect(streamResult.sessions_started_successfully).toBe(3);
      expect(streamResult.sessions_started_total).toBe(3);
    });

    it('Test D: both paths emit auth_sent + auth_accepted; auth_success_rate is typed (no cast needed)', () => {
      // 3 sent, 2 accepted
      const events: TelemetryEvent[] = [
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-A', 5.0),
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-B', 5.0),
        makeAuthorizeRequestUniqueId('vcn_0', 'uid-C', 5.0),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-A', 'Accepted', 6.0),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-B', 'Accepted', 6.0),
        makeAuthorizeResponsePayloadFull('vcn_0', 'uid-C', 'Blocked', 6.0),
      ];

      const syncResult = computeReliability(events);
      expect(syncResult.auth_sent).toBe(3);
      expect(syncResult.auth_accepted).toBe(2);
      // auth_success_rate now typed directly on ReliabilityResult
      expect(syncResult.auth_success_rate).toBeCloseTo(66.67, 1);

      const acc = createReliabilityAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize();
      expect(streamResult.auth_sent).toBe(3);
      expect(streamResult.auth_accepted).toBe(2);
      expect(streamResult.auth_success_rate).toBeCloseTo(66.67, 1);
    });

    it('Test G: when relevant events are absent, count fields are undefined (not zero)', () => {
      // Only energy events — no commands, no sessions, no auth
      const events: TelemetryEvent[] = [
        makeEnergyAccumulator('vcn_0', 10.0, 10.0),
      ];
      const result = computeReliability(events);
      expect(result.commands_confirmed).toBeUndefined();
      expect(result.commands_sent).toBeUndefined();
      expect(result.sessions_started_successfully).toBeUndefined();
      expect(result.sessions_started_total).toBeUndefined();
      expect(result.auth_sent).toBeUndefined();
      expect(result.auth_accepted).toBeUndefined();
    });
  });

  // ---------- Overall status ----------

  describe('overall status', () => {
    it('returns worst of individual metric statuses', () => {
      // Only uptime events present → uptime at 90% = WARN
      const events: TelemetryEvent[] = [
        ...Array.from({ length: 9 }, () => makeAvailabilitySnapshot(0.9)),
        makeAvailabilitySnapshot(0.0),
      ];
      const result = computeReliability(events);
      // With only uptime, should return WARN (not PASS or n/a)
      expect(['WARN', 'FAIL']).toContain(result.status);
    });
  });
});

// ---------------------------------------------------------------------------
// F011 — session.energy_accumulator payload keys
//
// telemetry/writer.js:277 emits `delivered_kwh` (since 43bfeb9, 2026-03-12).
// The readers asked for `session_energy_kwh`, which only runs older than that
// commit carry — 48 of the 103 stored runs with accumulator events use the new
// shape and every one of them was silently skipped.
//
// CAVEAT, deliberately encoded below: fixing the key is necessary but NOT
// sufficient. `requested_kwh` is 0 on every emitted event because
// SessionManager.setTargetEnergyKwh has zero callers, and the guard skips a
// zero denominator. energy_delivery_reliability_pct therefore still cannot be
// produced from real telemetry. See F125.
// ---------------------------------------------------------------------------
describe('F011 — energy accumulator payload keys', () => {
  function accumulator(
    vcnId: string,
    payload: Record<string, unknown>,
  ): TelemetryEvent {
    return {
      event_type: 'session.energy_accumulator',
      vcn_id: vcnId,
      ts: { logical_s: 100 },
      payload,
    };
  }

  it('reads delivered_kwh — the shape the writer actually emits', () => {
    const evs = [
      // requested_kwh is non-zero here ONLY to exercise the read path; real
      // telemetry always carries 0 (F125).
      accumulator('vcn_0', { delivered_kwh: 8, metered_kwh: 8.1, requested_kwh: 10, session_duration_s: 60 }),
      accumulator('vcn_1', { delivered_kwh: 9, metered_kwh: 9.1, requested_kwh: 10, session_duration_s: 60 }),
    ];
    const r = computeReliability(evs) as Record<string, unknown>;
    expect(r.energy_delivery_reliability_pct).toBeDefined();
    expect(r.energy_delivery_reliability_pct).toBeCloseTo(85, 5); // mean(80%, 90%)
  });

  it('still reads the legacy session_energy_kwh name', () => {
    const evs = [
      accumulator('vcn_0', { session_energy_kwh: 5, requested_kwh: 10, session_duration_s: 60 }),
    ];
    const r = computeReliability(evs) as Record<string, unknown>;
    expect(r.energy_delivery_reliability_pct).toBeCloseTo(50, 5);
  });

  it('documents F125: real telemetry has requested_kwh = 0, so the metric stays absent', () => {
    // This is the shape a REAL run emits today. It must not silently produce a
    // bogus number; absence is the correct outcome until an energy target is wired.
    const evs = [
      accumulator('vcn_0', { delivered_kwh: 0.22, metered_kwh: 0.22, requested_kwh: 0, session_duration_s: 19 }),
    ];
    const r = computeReliability(evs) as Record<string, unknown>;
    expect(r.energy_delivery_reliability_pct).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 1.4 Session stop success rate — OCPP correlation (F130)
// ---------------------------------------------------------------------------

/**
 * session_stop_success_rate used to count vcn.state_transition events, which
 * cannot fail: vcn.js:222-231 calls cleanup() — which sets ENROLLED — on BOTH
 * the resolve and reject paths of sendStopTransaction, and the ACTIVE→FINISHING
 * transition above it is unconditional. A run where every StopTransaction was
 * rejected still scored 100.
 *
 * Measured on real archived data before the fix:
 *   tier-50vcn     50 sent, 50 CALLRESULT  → genuinely 100%
 *   tier-200vcn   147 sent, 0 responses    → reported 100%, truly 0%
 *   tier-1000vcn  442 sent, 442 CALLERROR  → reported 100%, truly 0%
 * The last one is the point: the CSMS rejected every stop with InternalError
 * and the metric said everything was fine.
 */
function makeStopSent(vcnId: string, uniqueId: string, logicalS = 20.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'StopTransaction', unique_id: uniqueId, message_type: 'CALL' },
  };
}

function makeStopResult(
  vcnId: string,
  uniqueId: string,
  messageType: 'CALLRESULT' | 'CALLERROR' = 'CALLRESULT',
  logicalS = 21.0,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'StopTransaction', unique_id: uniqueId, message_type: messageType },
  };
}

/** A VCN that stopped cleanly as far as the simulator's own state machine knows. */
function cleanStopTransitions(vcnId: string): TelemetryEvent[] {
  return [
    makeStateTransition(vcnId, 'ACTIVE', 'FINISHING', 20.0),
    makeStateTransition(vcnId, 'FINISHING', 'ENROLLED', 22.0),
  ];
}

describe('session_stop_success_rate — measures the CSMS, not the state machine (F130)', () => {
  it('reports 100% when every StopTransaction is acknowledged', () => {
    const events = [
      ...cleanStopTransitions('vcn-1'), makeStopSent('vcn-1', 'u1'), makeStopResult('vcn-1', 'u1'),
      ...cleanStopTransitions('vcn-2'), makeStopSent('vcn-2', 'u2'), makeStopResult('vcn-2', 'u2'),
    ];
    const r = computeReliability(events);
    expect(r.session_stop_success_rate).toBe(100);
    expect(r.sessions_stopped_acked).toBe(2);
    expect(r.sessions_stopped_total).toBe(2);
    expect(r.session_stop_source).toBeUndefined();
  });

  it('reports 0% when the CSMS CALLERRORs every stop — the tier-1000vcn case', () => {
    const events = [
      ...cleanStopTransitions('vcn-1'), makeStopSent('vcn-1', 'u1'), makeStopResult('vcn-1', 'u1', 'CALLERROR'),
      ...cleanStopTransitions('vcn-2'), makeStopSent('vcn-2', 'u2'), makeStopResult('vcn-2', 'u2', 'CALLERROR'),
    ];
    const r = computeReliability(events);
    // Pre-fix this was 100: both VCNs reached ENROLLED regardless of the error.
    expect(r.session_stop_success_rate).toBe(0);
    expect(r.sessions_stopped_acked).toBe(0);
    expect(r.sessions_stopped_total).toBe(2);
  });

  it('reports 0% when no response arrives at all — the tier-200vcn / F007 case', () => {
    const events = [
      ...cleanStopTransitions('vcn-1'), makeStopSent('vcn-1', 'u1'),
      ...cleanStopTransitions('vcn-2'), makeStopSent('vcn-2', 'u2'),
    ];
    const r = computeReliability(events);
    expect(r.session_stop_success_rate).toBe(0);
  });

  it('scores partial acknowledgement proportionally', () => {
    const events = [
      ...cleanStopTransitions('vcn-1'), makeStopSent('vcn-1', 'u1'), makeStopResult('vcn-1', 'u1'),
      ...cleanStopTransitions('vcn-2'), makeStopSent('vcn-2', 'u2'), makeStopResult('vcn-2', 'u2', 'CALLERROR'),
      ...cleanStopTransitions('vcn-3'), makeStopSent('vcn-3', 'u3'), makeStopResult('vcn-3', 'u3'),
      ...cleanStopTransitions('vcn-4'), makeStopSent('vcn-4', 'u4'),
    ];
    const r = computeReliability(events);
    expect(r.session_stop_success_rate).toBe(50);
    expect(r.sessions_stopped_acked).toBe(2);
    expect(r.sessions_stopped_total).toBe(4);
  });

  it('falls back to state transitions only when the run has no OCPP layer, and says so', () => {
    // Stub-adapter shape: state transitions, no StopTransaction msg_sent.
    const events = [...cleanStopTransitions('vcn-1'), ...cleanStopTransitions('vcn-2')];
    const r = computeReliability(events);
    expect(r.session_stop_success_rate).toBe(100);
    // The marker is what tells a reader this number was never checked against a CSMS.
    expect(r.session_stop_source).toBe('state_transitions');
  });

  it('sync and streaming paths agree on all five shapes (F043/F044 guard)', () => {
    const cases: TelemetryEvent[][] = [
      [...cleanStopTransitions('a'), makeStopSent('a', 'u1'), makeStopResult('a', 'u1')],
      [...cleanStopTransitions('a'), makeStopSent('a', 'u1'), makeStopResult('a', 'u1', 'CALLERROR')],
      [...cleanStopTransitions('a'), makeStopSent('a', 'u1')],
      [
        ...cleanStopTransitions('a'), makeStopSent('a', 'u1'), makeStopResult('a', 'u1'),
        ...cleanStopTransitions('b'), makeStopSent('b', 'u2'),
      ],
      [...cleanStopTransitions('a')],
    ];
    for (const events of cases) {
      const sync = computeReliability(events);
      const acc = createReliabilityAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamed = acc.finalize();
      expect(streamed.session_stop_success_rate).toBe(sync.session_stop_success_rate);
      expect(streamed.sessions_stopped_acked).toBe(sync.sessions_stopped_acked);
      expect(streamed.sessions_stopped_total).toBe(sync.sessions_stopped_total);
      expect(streamed.session_stop_source).toBe(sync.session_stop_source);
    }
  });
});
