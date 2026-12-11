// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 2 — Responsiveness
 * Tests createResponsivenessAccumulator() factory and its streamingAccumulate()+finalize() methods.
 */

import { describe, it, expect } from 'vitest';
import { createResponsivenessAccumulator } from './responsiveness.js';
import { computeResponsiveness } from './responsiveness.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builder helpers
// ---------------------------------------------------------------------------

function makeCurtailmentCommand(
  vcnId: string,
  commandId: string,
  targetKw: number,
  logicalS = 10.0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, is_curtailment: true, target_kw: targetKw },
  };
}

function makeRaiseCommand(
  vcnId: string,
  commandId: string,
  targetKw: number,
  logicalS = 10.0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, is_curtailment: false, target_kw: targetKw },
  };
}

function makePowerConfirmed(
  vcnId: string,
  commandId: string,
  responseTimeS: number,
  logicalS = 12.0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.power_confirmed',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, response_time_s: responseTimeS },
  };
}

function makeRaiseReacted(
  vcnId: string,
  commandId: string,
  responseTimeS: number,
  logicalS = 12.0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.raise_reacted',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, response_time_s: responseTimeS },
  };
}

function makeMsgSent(vcnId: string, uniqueId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'BootNotification', unique_id: uniqueId },
  };
}

function makeMsgReceived(vcnId: string, uniqueId: string, logicalS = 5.5): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'BootNotification', unique_id: uniqueId },
  };
}

function makeScpReceived(vcnId: string, logicalS = 11.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'SetChargingProfile' },
  };
}

function makePowerOutput(
  vcnId: string,
  powerKw: number,
  logicalS = 15.0,
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

// ---------------------------------------------------------------------------
// Helper: feed events through streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(events: TelemetryEvent[]) {
  const acc = createResponsivenessAccumulator();
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createResponsivenessAccumulator', () => {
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
  // Identity test: streaming accumulator == computeResponsiveness() on same events
  // -------------------------------------------------------------------------

  it('identity: matches computeResponsiveness() for comprehensive fixture', () => {
    const events: TelemetryEvent[] = [
      // Curtailment commands
      makeCurtailmentCommand('vcn_0', 'cmd-001', 5.0, 10.0),
      makeCurtailmentCommand('vcn_1', 'cmd-002', 5.0, 10.5),
      makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
      makePowerConfirmed('vcn_1', 'cmd-002', 3.0, 13.5),

      // Raise command
      makeRaiseCommand('vcn_0', 'cmd-003', 10.0, 20.0),
      makeRaiseReacted('vcn_0', 'cmd-003', 1.5, 21.5),

      // SCP → power_confirmed device response time
      makeScpReceived('vcn_0', 11.0),
      makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),

      // RTT: msg_sent → msg_received
      makeMsgSent('vcn_0', 'uid-001', 5.0),
      makeMsgReceived('vcn_0', 'uid-001', 5.5),

      // Ramp: curtailment command to 5 kW; power reaches 4.5 (90%) at t=12.2
      makePowerOutput('vcn_0', 4.5, 12.2),
    ];

    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);

    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Curtailment response time (2.1)
  // -------------------------------------------------------------------------

  it('curtailment response time: uses response_time_s from event payload', () => {
    const events: TelemetryEvent[] = [
      makeCurtailmentCommand('vcn_0', 'cmd-001', 5.0, 10.0),
      makePowerConfirmed('vcn_0', 'cmd-001', 3.5, 13.5),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.curtailment_response_time_p95_s).toBeCloseTo(3.5, 4);
    expect(streaming.curtailment_event_count).toBe(1);
    expect(streaming.status).toBe('PASS'); // <= 5s threshold
  });

  it('curtailment response time: calculates from ts delta when response_time_s missing', () => {
    const events: TelemetryEvent[] = [
      makeCurtailmentCommand('vcn_0', 'cmd-001', 5.0, 10.0),
      {
        event_type: 'dispatch.power_confirmed',
        vcn_id: 'vcn_0',
        ts: { logical_s: 15.0 },
        payload: { command_id: 'cmd-001' }, // no response_time_s
      },
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    // delta = 15 - 10 = 5s exactly; passes 5s threshold
    expect(streaming.curtailment_response_time_p95_s).toBeCloseTo(5.0, 4);
  });

  it('curtailment response > 5s → FAIL', () => {
    const events: TelemetryEvent[] = [
      makeCurtailmentCommand('vcn_0', 'cmd-001', 5.0, 10.0),
      makePowerConfirmed('vcn_0', 'cmd-001', 6.0, 16.0),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.status).toBe('FAIL');
  });

  // -------------------------------------------------------------------------
  // Raise reaction time (2.2) — informational, no threshold
  // -------------------------------------------------------------------------

  it('raise response time: populates p50 and p95', () => {
    const events: TelemetryEvent[] = [
      makeRaiseCommand('vcn_0', 'cmd-001', 10.0, 20.0),
      makeRaiseCommand('vcn_1', 'cmd-002', 10.0, 20.5),
      makeRaiseReacted('vcn_0', 'cmd-001', 1.5, 21.5),
      makeRaiseReacted('vcn_1', 'cmd-002', 2.0, 22.5),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.raise_event_count).toBe(2);
    expect(streaming.raise_response_time_p50_s).toBeDefined();
  });

  // -------------------------------------------------------------------------
  // Data exchange latency (2.5)
  // -------------------------------------------------------------------------

  it('data exchange latency: msg_sent to msg_received RTT via unique_id', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'uid-001', 5.0),
      makeMsgReceived('vcn_0', 'uid-001', 5.5),
      makeMsgSent('vcn_1', 'uid-002', 6.0),
      makeMsgReceived('vcn_1', 'uid-002', 6.5),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.data_exchange_latency_p50_s).toBeCloseTo(0.5, 4);
  });

  // -------------------------------------------------------------------------
  // Ramp time (2.4)
  // -------------------------------------------------------------------------

  it('ramp time: first power_output >= 90% of target kW records ramp time', () => {
    const events: TelemetryEvent[] = [
      makeCurtailmentCommand('vcn_0', 'cmd-001', 10.0, 10.0), // target = 10 kW
      makePowerOutput('vcn_0', 5.0, 11.0),   // 50% — not yet
      makePowerOutput('vcn_0', 9.0, 12.0),   // 90% — exact threshold → ramp at t=12; ramp time = 2s
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeResponsiveness(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.ramp_time_p50_s).toBeDefined();
    expect(streaming.ramp_time_p50_s).toBeCloseTo(2.0, 4);
  });
});
