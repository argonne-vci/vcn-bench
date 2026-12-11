// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 32 — Sync/Streaming Parity Test for Responsiveness worst-event tracking.
 *
 * Asserts that for a hand-built event array, computeResponsiveness() (sync) and
 * createResponsivenessAccumulator() (streaming, fed event-by-event and finalized)
 * return IDENTICAL values for:
 *   - device_response_time_max_s
 *   - worst_device_response_vcn_id
 *   - worst_device_response_latency_s
 *   - worst_curtailment_vcn_id
 *   - worst_curtailment_latency_s
 *
 * This is the Pitfall 2 parity contract from RESEARCH.md.
 */

import { describe, it, expect } from 'vitest';
import { computeResponsiveness, createResponsivenessAccumulator } from './responsiveness.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function makeScpReceived(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'SetChargingProfile' },
  };
}

function makePowerConfirmed(
  vcnId: string,
  commandId: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'dispatch.power_confirmed',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, actual_kw: 3.0, target_kw: 4.0 },
  };
}

function makeCommandSent(
  vcnId: string,
  commandId: string,
  logicalS: number,
  isCurtailment: boolean,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      command_id: commandId,
      target_kw: 5.0,
      is_curtailment: isCurtailment,
    },
  };
}

// ---------------------------------------------------------------------------
// Parity tests
// ---------------------------------------------------------------------------

