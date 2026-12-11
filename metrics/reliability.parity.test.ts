// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F044 — Sync/Streaming Parity Test for Category 1 (Reliability).
 *
 * `reliability.ts` carries the same logic twice: `computeReliability()` walks a
 * materialised `TelemetryEvent[]`, while `createReliabilityAccumulator()` folds
 * the same events one at a time out of the JSONL stream. The comment at
 * reliability.ts:196-198 says the two must be kept "byte-for-byte equivalent …
 * by hand" because nothing guards them. This file is that guard.
 *
 * Contract: for the same events, both paths MUST return the same object —
 * every key of ReliabilityResult, not a subset:
 *   status
 *   uptime_pct / uptime_snapshots_total / uptime_snapshots_operational
 *   session_start_success_rate / sessions_started_successfully / sessions_started_total
 *   session_stop_success_rate / sessions_stopped_acked / sessions_stopped_total
 *   session_stop_source
 *   auth_success_rate / auth_sent / auth_accepted
 *   event_reliability_pct / commands_confirmed / commands_sent
 *   energy_delivery_reliability_pct
 *
 * The `dispatch.command_sent` denominator cases below were written as `it.fails`
 * because the two paths disagreed; the streaming half was fixed under F148 and
 * they are now live assertions. They are the regression guard for that fix.
 */

import { describe, it, expect } from 'vitest';
import { computeReliability, createReliabilityAccumulator } from './reliability.js';
import type { ReliabilityResult, TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function makeAvailabilitySnapshot(logicalS: number, rate: number): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: { availability_rate: rate },
  };
}

function makeStateTransition(
  vcnId: string,
  logicalS: number,
  fromState: string,
  toState: string,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { from_state: fromState, to_state: toState },
  };
}

function makeMsgSent(
  vcnId: string,
  logicalS: number,
  action: string,
  uniqueId: string,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, unique_id: uniqueId },
  };
}

function makeAuthReceived(
  vcnId: string,
  logicalS: number,
  uniqueId: string,
  status: string,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      action: 'Authorize',
      unique_id: uniqueId,
      message_type: 'CALLRESULT',
      payload_full: { idTagInfo: { status } },
    },
  };
}

function makeStopReceived(
  vcnId: string,
  logicalS: number,
  uniqueId: string,
  messageType: 'CALLRESULT' | 'CALLERROR',
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'StopTransaction', unique_id: uniqueId, message_type: messageType },
  };
}

function makeCommandSent(
  vcnId: string | null | undefined,
  logicalS: number,
  commandId?: string,
): TelemetryEvent {
  const payload: Record<string, unknown> = { target_kw: 7.2 };
  if (commandId !== undefined) payload['command_id'] = commandId;
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload,
  };
}

function makeSetpointReceived(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'control.setpoint_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { setpoint_kw: 7.2 },
  };
}

function makeEnergyAccumulator(
  vcnId: string,
  logicalS: number,
  payload: Record<string, unknown>,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload,
  };
}

// ---------------------------------------------------------------------------
// Runner — both paths over the same array
// ---------------------------------------------------------------------------

function bothPaths(events: TelemetryEvent[]): {
  sync: ReliabilityResult;
  streaming: ReliabilityResult;
} {
  const sync = computeReliability(events);
  const acc = createReliabilityAccumulator();
  for (const e of events) acc.streamingAccumulate(e);
  return { sync, streaming: acc.finalize() };
}

// ---------------------------------------------------------------------------
// Scenario 1 — multi-VCN happy path, every sub-metric populated
// ---------------------------------------------------------------------------

