// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for computeResponsiveness (Category 2 — Responsiveness)
 */

import { describe, it, expect } from 'vitest';
import { computeResponsiveness, createResponsivenessAccumulator } from './responsiveness.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCommandSent(
  vcnId: string,
  commandId: string,
  targetKw: number,
  logicalS: number,
  isCurtailment: boolean,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: commandId, command_type: 'setpoint', target_kw: targetKw, is_curtailment: isCurtailment },
  };
}

function makePowerConfirmed(
  vcnId: string,
  commandId: string,
  responseTimeS: number,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'dispatch.power_confirmed',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      command_id: commandId,
      actual_kw: 3.0,
      target_kw: 4.0,
      response_time_s: responseTimeS,
    },
  };
}

function makeRaiseReacted(
  vcnId: string,
  commandId: string,
  responseTimeS: number,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'dispatch.raise_reacted',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      command_id: commandId,
      actual_kw: 7.0,
      target_kw: 10.0,
      response_time_s: responseTimeS,
    },
  };
}

function makeMsgSent(
  vcnId: string,
  action: string,
  messageId: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, message_id: messageId },
  };
}

function makeMsgReceived(
  vcnId: string,
  action: string,
  inResponseTo: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, in_response_to: inResponseTo },
  };
}

function makePowerOutput(
  vcnId: string,
  powerKw: number,
  targetKw: number,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw, target_kw: targetKw, setpoint_kw: targetKw },
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('computeResponsiveness', () => {
  it('returns { status: "n/a" } for empty events array', () => {
    const result = computeResponsiveness([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } when no relevant events present', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = computeResponsiveness(events);
    expect(result.status).toBe('n/a');
  });

  // ---------- 2.1 Curtailment response time ----------

  describe('curtailment response time (2.1)', () => {
    it('returns n/a when no curtailment command_sent events', () => {
      // Only a raise — no curtailment
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0, 10.0, false),
        makeRaiseReacted('vcn_0', 'cmd-001', 3.0, 13.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.curtailment_response_time_p50_s).toBeUndefined();
      expect(result.curtailment_response_time_p95_s).toBeUndefined();
    });

    it('returns n/a when curtailment command has no matching power_confirmed', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
      ];
      const result = computeResponsiveness(events);
      expect(result.curtailment_response_time_p50_s).toBeUndefined();
      expect(result.curtailment_event_count).toBe(1);
    });

    it('computes correct p50/p95/max for 3 matched curtailment pairs', () => {
      // response_time_s = [1.0, 2.0, 4.0] — all curtailment
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 1.0, 11.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 2.0, 22.0),
        makeCommandSent('vcn_0', 'cmd-003', 4.0, 30.0, true),
        makePowerConfirmed('vcn_0', 'cmd-003', 4.0, 34.0),
      ];
      const result = computeResponsiveness(events);
      // sorted: [1, 2, 4], n=3
      // p50: ceil(3*50/100)-1 = 1 → 2.0
      expect(result.curtailment_response_time_p50_s).toBeCloseTo(2.0, 1);
      // p95: ceil(3*95/100)-1 = 2 → 4.0
      expect(result.curtailment_response_time_p95_s).toBeCloseTo(4.0, 1);
      expect(result.curtailment_response_time_max_s).toBeCloseTo(4.0, 1);
    });

    it('p95 <= 5s → PASS status', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 4.0, 24.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.curtailment_response_time_p95_s).toBeLessThanOrEqual(5);
      expect(result.status).toBe('PASS');
    });

    it('p95 > 5s → FAIL status', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 8.0, 28.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.curtailment_response_time_p95_s).toBeGreaterThan(5);
      expect(result.status).toBe('FAIL');
    });

    it('uses ts delta when response_time_s not in payload', () => {
      const events: TelemetryEvent[] = [
        {
          event_type: 'dispatch.command_sent',
          vcn_id: 'vcn_0',
          ts: { logical_s: 10.0 },
          payload: { command_id: 'cmd-001', target_kw: 4.0, is_curtailment: true },
        },
        {
          event_type: 'dispatch.power_confirmed',
          vcn_id: 'vcn_0',
          ts: { logical_s: 13.0 },
          payload: { command_id: 'cmd-001', actual_kw: 3.9, target_kw: 4.0 },
          // no response_time_s
        },
      ];
      const result = computeResponsiveness(events);
      // delta = 13.0 - 10.0 = 3.0s
      expect(result.curtailment_response_time_p50_s).toBeCloseTo(3.0, 1);
    });
  });

  // ---------- 2.2 Raise reaction time (informational) ----------

  describe('raise response time (2.2)', () => {
    it('returns n/a when no raise command_sent events', () => {
      // Only curtailment
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.raise_response_time_p50_s).toBeUndefined();
      expect(result.raise_event_count).toBeUndefined();
    });

    it('computes raise response time from dispatch.raise_reacted events', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0, 10.0, false),
        makeRaiseReacted('vcn_0', 'cmd-001', 3.0, 13.0),
        makeCommandSent('vcn_0', 'cmd-002', 10.0, 20.0, false),
        makeRaiseReacted('vcn_0', 'cmd-002', 5.0, 25.0),
      ];
      const result = computeResponsiveness(events);
      // sorted [3, 5], p50 = arr[0] = 3, p95 = arr[1] = 5
      expect(result.raise_response_time_p50_s).toBeCloseTo(3.0, 1);
      expect(result.raise_response_time_p95_s).toBeCloseTo(5.0, 1);
      expect(result.raise_event_count).toBe(2);
    });

    it('raise response time does not contribute to scored status', () => {
      // Raise with very slow reaction time — status should still be n/a (no curtailment)
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0, 10.0, false),
        makeRaiseReacted('vcn_0', 'cmd-001', 120.0, 130.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.raise_response_time_p95_s).toBeCloseTo(120.0, 0);
      // No curtailment events → status n/a (raise is informational only)
      expect(result.status).toBe('n/a');
    });
  });

  // ---------- 2.3 Device-side response time ----------

  describe('device-side response time (2.3)', () => {
    it('computes device response time from SetChargingProfile to power_confirmed', () => {
      // SetChargingProfile received at t=12.0, power_confirmed at t=13.5 → delta=1.5s
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makeMsgReceived('vcn_0', 'SetChargingProfile', 'scp-001', 12.0),
        makePowerConfirmed('vcn_0', 'cmd-001', 3.5, 13.5),
      ];
      const result = computeResponsiveness(events);
      expect(result.device_response_time_p50_s).toBeCloseTo(1.5, 1);
      expect(result.device_response_time_p95_s).toBeCloseTo(1.5, 1);
    });
  });

  // ---------- 2.4 Ramp time ----------

  describe('ramp time (2.4)', () => {
    it('returns n/a when no dispatch.command_sent events', () => {
      const events: TelemetryEvent[] = [
        makePowerOutput('vcn_0', 5.5, 6.0, 11.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.ramp_time_p50_s).toBeUndefined();
      expect(result.ramp_time_p95_s).toBeUndefined();
    });

    it('computes ramp time from power_output events', () => {
      // Command at t=10, target=6kW; 90% = 5.4kW
      // t=11: 2.0 kW, t=12: 4.0 kW, t=13: 5.5 kW (crosses 90%) → ramp_time=3s
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 6.0, 10.0, false),
        makePowerOutput('vcn_0', 2.0, 6.0, 11.0),
        makePowerOutput('vcn_0', 4.0, 6.0, 12.0),
        makePowerOutput('vcn_0', 5.5, 6.0, 13.0), // 91.6% → crosses 90% threshold
      ];
      const result = computeResponsiveness(events);
      expect(result.ramp_time_p50_s).toBeCloseTo(3.0, 1);
      expect(result.ramp_time_p95_s).toBeCloseTo(3.0, 1);
    });

    it('returns n/a when power never reaches threshold', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 6.0, 10.0, false),
        makePowerOutput('vcn_0', 2.0, 6.0, 11.0),
        makePowerOutput('vcn_0', 3.0, 6.0, 12.0),
        makePowerOutput('vcn_0', 4.0, 6.0, 13.0), // never reaches 5.4 kW
      ];
      const result = computeResponsiveness(events);
      expect(result.ramp_time_p50_s).toBeUndefined();
    });
  });

  // ---------- 2.5 Data exchange latency ----------

  describe('data exchange latency (2.5)', () => {
    it('returns n/a when no adapter.msg_sent events', () => {
      const events: TelemetryEvent[] = [
        makeMsgReceived('vcn_0', 'BootNotification', 'id-1', 1.1),
      ];
      const result = computeResponsiveness(events);
      expect(result.data_exchange_latency_p50_s).toBeUndefined();
    });

    it('returns n/a when msg_sent has no matching msg_received', () => {
      const events: TelemetryEvent[] = [
        makeMsgSent('vcn_0', 'BootNotification', 'id-1', 1.0),
        makeMsgReceived('vcn_0', 'BootNotification', 'id-999', 1.1), // different id
      ];
      const result = computeResponsiveness(events);
      expect(result.data_exchange_latency_p50_s).toBeUndefined();
    });

    it('computes correct latency p50/p95 for 3 matched pairs', () => {
      // RTTs: 0.1, 0.2, 0.3s
      const events: TelemetryEvent[] = [
        makeMsgSent('vcn_0', 'BootNotification', 'id-1', 1.0),
        makeMsgReceived('vcn_0', 'BootNotification', 'id-1', 1.1), // 0.1s
        makeMsgSent('vcn_0', 'Heartbeat', 'id-2', 2.0),
        makeMsgReceived('vcn_0', 'Heartbeat', 'id-2', 2.2), // 0.2s
        makeMsgSent('vcn_0', 'StatusNotification', 'id-3', 3.0),
        makeMsgReceived('vcn_0', 'StatusNotification', 'id-3', 3.3), // 0.3s
      ];
      const result = computeResponsiveness(events);
      expect(result.data_exchange_latency_p50_s).toBeCloseTo(0.2, 2);
      expect(result.data_exchange_latency_p95_s).toBeCloseTo(0.3, 2);
    });

    it('unmatched sends are skipped; only matched pairs counted', () => {
      const events: TelemetryEvent[] = [
        makeMsgSent('vcn_0', 'BootNotification', 'id-matched', 1.0),
        makeMsgReceived('vcn_0', 'BootNotification', 'id-matched', 1.1), // 0.1s
        makeMsgSent('vcn_0', 'Heartbeat', 'id-unmatched', 2.0), // no response
      ];
      const result = computeResponsiveness(events);
      expect(result.data_exchange_latency_p50_s).toBeCloseTo(0.1, 2);
    });
  });

  // ---------- 2.6 Fault report latency ----------

  describe('fault report latency (2.6)', () => {
    it('returns undefined fault_report_latency when no error.classified events', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.fault_report_latency_p50_s).toBeUndefined();
    });
  });

  // ---------- Phase 29-01: count fields (D-02, D-03, D-08 parity) ----------

  describe('count fields on result (Phase 29-01)', () => {
    it('Test E: both paths emit curtailment_commands_confirmed + curtailment_commands_total', () => {
      // 3 curtailment commands, 2 get power_confirmed → confirmed=2, total=3
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 1.0, 11.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 2.0, 22.0),
        makeCommandSent('vcn_0', 'cmd-003', 4.0, 30.0, true),
        // cmd-003 gets no power_confirmed
      ];

      const syncResult = computeResponsiveness(events);
      expect(syncResult.curtailment_commands_confirmed).toBe(2);
      expect(syncResult.curtailment_commands_total).toBe(3);

      const acc = createResponsivenessAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize();
      expect(streamResult.curtailment_commands_confirmed).toBe(2);
      expect(streamResult.curtailment_commands_total).toBe(3);
    });

    it('Test F: both paths emit scp_received_count from SetChargingProfile messages', () => {
      // 3 SetChargingProfile messages received across 2 VCNs
      const scpEvent1: TelemetryEvent = {
        event_type: 'adapter.msg_received',
        vcn_id: 'vcn_0',
        ts: { logical_s: 12.0 },
        payload: { action: 'SetChargingProfile' },
      };
      const scpEvent2: TelemetryEvent = {
        event_type: 'adapter.msg_received',
        vcn_id: 'vcn_0',
        ts: { logical_s: 22.0 },
        payload: { action: 'SetChargingProfile' },
      };
      const scpEvent3: TelemetryEvent = {
        event_type: 'adapter.msg_received',
        vcn_id: 'vcn_1',
        ts: { logical_s: 15.0 },
        payload: { action: 'SetChargingProfile' },
      };
      const events: TelemetryEvent[] = [scpEvent1, scpEvent2, scpEvent3];

      const syncResult = computeResponsiveness(events);
      expect(syncResult.scp_received_count).toBe(3);

      const acc = createResponsivenessAccumulator();
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize();
      expect(streamResult.scp_received_count).toBe(3);
    });

    it('Test G (responsiveness): when relevant events absent, count fields are undefined', () => {
      // Only raise commands (no curtailment, no SCP)
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0, 10.0, false),
        makeRaiseReacted('vcn_0', 'cmd-001', 3.0, 13.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.curtailment_commands_confirmed).toBeUndefined();
      expect(result.curtailment_commands_total).toBeUndefined();
      expect(result.scp_received_count).toBeUndefined();
    });
  });

  // ---------- Overall status ----------

  describe('overall status', () => {
    it('PASS when curtailment p95 <= 5s', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 4.0, 24.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.status).toBe('PASS');
    });

    it('FAIL when curtailment p95 > 5s', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 4.0, 10.0, true),
        makePowerConfirmed('vcn_0', 'cmd-001', 2.0, 12.0),
        makeCommandSent('vcn_0', 'cmd-002', 4.0, 20.0, true),
        makePowerConfirmed('vcn_0', 'cmd-002', 7.0, 27.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.status).toBe('FAIL');
    });

    it('n/a when only raise events (no curtailment)', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_0', 'cmd-001', 10.0, 10.0, false),
        makeRaiseReacted('vcn_0', 'cmd-001', 3.0, 13.0),
      ];
      const result = computeResponsiveness(events);
      expect(result.status).toBe('n/a');
    });
  });
});
