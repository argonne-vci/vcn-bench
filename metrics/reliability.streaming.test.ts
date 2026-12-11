// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 1 — Reliability
 * Tests createReliabilityAccumulator() factory and its streamingAccumulate()+finalize() methods.
 */

import { describe, it, expect } from 'vitest';
import { createReliabilityAccumulator } from './reliability.js';
import { computeReliability } from './reliability.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builder helpers (mirrors reliability.test.ts helpers)
// ---------------------------------------------------------------------------

function makeAvailabilitySnapshot(availabilityRate: number, logicalS = 30.0): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: {
      enrolled_vcns: 10,
      active_vcns: Math.round(availabilityRate * 10),
      availability_rate: availabilityRate,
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

function makeAuthorizeRequestUniqueId(vcnId: string, uniqueId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'Authorize', unique_id: uniqueId },
  };
}

function makeAuthorizeResponsePayloadFull(
  vcnId: string,
  uniqueId: string,
  status: 'Accepted' | 'Blocked',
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
    payload: { vcn_id: vcnId, setpoint_kw: setpointKw },
  };
}

function makeEnergyAccumulator(
  vcnId: string,
  deliveredKwh: number,
  requestedKwh: number,
  logicalS = 100.0,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      session_energy_kwh: deliveredKwh,
      requested_kwh: requestedKwh,
      energy_deficit_kwh: Math.max(0, requestedKwh - deliveredKwh),
    },
  };
}