describe('F044 — reliability sync/streaming parity: multi-VCN happy path', () => {
  /**
   * 3 VCNs, every one of the six sub-metrics exercised and all scoring 100:
   *   1.1 uptime          — 4 snapshots, all availability_rate > 0
   *   1.3 session start   — 3 transitions to ACTIVE (2 from ENROLLED, 1 from IDLE)
   *   1.4 session stop    — 3 StopTransaction sends, 3 CALLRESULTs
   *   auth                — 3 Authorize sends, 3 Accepted
   *   1.2 event response  — 3 commands, each followed by a setpoint for that VCN
   *   1.5 energy          — 3 accumulators, delivered == requested
   */
  function happyEvents(): TelemetryEvent[] {
    return [
      makeAvailabilitySnapshot(5, 1.0),
      makeAvailabilitySnapshot(10, 1.0),
      makeAvailabilitySnapshot(15, 0.95),
      makeAvailabilitySnapshot(20, 1.0),

      makeMsgSent('VCN-001', 1, 'Authorize', 'auth-1'),
      makeMsgSent('VCN-002', 2, 'Authorize', 'auth-2'),
      makeMsgSent('VCN-003', 3, 'Authorize', 'auth-3'),
      makeAuthReceived('VCN-001', 1.2, 'auth-1', 'Accepted'),
      makeAuthReceived('VCN-002', 2.2, 'auth-2', 'Accepted'),
      makeAuthReceived('VCN-003', 3.2, 'auth-3', 'Accepted'),

      makeStateTransition('VCN-001', 4, 'ENROLLED', 'ACTIVE'),
      makeStateTransition('VCN-002', 5, 'ENROLLED', 'ACTIVE'),
      makeStateTransition('VCN-003', 6, 'IDLE', 'ACTIVE'),

      makeCommandSent('VCN-001', 10, 'cmd-1'),
      makeCommandSent('VCN-002', 11, 'cmd-2'),
      makeCommandSent('VCN-003', 12, 'cmd-3'),
      makeSetpointReceived('VCN-001', 10.5),
      makeSetpointReceived('VCN-002', 11.5),
      makeSetpointReceived('VCN-003', 12.5),

      makeMsgSent('VCN-001', 30, 'StopTransaction', 'stop-1'),
      makeMsgSent('VCN-002', 31, 'StopTransaction', 'stop-2'),
      makeMsgSent('VCN-003', 32, 'StopTransaction', 'stop-3'),
      makeStopReceived('VCN-001', 30.3, 'stop-1', 'CALLRESULT'),
      makeStopReceived('VCN-002', 31.3, 'stop-2', 'CALLRESULT'),
      makeStopReceived('VCN-003', 32.3, 'stop-3', 'CALLRESULT'),

      makeStateTransition('VCN-001', 33, 'ACTIVE', 'ENROLLED'),
      makeStateTransition('VCN-002', 34, 'ACTIVE', 'ENROLLED'),
      makeStateTransition('VCN-003', 35, 'ACTIVE', 'IDLE'),

      makeEnergyAccumulator('VCN-001', 36, { requested_kwh: 10, delivered_kwh: 10 }),
      makeEnergyAccumulator('VCN-002', 37, { requested_kwh: 20, delivered_kwh: 20 }),
      makeEnergyAccumulator('VCN-003', 38, { requested_kwh: 5, delivered_kwh: 5 }),
    ];
  }

  it('returns identical full result objects for both paths', () => {
    const { sync, streaming } = bothPaths(happyEvents());
    expect(streaming).toEqual(sync);
  });

  it('every ReliabilityResult key holds the same expected value in both paths', () => {
    const { sync, streaming } = bothPaths(happyEvents());

    // 1.1 Control service uptime
    expect(sync.uptime_pct).toBe(100);
    expect(streaming.uptime_pct).toBe(100);
    expect(sync.uptime_snapshots_total).toBe(4);
    expect(streaming.uptime_snapshots_total).toBe(4);
    expect(sync.uptime_snapshots_operational).toBe(4);
    expect(streaming.uptime_snapshots_operational).toBe(4);

    // 1.3 Session start success rate
    expect(sync.session_start_success_rate).toBe(100);
    expect(streaming.session_start_success_rate).toBe(100);
    expect(sync.sessions_started_successfully).toBe(3);
    expect(streaming.sessions_started_successfully).toBe(3);
    expect(sync.sessions_started_total).toBe(3);
    expect(streaming.sessions_started_total).toBe(3);

    // 1.4 Session stop success rate — OCPP ack correlation, not the fallback
    expect(sync.session_stop_success_rate).toBe(100);
    expect(streaming.session_stop_success_rate).toBe(100);
    expect(sync.sessions_stopped_acked).toBe(3);
    expect(streaming.sessions_stopped_acked).toBe(3);
    expect(sync.sessions_stopped_total).toBe(3);
    expect(streaming.sessions_stopped_total).toBe(3);
    expect(sync.session_stop_source).toBeUndefined();
    expect(streaming.session_stop_source).toBeUndefined();

    // Auth success rate
    expect(sync.auth_success_rate).toBe(100);
    expect(streaming.auth_success_rate).toBe(100);
    expect(sync.auth_sent).toBe(3);
    expect(streaming.auth_sent).toBe(3);
    expect(sync.auth_accepted).toBe(3);
    expect(streaming.auth_accepted).toBe(3);

    // 1.2 Event response reliability
    expect(sync.event_reliability_pct).toBe(100);
    expect(streaming.event_reliability_pct).toBe(100);
    expect(sync.commands_confirmed).toBe(3);
    expect(streaming.commands_confirmed).toBe(3);
    expect(sync.commands_sent).toBe(3);
    expect(streaming.commands_sent).toBe(3);

    // 1.5 Energy delivery reliability
    expect(sync.energy_delivery_reliability_pct).toBe(100);
    expect(streaming.energy_delivery_reliability_pct).toBe(100);

    // Overall
    expect(sync.status).toBe('PASS');
    expect(streaming.status).toBe('PASS');
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 — edge case: no events at all
// ---------------------------------------------------------------------------

describe('F044 — reliability sync/streaming parity: empty event array', () => {
  it('both paths return the bare n/a result', () => {
    const { sync, streaming } = bothPaths([]);
    expect(sync).toEqual({ status: 'n/a' });
    expect(streaming).toEqual({ status: 'n/a' });
    expect(streaming).toEqual(sync);
  });

  it('both paths return n/a when events exist but none are reliability-relevant', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'model.power_output', vcn_id: 'VCN-001', ts: { logical_s: 1 }, payload: { power_kw: 7 } },
      { event_type: 'runtime.run_completed', ts: { logical_s: 2 }, payload: {} },
    ];
    const { sync, streaming } = bothPaths(events);
    expect(sync).toEqual({ status: 'n/a' });
    expect(streaming).toEqual({ status: 'n/a' });
    expect(streaming).toEqual(sync);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3 — boundary: failed stops, rejected auth, unconfirmed commands,
//              missing / legacy energy payload fields
// ---------------------------------------------------------------------------

describe('F044 — reliability sync/streaming parity: failures and missing payload fields', () => {
  /**
   * Every sub-metric scores below 100, and several payload shapes are degraded:
   *   1.1 uptime          — 1 of 5 snapshots has availability_rate 0 → 80
   *   1.3 session start   — 3 to ACTIVE, one from ERROR → 66.67
   *   1.4 session stop    — 4 sends: 2 CALLRESULT, 1 CALLERROR, 1 unanswered → 50
   *   auth                — 4 sends: 2 Accepted, 1 Rejected, 1 unanswered → 50
   *   1.2 event response  — 3 commands: 1 confirmed, 1 setpoint too early,
   *                         1 VCN with no setpoint at all → 33.33
   *   1.5 energy          — 5 accumulators, 3 skipped (requested null, requested 0,
   *                         delivered null); 8/10 and legacy 6/10 counted → 70
   */
  function degradedEvents(): TelemetryEvent[] {
    return [
      makeAvailabilitySnapshot(5, 1.0),
      makeAvailabilitySnapshot(10, 0),
      makeAvailabilitySnapshot(15, 1.0),
      makeAvailabilitySnapshot(20, 1.0),
      makeAvailabilitySnapshot(25, 1.0),

      makeMsgSent('VCN-001', 1, 'Authorize', 'auth-1'),
      makeMsgSent('VCN-002', 2, 'Authorize', 'auth-2'),
      makeMsgSent('VCN-003', 3, 'Authorize', 'auth-3'),
      makeMsgSent('VCN-004', 4, 'Authorize', 'auth-4'),
      makeAuthReceived('VCN-001', 1.2, 'auth-1', 'Accepted'),
      makeAuthReceived('VCN-002', 2.2, 'auth-2', 'Accepted'),
      makeAuthReceived('VCN-003', 3.2, 'auth-3', 'Rejected'),
      // auth-4 never answered

      makeStateTransition('VCN-001', 6, 'ENROLLED', 'ACTIVE'),
      makeStateTransition('VCN-002', 7, 'IDLE', 'ACTIVE'),
      makeStateTransition('VCN-003', 8, 'ERROR', 'ACTIVE'),

      makeCommandSent('VCN-001', 10, 'cmd-1'),
      makeCommandSent('VCN-002', 20, 'cmd-2'),
      makeCommandSent('VCN-003', 30, 'cmd-3'),
      makeSetpointReceived('VCN-001', 10.5), // confirmed
      makeSetpointReceived('VCN-002', 19.9), // too early — before cmd-2
      // VCN-003 never receives a setpoint

      makeMsgSent('VCN-001', 40, 'StopTransaction', 'stop-1'),
      makeMsgSent('VCN-002', 41, 'StopTransaction', 'stop-2'),
      makeMsgSent('VCN-003', 42, 'StopTransaction', 'stop-3'),
      makeMsgSent('VCN-004', 43, 'StopTransaction', 'stop-4'),
      makeStopReceived('VCN-001', 40.3, 'stop-1', 'CALLRESULT'),
      makeStopReceived('VCN-002', 41.3, 'stop-2', 'CALLRESULT'),
      makeStopReceived('VCN-003', 42.3, 'stop-3', 'CALLERROR'), // rejection, not an ack
      // stop-4 never answered

      // Clean state transitions everywhere — proves the OCPP branch wins and the
      // fallback's unfailable 100% (F130) does not leak into either path.
      makeStateTransition('VCN-001', 44, 'ACTIVE', 'ENROLLED'),
      makeStateTransition('VCN-002', 45, 'ACTIVE', 'ENROLLED'),
      makeStateTransition('VCN-003', 46, 'ACTIVE', 'FINISHING'),
      makeStateTransition('VCN-004', 47, 'ACTIVE', 'IDLE'),

      makeEnergyAccumulator('VCN-001', 50, { requested_kwh: 10, delivered_kwh: 8 }),
      makeEnergyAccumulator('VCN-002', 51, { requested_kwh: 10, session_energy_kwh: 6 }), // legacy key
      makeEnergyAccumulator('VCN-003', 52, { requested_kwh: null, delivered_kwh: 5 }),    // skipped
      makeEnergyAccumulator('VCN-004', 53, { requested_kwh: 0, delivered_kwh: 5 }),       // skipped
      makeEnergyAccumulator('VCN-005', 54, { requested_kwh: 10 }),                        // skipped
    ];
  }

  it('returns identical full result objects for both paths', () => {
    const { sync, streaming } = bothPaths(degradedEvents());
    expect(streaming).toEqual(sync);
  });

  it('every ReliabilityResult key holds the same degraded value in both paths', () => {
    const { sync, streaming } = bothPaths(degradedEvents());

    expect(sync.uptime_pct).toBe(80);
    expect(streaming.uptime_pct).toBe(80);
    expect(sync.uptime_snapshots_total).toBe(5);
    expect(streaming.uptime_snapshots_total).toBe(5);
    expect(sync.uptime_snapshots_operational).toBe(4);
    expect(streaming.uptime_snapshots_operational).toBe(4);

    expect(sync.session_start_success_rate).toBe(66.67);
    expect(streaming.session_start_success_rate).toBe(66.67);
    expect(sync.sessions_started_successfully).toBe(2);
    expect(streaming.sessions_started_successfully).toBe(2);
    expect(sync.sessions_started_total).toBe(3);
    expect(streaming.sessions_started_total).toBe(3);

    expect(sync.session_stop_success_rate).toBe(50);
    expect(streaming.session_stop_success_rate).toBe(50);
    expect(sync.sessions_stopped_acked).toBe(2);
    expect(streaming.sessions_stopped_acked).toBe(2);
    expect(sync.sessions_stopped_total).toBe(4);
    expect(streaming.sessions_stopped_total).toBe(4);
    expect(sync.session_stop_source).toBeUndefined();
    expect(streaming.session_stop_source).toBeUndefined();

    expect(sync.auth_success_rate).toBe(50);
    expect(streaming.auth_success_rate).toBe(50);
    expect(sync.auth_sent).toBe(4);
    expect(streaming.auth_sent).toBe(4);
    expect(sync.auth_accepted).toBe(2);
    expect(streaming.auth_accepted).toBe(2);

    expect(sync.event_reliability_pct).toBe(33.33);
    expect(streaming.event_reliability_pct).toBe(33.33);
    expect(sync.commands_confirmed).toBe(1);
    expect(streaming.commands_confirmed).toBe(1);
    expect(sync.commands_sent).toBe(3);
    expect(streaming.commands_sent).toBe(3);

    // (8/10 + 6/10) / 2 = 70
    expect(sync.energy_delivery_reliability_pct).toBe(70);
    expect(streaming.energy_delivery_reliability_pct).toBe(70);

    expect(sync.status).toBe('FAIL');
    expect(streaming.status).toBe('FAIL');
  });
});

// ---------------------------------------------------------------------------
// Scenario 4 — boundary: no OCPP layer, so 1.4 uses the state-transition fallback
// ---------------------------------------------------------------------------

describe('F044 — reliability sync/streaming parity: state-transition stop fallback', () => {
  function stubAdapterEvents(): TelemetryEvent[] {
    return [
      makeStateTransition('VCN-001', 1, 'ENROLLED', 'ACTIVE'),
      makeStateTransition('VCN-002', 2, 'ENROLLED', 'ACTIVE'),
      makeStateTransition('VCN-001', 10, 'ACTIVE', 'ENROLLED'),
      makeStateTransition('VCN-002', 11, 'ACTIVE', 'ERROR'), // not a clean stop
    ];
  }

  it('returns identical full result objects for both paths', () => {
    const { sync, streaming } = bothPaths(stubAdapterEvents());
    expect(streaming).toEqual(sync);
  });

  it('both paths flag session_stop_source and omit the OCPP ack counts', () => {
    const { sync, streaming } = bothPaths(stubAdapterEvents());

    expect(sync.session_stop_success_rate).toBe(50);
    expect(streaming.session_stop_success_rate).toBe(50);
    expect(sync.session_stop_source).toBe('state_transitions');
    expect(streaming.session_stop_source).toBe('state_transitions');
    // The fallback reports no ack counts at all.
    expect(sync.sessions_stopped_acked).toBeUndefined();
    expect(streaming.sessions_stopped_acked).toBeUndefined();
    expect(sync.sessions_stopped_total).toBeUndefined();
    expect(streaming.sessions_stopped_total).toBeUndefined();

    expect(sync.session_start_success_rate).toBe(100);
    expect(streaming.session_start_success_rate).toBe(100);
    expect(sync.status).toBe('FAIL');
    expect(streaming.status).toBe('FAIL');
  });
});

// ---------------------------------------------------------------------------
// Scenario 5 — 1.2 denominator: how each path counts dispatch.command_sent
// ---------------------------------------------------------------------------

describe('F044 — reliability sync/streaming parity: dispatch.command_sent denominator', () => {
  /**
   * PARITY MISMATCH — FIXED (F148). Kept as the regression guard.
   *
   * Sync counts EVERY `dispatch.command_sent` event. Streaming used to store
   * commands in a `Map` keyed by `command_id`, and only when `command_id != null`,
   * so it silently dropped any command that carries no id. Real telemetry emits
   * two shapes of this event and only one carries the id — on a measured 470 MB
   * run that was 1,000 of 58,092 commands kept.
   *
   * Events: 3 commands for VCN-001, only the first two carry a command_id.
   * All three are confirmed by a later setpoint.
   *   both paths → commands_sent 3, commands_confirmed 3, event_reliability_pct 100
   */
  it('an id-less command_sent is counted by both paths', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 'cmd-1'),
      makeCommandSent('VCN-001', 11, 'cmd-2'),
      makeCommandSent('VCN-001', 12), // no command_id
      makeSetpointReceived('VCN-001', 20),
    ];
    const { sync, streaming } = bothPaths(events);
    expect(streaming.commands_sent).toBe(sync.commands_sent);
    expect(streaming.commands_confirmed).toBe(sync.commands_confirmed);
  });

  /**
   * PARITY MISMATCH — FIXED (F148). Same root cause; here the headline percentage moved too.
   *
   * The id-less command is NOT confirmed (no setpoint for VCN-002 after t=12).
   * Before the fix streaming reported 100 here and sync reported 66.67 — the
   * dropped command took the failure with it.
   *   both paths → commands_sent 3, commands_confirmed 2, event_reliability_pct 66.67
   */
  it('an unconfirmed id-less command drops the rate on both paths', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 'cmd-1'),
      makeCommandSent('VCN-001', 11, 'cmd-2'),
      makeCommandSent('VCN-002', 12), // no command_id, never confirmed
      makeSetpointReceived('VCN-001', 20),
    ];
    const { sync, streaming } = bothPaths(events);
    expect(streaming.event_reliability_pct).toBe(sync.event_reliability_pct);
    // Absolute, not just equal: two paths agreeing on a wrong number is not parity.
    expect(sync.commands_sent).toBe(3);
    expect(sync.commands_confirmed).toBe(2);
    expect(sync.event_reliability_pct).toBe(66.67);
  });

  /**
   * PARITY MISMATCH — FIXED (F148). The `Map` also de-duplicated retries.
   *
   * Two `dispatch.command_sent` events share `command_id` "cmd-dup" (a retry).
   * A retry is a second dispatch, so both count. Streaming used to keep one
   * entry, last write wins.
   *   both paths → commands_sent 3, commands_confirmed 3, event_reliability_pct 100
   */
  it('a repeated command_id is counted twice by both paths', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 'cmd-dup'),
      makeCommandSent('VCN-001', 11, 'cmd-dup'), // retry, same id
      makeCommandSent('VCN-002', 12, 'cmd-other'),
      makeSetpointReceived('VCN-001', 20),
      makeSetpointReceived('VCN-002', 21),
    ];
    const { sync, streaming } = bothPaths(events);
    expect(streaming.commands_sent).toBe(sync.commands_sent);
    expect(streaming.commands_confirmed).toBe(sync.commands_confirmed);
    expect(sync.commands_sent).toBe(3);
  });

  it('parity holds when every command carries a distinct command_id', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 'cmd-1'),
      makeCommandSent('VCN-001', 11, 'cmd-2'),
      makeCommandSent('VCN-002', 12, 'cmd-3'),
      makeSetpointReceived('VCN-001', 20),
      // VCN-002 never confirms
    ];
    const { sync, streaming } = bothPaths(events);
    expect(streaming).toEqual(sync);
    expect(sync.commands_sent).toBe(3);
    expect(sync.commands_confirmed).toBe(2);
    expect(sync.event_reliability_pct).toBe(66.67);
  });
});