describe('Phase 32 — Responsiveness sync/streaming parity', () => {
  /**
   * Scenario: 3 VCNs with distinct device-response latencies and 3 curtailment commands.
   *
   * VCN-001: SCP at t=10, confirmed at t=11 → device delta = 1.0s
   * VCN-002: SCP at t=20, confirmed at t=22 → device delta = 2.0s
   * VCN-003: SCP at t=30, confirmed at t=33 → device delta = 3.0s (worst)
   *
   * Curtailment commands (response_time_s not set — derived from timestamps):
   * cmd-C1: VCN-001, sent t=5, confirmed t=5+0.5=5.5 → latency 0.5s
   * cmd-C2: VCN-002, sent t=15, confirmed t=15+1.2=16.2 → latency 1.2s
   * cmd-C3: VCN-003, sent t=25, confirmed t=25+2.7=27.7 → latency 2.7s (worst)
   */
  it('sync and streaming produce identical worst_device_response_vcn_id and worst_device_response_latency_s', () => {
    // SCP received events (must arrive BEFORE the matching power_confirmed)
    const scpVcn1 = makeScpReceived('VCN-001', 10);
    const scpVcn2 = makeScpReceived('VCN-002', 20);
    const scpVcn3 = makeScpReceived('VCN-003', 30);

    // Power confirmed — device deltas: 1.0, 2.0, 3.0
    const confirmed1 = makePowerConfirmed('VCN-001', 'cmd-D1', 11);  // 11 - 10 = 1.0
    const confirmed2 = makePowerConfirmed('VCN-002', 'cmd-D2', 22);  // 22 - 20 = 2.0
    const confirmed3 = makePowerConfirmed('VCN-003', 'cmd-D3', 33);  // 33 - 30 = 3.0

    // Curtailment commands + their confirmations
    const curtCmd1 = makeCommandSent('VCN-001', 'cmd-C1', 5, true);
    const curtCmd2 = makeCommandSent('VCN-002', 'cmd-C2', 15, true);
    const curtCmd3 = makeCommandSent('VCN-003', 'cmd-C3', 25, true);

    // Create curtailment power_confirmed events using ts-based latency (no response_time_s)
    const curtConf1: TelemetryEvent = {
      event_type: 'dispatch.power_confirmed',
      vcn_id: 'VCN-001',
      ts: { logical_s: 5.5 },
      payload: { command_id: 'cmd-C1', actual_kw: 3.0, target_kw: 4.0 },
    };
    const curtConf2: TelemetryEvent = {
      event_type: 'dispatch.power_confirmed',
      vcn_id: 'VCN-002',
      ts: { logical_s: 16.2 },
      payload: { command_id: 'cmd-C2', actual_kw: 3.0, target_kw: 4.0 },
    };
    const curtConf3: TelemetryEvent = {
      event_type: 'dispatch.power_confirmed',
      vcn_id: 'VCN-003',
      ts: { logical_s: 27.7 },
      payload: { command_id: 'cmd-C3', actual_kw: 3.0, target_kw: 4.0 },
    };

    const events: TelemetryEvent[] = [
      scpVcn1, scpVcn2, scpVcn3,
      curtCmd1, curtCmd2, curtCmd3,
      confirmed1, confirmed2, confirmed3,
      curtConf1, curtConf2, curtConf3,
    ];

    // Sync path
    const syncResult = computeResponsiveness(events);

    // Streaming path — feed event-by-event then finalize
    const acc = createResponsivenessAccumulator();
    for (const e of events) {
      acc.streamingAccumulate(e);
    }
    const streamResult = acc.finalize();

    // Device response max
    expect(syncResult.device_response_time_max_s).toBe(3.0);
    expect(streamResult.device_response_time_max_s).toBe(3.0);
    expect(syncResult.device_response_time_max_s).toBe(streamResult.device_response_time_max_s);

    // Worst device response VCN
    expect(syncResult.worst_device_response_vcn_id).toBe('VCN-003');
    expect(streamResult.worst_device_response_vcn_id).toBe('VCN-003');
    expect(syncResult.worst_device_response_vcn_id).toBe(streamResult.worst_device_response_vcn_id);

    // Worst device response latency
    expect(syncResult.worst_device_response_latency_s).toBe(3.0);
    expect(streamResult.worst_device_response_latency_s).toBe(3.0);
    expect(syncResult.worst_device_response_latency_s).toBe(streamResult.worst_device_response_latency_s);

    // Worst curtailment VCN (latencies: 0.5, 1.2, 2.7 → VCN-003 worst)
    expect(syncResult.worst_curtailment_vcn_id).toBe('VCN-003');
    expect(streamResult.worst_curtailment_vcn_id).toBe('VCN-003');
    expect(syncResult.worst_curtailment_vcn_id).toBe(streamResult.worst_curtailment_vcn_id);

    // Worst curtailment latency
    expect(syncResult.worst_curtailment_latency_s).toBeCloseTo(2.7, 5);
    expect(streamResult.worst_curtailment_latency_s).toBeCloseTo(2.7, 5);
    expect(syncResult.worst_curtailment_latency_s).toBe(streamResult.worst_curtailment_latency_s);
  });

  it('parity holds with single VCN single event', () => {
    const scp = makeScpReceived('VCN-X', 100);
    const confirmed = makePowerConfirmed('VCN-X', 'cmd-1', 105); // delta = 5s
    const curtCmd = makeCommandSent('VCN-X', 'cmd-2', 50, true);
    const curtConf: TelemetryEvent = {
      event_type: 'dispatch.power_confirmed',
      vcn_id: 'VCN-X',
      ts: { logical_s: 53 }, // latency = 3s
      payload: { command_id: 'cmd-2', actual_kw: 1.0, target_kw: 2.0 },
    };

    const events: TelemetryEvent[] = [scp, curtCmd, confirmed, curtConf];

    const syncResult = computeResponsiveness(events);
    const acc = createResponsivenessAccumulator();
    for (const e of events) acc.streamingAccumulate(e);
    const streamResult = acc.finalize();

    // Both paths should agree
    expect(syncResult.worst_device_response_vcn_id).toBe(streamResult.worst_device_response_vcn_id);
    expect(syncResult.worst_device_response_latency_s).toBe(streamResult.worst_device_response_latency_s);
    expect(syncResult.worst_curtailment_vcn_id).toBe(streamResult.worst_curtailment_vcn_id);
    expect(syncResult.worst_curtailment_latency_s).toBe(streamResult.worst_curtailment_latency_s);
    expect(syncResult.device_response_time_max_s).toBe(streamResult.device_response_time_max_s);
  });

  it('no worst fields when no device-response or curtailment events', () => {
    const events: TelemetryEvent[] = [];
    const syncResult = computeResponsiveness(events);
    const acc = createResponsivenessAccumulator();
    for (const e of events) acc.streamingAccumulate(e);
    const streamResult = acc.finalize();

    expect(syncResult.worst_device_response_vcn_id).toBeUndefined();
    expect(streamResult.worst_device_response_vcn_id).toBeUndefined();
    expect(syncResult.worst_curtailment_vcn_id).toBeUndefined();
    expect(streamResult.worst_curtailment_vcn_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F150 — data exchange latency: an inbound CALL must not pair with the VCN's
// own CALLRESULT carrying the same unique_id.
// ---------------------------------------------------------------------------

function makeMsgSent(vcnId: string, uniqueId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { unique_id: uniqueId, message_type: 'CALL', action: 'Heartbeat' },
  };
}

function makeMsgReceived(vcnId: string, uniqueId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { unique_id: uniqueId, message_type: 'CALLRESULT', action: 'Heartbeat' },
  };
}

describe('F150 — data exchange latency sync/streaming parity', () => {
  /**
   * Two exchanges in opposite directions, both using unique_id "m-2":
   *   outbound: VCN sends CALL m-1 at t=1, CSMS answers at t=1.4   → RTT 0.4 s
   *   inbound:  CSMS sends CALL m-2 at t=5 (a `msg_received`), the VCN answers
   *             with a CALLRESULT m-2 at t=5 (a `msg_sent`)        → NOT a round trip
   *
   * The sync path used to pre-load every `msg_sent` before scanning receives, so
   * the inbound CALL matched the VCN's later CALLRESULT and contributed a 0 s
   * sample. That is the whole bug: p50 collapses toward 0 on any run with inbound
   * traffic, which is every real run. Both paths must now see one sample of 0.4.
   */
  it('an inbound CALL answered by the VCN is not counted as a round trip', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('VCN-001', 'm-1', 1),
      makeMsgReceived('VCN-001', 'm-1', 1.4),
      // Inbound CALL from the CSMS, then the VCN's own CALLRESULT with the same id.
      makeMsgReceived('VCN-001', 'm-2', 5),
      makeMsgSent('VCN-001', 'm-2', 5),
    ];

    const syncResult = computeResponsiveness(events);
    const acc = createResponsivenessAccumulator();
    for (const e of events) acc.streamingAccumulate(e);
    const streamResult = acc.finalize();

    expect(syncResult.data_exchange_latency_p50_s).toBe(streamResult.data_exchange_latency_p50_s);
    expect(syncResult.data_exchange_latency_p95_s).toBe(streamResult.data_exchange_latency_p95_s);
    // Absolute value: the single genuine exchange, not a 0 s median.
    expect(syncResult.data_exchange_latency_p50_s).toBeCloseTo(0.4, 6);
  });

  it('ordinary request/response pairs still match on both paths', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('VCN-001', 'a', 1),
      makeMsgReceived('VCN-001', 'a', 1.5),
      makeMsgSent('VCN-002', 'b', 2),
      makeMsgReceived('VCN-002', 'b', 4),
    ];

    const syncResult = computeResponsiveness(events);
    const acc = createResponsivenessAccumulator();
    for (const e of events) acc.streamingAccumulate(e);
    const streamResult = acc.finalize();

    expect(syncResult.data_exchange_latency_p50_s).toBe(streamResult.data_exchange_latency_p50_s);
    expect(syncResult.data_exchange_latency_p95_s).toBe(streamResult.data_exchange_latency_p95_s);
    expect(syncResult.data_exchange_latency_p95_s).toBeCloseTo(2, 6);
  });
});