// ---------------------------------------------------------------------------
// Helper: feed an array of events through the streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(events: TelemetryEvent[]) {
  const acc = createReliabilityAccumulator();
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createReliabilityAccumulator', () => {
  // -------------------------------------------------------------------------
  // Empty stream
  // -------------------------------------------------------------------------

  it('returns { status: "n/a" } for empty event stream', () => {
    const result = streamAccumulate([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } for irrelevant events only', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = streamAccumulate(events);
    expect(result.status).toBe('n/a');
  });

  // -------------------------------------------------------------------------
  // Identity test: streaming accumulator == computeReliability() on same events
  // -------------------------------------------------------------------------

  it('identity: matches computeReliability() for synthetic full-coverage fixture', () => {
    const events: TelemetryEvent[] = [
      // fleet.availability_snapshot: 9/10 operational → 90% uptime
      ...Array.from({ length: 9 }, (_, i) => makeAvailabilitySnapshot(0.9, 10 + i)),
      makeAvailabilitySnapshot(0.0, 19),

      // vcn.state_transition: 3 ENROLLED→ACTIVE (success), 1 IDLE→ACTIVE (non-clean)
      makeStateTransition('vcn_0', 'ENROLLED', 'ACTIVE', 20),
      makeStateTransition('vcn_1', 'ENROLLED', 'ACTIVE', 21),
      makeStateTransition('vcn_2', 'ENROLLED', 'ACTIVE', 22),
      makeStateTransition('vcn_3', 'IDLE', 'ACTIVE', 23),

      // vcn.state_transition: stops — 4 from ACTIVE to ENROLLED
      makeStateTransition('vcn_0', 'ACTIVE', 'ENROLLED', 80),
      makeStateTransition('vcn_1', 'ACTIVE', 'ENROLLED', 81),
      makeStateTransition('vcn_2', 'ACTIVE', 'ENROLLED', 82),
      makeStateTransition('vcn_3', 'ACTIVE', 'ENROLLED', 83),

      // Authorize round-trips: 2 sent, 2 accepted
      makeAuthorizeRequestUniqueId('vcn_0', 'uid-001', 5),
      makeAuthorizeRequestUniqueId('vcn_1', 'uid-002', 5),
      makeAuthorizeResponsePayloadFull('vcn_0', 'uid-001', 'Accepted', 6),
      makeAuthorizeResponsePayloadFull('vcn_1', 'uid-002', 'Accepted', 6),

      // dispatch.command_sent + control.setpoint_received
      makeCommandSent('vcn_0', 'cmd-001', 30),
      makeCommandSent('vcn_1', 'cmd-002', 30),
      makeSetpointReceived('vcn_0', 5.0, 31),
      makeSetpointReceived('vcn_1', 5.0, 31),

      // session.energy_accumulator
      makeEnergyAccumulator('vcn_0', 10.0, 10.0, 100),
      makeEnergyAccumulator('vcn_1', 9.0, 10.0, 100),
    ];

    const streamingResult = streamAccumulate(events);
    const inMemoryResult = computeReliability(events);

    expect(streamingResult).toEqual(inMemoryResult);
  });

  // -------------------------------------------------------------------------
  // Uptime
  // -------------------------------------------------------------------------

  it('uptime: 9/10 snapshots operational → WARN', () => {
    const events: TelemetryEvent[] = [
      ...Array.from({ length: 9 }, (_, i) => makeAvailabilitySnapshot(0.9, i)),
      makeAvailabilitySnapshot(0.0, 9),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming.uptime_pct).toBeCloseTo(inmem.uptime_pct!, 4);
    expect(streaming.status).toBe('WARN');
  });

  // -------------------------------------------------------------------------
  // Session start/stop rates
  // -------------------------------------------------------------------------

  it('session start: 7/8 from ENROLLED → 87.5%', () => {
    const events: TelemetryEvent[] = [
      ...Array.from({ length: 7 }, (_, i) => makeStateTransition(`vcn_${i}`, 'ENROLLED', 'ACTIVE')),
      makeStateTransition('vcn_7', 'IDLE', 'ACTIVE'),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming.session_start_success_rate).toBeCloseTo(inmem.session_start_success_rate!, 4);
    expect(streaming).toEqual(inmem);
  });

  it('session stop: all clean stops → 100%', () => {
    const events: TelemetryEvent[] = [
      makeStateTransition('vcn_0', 'ACTIVE', 'ENROLLED', 50),
      makeStateTransition('vcn_1', 'ACTIVE', 'FINISHING', 51),
      makeStateTransition('vcn_2', 'ACTIVE', 'IDLE', 52),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.session_stop_success_rate).toBeCloseTo(100.0, 4);
  });

  // -------------------------------------------------------------------------
  // Auth success rate
  // -------------------------------------------------------------------------

  it('auth: 2 sent, 1 accepted → 50%', () => {
    const events: TelemetryEvent[] = [
      makeAuthorizeRequestUniqueId('vcn_0', 'uid-A', 5),
      makeAuthorizeRequestUniqueId('vcn_1', 'uid-B', 5),
      makeAuthorizeResponsePayloadFull('vcn_0', 'uid-A', 'Accepted', 6),
      makeAuthorizeResponsePayloadFull('vcn_1', 'uid-B', 'Blocked', 6),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
    const authRate = (streaming as Record<string, unknown>)['auth_success_rate'] as number;
    expect(authRate).toBeCloseTo(50.0, 4);
  });

  // -------------------------------------------------------------------------
  // Event reliability (command confirmed via setpoint_received)
  // -------------------------------------------------------------------------

  it('event reliability: setpoint_received before command ts is NOT a confirmation', () => {
    const events: TelemetryEvent[] = [
      makeSetpointReceived('vcn_0', 5.0, 5.0),  // ts=5, before command
      makeCommandSent('vcn_0', 'cmd-001', 10.0), // ts=10
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.event_reliability_pct).toBeCloseTo(0.0, 4);
  });

  it('event reliability: 8/10 commands confirmed → 80%', () => {
    const events: TelemetryEvent[] = [
      ...Array.from({ length: 10 }, (_, i) => makeCommandSent(`vcn_${i}`, `cmd-${i}`, 10.0)),
      ...Array.from({ length: 8 }, (_, i) => makeSetpointReceived(`vcn_${i}`, 5.0, 11.0)),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Energy delivery reliability
  // -------------------------------------------------------------------------

  it('energy delivery: 3 VCNs at 100%, 95%, 80% → avg 91.67%', () => {
    const events: TelemetryEvent[] = [
      makeEnergyAccumulator('vcn_0', 10.0, 10.0, 100),
      makeEnergyAccumulator('vcn_1', 9.5, 10.0, 101),
      makeEnergyAccumulator('vcn_2', 8.0, 10.0, 102),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.energy_delivery_reliability_pct).toBeCloseTo(91.67, 1);
  });

  it('energy delivery: skips accumulators with zero requested_kwh', () => {
    const events: TelemetryEvent[] = [
      makeEnergyAccumulator('vcn_0', 0.0, 0.0, 100),
      makeEnergyAccumulator('vcn_1', 10.0, 10.0, 101),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeReliability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.energy_delivery_reliability_pct).toBeCloseTo(100.0, 4);
  });
});
