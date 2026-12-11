// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { computeInteroperability, createInteroperabilityAccumulator, SCP_DISPATCH_SPREAD_THRESHOLD_S } from './interoperability.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAdapterSent(
  vcnId: string,
  messageId: string,
  action: string,
  logicalS = 0,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      unique_id: messageId,
      action,
      message_type: 'CALL',
    },
  };
}

function makeAdapterReceived(
  vcnId: string,
  inResponseTo: string,
  action: string,
  status?: string,
  logicalS = 1,
  transactionId?: number,
): TelemetryEvent {
  const responsePayload: Record<string, unknown> = {
    unique_id: inResponseTo,
    action,
  };
  if (status !== undefined) responsePayload.status = status;
  if (transactionId !== undefined) responsePayload.transactionId = transactionId;
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: responsePayload,
  };
}

function makeAuthorize(vcnId: string, messageId: string, logicalS = 0): TelemetryEvent {
  return makeAdapterSent(vcnId, messageId, 'Authorize', logicalS);
}

function makeAuthorizeResponse(
  vcnId: string,
  inResponseTo: string,
  status: 'Accepted' | 'Blocked' | 'Invalid',
  logicalS = 1,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      unique_id: inResponseTo,
      action: 'Authorize',
      status,
      idTagInfo: { status },
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('computeInteroperability', () => {
  describe('empty events', () => {
    it('returns n/a when events array is empty', () => {
      const result = computeInteroperability([]);
      expect(result.status).toBe('n/a');
    });

    it('returns n/a when events have no adapter messages', () => {
      const events: TelemetryEvent[] = [
        {
          event_type: 'session.start',
          vcn_id: 'vcn_1',
          ts: { logical_s: 0 },
          payload: {},
        },
      ];
      const result = computeInteroperability(events);
      expect(result.status).toBe('n/a');
    });
  });

  describe('data exchange success rate (5.1)', () => {
    it('computes 100% when all sent messages have matching responses', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        makeAdapterSent('vcn_1', 'msg-2', 'StartTransaction'),
        makeAdapterReceived('vcn_1', 'msg-2', 'StartTransaction', undefined, 1, 42),
      ];
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBe(100);
    });

    it('computes 90% when 18 of 20 sent have responses', () => {
      const events: TelemetryEvent[] = [];
      for (let i = 1; i <= 20; i++) {
        events.push(makeAdapterSent('vcn_1', `msg-${i}`, 'BootNotification'));
      }
      // Only 18 receive responses
      for (let i = 1; i <= 18; i++) {
        events.push(makeAdapterReceived('vcn_1', `msg-${i}`, 'BootNotification', 'Accepted'));
      }
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBeCloseTo(90, 1);
    });

    it('returns PASS status when data exchange >= 99%', () => {
      // 100 sent, 99 received = 99%
      const events: TelemetryEvent[] = [];
      for (let i = 1; i <= 100; i++) {
        events.push(makeAdapterSent('vcn_1', `msg-${i}`, 'BootNotification'));
      }
      for (let i = 1; i <= 99; i++) {
        events.push(makeAdapterReceived('vcn_1', `msg-${i}`, 'BootNotification', 'Accepted'));
      }
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBeCloseTo(99, 1);
      expect(result.status).not.toBe('FAIL');
    });

    it('returns WARN status when data exchange >= 95% but < 99%', () => {
      // 100 sent, 96 received = 96%
      const events: TelemetryEvent[] = [];
      for (let i = 1; i <= 100; i++) {
        events.push(makeAdapterSent('vcn_1', `msg-${i}`, 'BootNotification'));
      }
      for (let i = 1; i <= 96; i++) {
        events.push(makeAdapterReceived('vcn_1', `msg-${i}`, 'BootNotification', 'Accepted'));
      }
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBeCloseTo(96, 1);
      expect(result.status).toBe('WARN');
    });

    it('returns FAIL status when data exchange < 95%', () => {
      // 100 sent, 90 received = 90%
      const events: TelemetryEvent[] = [];
      for (let i = 1; i <= 100; i++) {
        events.push(makeAdapterSent('vcn_1', `msg-${i}`, 'BootNotification'));
      }
      for (let i = 1; i <= 90; i++) {
        events.push(makeAdapterReceived('vcn_1', `msg-${i}`, 'BootNotification', 'Accepted'));
      }
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBeCloseTo(90, 1);
      expect(result.status).toBe('FAIL');
    });
  });

  describe('schema compliance rate (5.2)', () => {
    it('computes 100% when all responses have correct structure', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        {
          event_type: 'adapter.msg_received',
          vcn_id: 'vcn_1',
          ts: { logical_s: 1 },
          payload: {
            in_response_to: 'msg-1',
            action: 'BootNotification',
            status: 'Accepted',
          },
        },
        makeAdapterSent('vcn_1', 'msg-2', 'StartTransaction'),
        {
          event_type: 'adapter.msg_received',
          vcn_id: 'vcn_1',
          ts: { logical_s: 2 },
          payload: {
            in_response_to: 'msg-2',
            action: 'StartTransaction',
            transactionId: 42,
          },
        },
      ];
      const result = computeInteroperability(events);
      expect(result.schema_compliance_rate).toBe(100);
    });

    it('flags missing required fields as schema non-compliance', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        // BootNotification response missing 'status' field
        {
          event_type: 'adapter.msg_received',
          vcn_id: 'vcn_1',
          ts: { logical_s: 1 },
          payload: {
            in_response_to: 'msg-1',
            action: 'BootNotification',
            // no status field
          },
        },
        makeAdapterSent('vcn_1', 'msg-2', 'StartTransaction'),
        // StartTransaction response missing transactionId
        {
          event_type: 'adapter.msg_received',
          vcn_id: 'vcn_1',
          ts: { logical_s: 2 },
          payload: {
            in_response_to: 'msg-2',
            action: 'StartTransaction',
            // no transactionId
          },
        },
      ];
      const result = computeInteroperability(events);
      expect(result.schema_compliance_rate).toBeLessThan(100);
    });
  });

  describe('auth success rate (5.3)', () => {
    it('returns undefined when no Authorize messages exist', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
      ];
      const result = computeInteroperability(events);
      expect(result.auth_success_rate).toBeUndefined();
    });

    it('computes 100% when all Authorize messages get Accepted', () => {
      const events: TelemetryEvent[] = [
        makeAuthorize('vcn_1', 'auth-1'),
        makeAuthorizeResponse('vcn_1', 'auth-1', 'Accepted'),
        makeAuthorize('vcn_2', 'auth-2'),
        makeAuthorizeResponse('vcn_2', 'auth-2', 'Accepted'),
      ];
      const result = computeInteroperability(events);
      expect(result.auth_success_rate).toBe(100);
    });

    it('computes 50% when half Authorize messages are Accepted', () => {
      const events: TelemetryEvent[] = [
        makeAuthorize('vcn_1', 'auth-1'),
        makeAuthorizeResponse('vcn_1', 'auth-1', 'Accepted'),
        makeAuthorize('vcn_2', 'auth-2'),
        makeAuthorizeResponse('vcn_2', 'auth-2', 'Blocked'),
      ];
      const result = computeInteroperability(events);
      expect(result.auth_success_rate).toBe(50);
    });
  });

  describe('protocol conformance (5.4)', () => {
    it('returns 100% conformance with a complete OCPP sequence', () => {
      // Build a complete happy path for 1 VCN
      const vcn = 'vcn_1';
      const events: TelemetryEvent[] = [
        makeAdapterSent(vcn, 'boot-1', 'BootNotification', 0),
        makeAdapterReceived(vcn, 'boot-1', 'BootNotification', 'Accepted', 1),
        makeAdapterSent(vcn, 'auth-1', 'Authorize', 2),
        makeAdapterReceived(vcn, 'auth-1', 'Authorize', 'Accepted', 3),
        makeAdapterSent(vcn, 'start-1', 'StartTransaction', 4),
        makeAdapterReceived(vcn, 'start-1', 'StartTransaction', undefined, 5, 42),
        makeAdapterSent(vcn, 'meter-1', 'MeterValues', 6),
        makeAdapterReceived(vcn, 'meter-1', 'MeterValues', undefined, 7),
        makeAdapterSent(vcn, 'stop-1', 'StopTransaction', 8),
        makeAdapterReceived(vcn, 'stop-1', 'StopTransaction', undefined, 9),
      ];
      const result = computeInteroperability(events);
      expect(result.protocol_conformance_pct).toBe(100);
    });

    it('returns < 100% conformance when required steps are missing', () => {
      // VCN with no BootNotification
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'start-1', 'StartTransaction'),
        makeAdapterReceived('vcn_1', 'start-1', 'StartTransaction', undefined, 1, 42),
      ];
      const result = computeInteroperability(events);
      // Missing BootNotification => non-conformant
      expect(result.protocol_conformance_pct).toBeDefined();
      expect(result.protocol_conformance_pct).toBeLessThan(100);
    });

    it('returns PASS when all VCNs have conformant protocol sequences', () => {
      const vcn = 'vcn_1';
      const events: TelemetryEvent[] = [
        makeAdapterSent(vcn, 'boot-1', 'BootNotification', 0),
        makeAdapterReceived(vcn, 'boot-1', 'BootNotification', 'Accepted', 1),
        makeAdapterSent(vcn, 'auth-1', 'Authorize', 2),
        makeAdapterReceived(vcn, 'auth-1', 'Authorize', 'Accepted', 3),
        makeAdapterSent(vcn, 'start-1', 'StartTransaction', 4),
        makeAdapterReceived(vcn, 'start-1', 'StartTransaction', undefined, 5, 42),
        makeAdapterSent(vcn, 'meter-1', 'MeterValues', 6),
        makeAdapterReceived(vcn, 'meter-1', 'MeterValues', undefined, 7),
        makeAdapterSent(vcn, 'stop-1', 'StopTransaction', 8),
        makeAdapterReceived(vcn, 'stop-1', 'StopTransaction', undefined, 9),
      ];
      const result = computeInteroperability(events);
      expect(result.status).toBe('PASS');
    });
  });

  describe('multi-VCN scenarios', () => {
    it('handles multiple VCNs independently', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        makeAdapterSent('vcn_2', 'msg-2', 'BootNotification'),
        makeAdapterReceived('vcn_2', 'msg-2', 'BootNotification', 'Accepted'),
      ];
      const result = computeInteroperability(events);
      expect(result.data_exchange_success_rate).toBe(100);
    });
  });

  // ---------------------------------------------------------------------------
  // Bidirectional ack metrics (5.1a VCN→LMS, 5.1b LMS→VCN)
  // ---------------------------------------------------------------------------

  describe('bidirectional ack metrics', () => {
    function makeLmsSent(vcnId: string, messageId: string, action: string, logicalS = 0): TelemetryEvent {
      return {
        event_type: 'adapter.msg_received',
        vcn_id: vcnId,
        ts: { logical_s: logicalS },
        payload: { unique_id: messageId, action, message_type: 'CALL' },
      };
    }

    function makeVcnCallResult(vcnId: string, messageId: string, action: string, logicalS = 1): TelemetryEvent {
      return {
        event_type: 'adapter.msg_sent',
        vcn_id: vcnId,
        ts: { logical_s: logicalS },
        payload: { unique_id: messageId, action, message_type: 'CALLRESULT' },
      };
    }

    it('computes vcn_to_lms_ack_rate and back-compat data_exchange_success_rate identically', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        makeAdapterSent('vcn_1', 'msg-2', 'StartTransaction'),
        // msg-2 has no response — missed
      ];
      const result = computeInteroperability(events);
      expect(result.vcn_to_lms_ack_rate).toBe(50);
      expect(result.data_exchange_success_rate).toBe(50);
      expect(result.vcn_to_lms_sent).toBe(2);
      expect(result.vcn_to_lms_acked).toBe(1);
    });

    it('populates vcn_to_lms_missed with unacknowledged VCN messages', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'MeterValues', 10),
        makeAdapterSent('vcn_1', 'msg-2', 'MeterValues', 20),
        makeAdapterReceived('vcn_1', 'msg-1', 'MeterValues', undefined, 11),
        // msg-2 not acknowledged
      ];
      const result = computeInteroperability(events);
      expect(result.vcn_to_lms_missed).toHaveLength(1);
      expect(result.vcn_to_lms_missed![0].action).toBe('MeterValues');
      expect(result.vcn_to_lms_missed![0].vcn_id).toBe('vcn_1');
      expect(result.vcn_to_lms_missed![0].logical_s).toBe(20);
    });

    it('computes lms_to_vcn_ack_rate when LMS sends commands', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        // LMS sends SCP, VCN acks it
        makeLmsSent('vcn_1', 'scp-1', 'SetChargingProfile', 5),
        makeVcnCallResult('vcn_1', 'scp-1', 'SetChargingProfile', 6),
      ];
      const result = computeInteroperability(events);
      expect(result.lms_to_vcn_ack_rate).toBe(100);
      expect(result.lms_to_vcn_sent).toBe(1);
      expect(result.lms_to_vcn_acked).toBe(1);
      expect(result.lms_to_vcn_missed).toBeUndefined();
    });

    it('records missed LMS commands when VCN does not ack', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        // LMS sends SCP, VCN never acks (connection dropped)
        makeLmsSent('vcn_1', 'scp-1', 'SetChargingProfile', 5),
      ];
      const result = computeInteroperability(events);
      expect(result.lms_to_vcn_ack_rate).toBeCloseTo(0, 1);
      expect(result.lms_to_vcn_missed).toHaveLength(1);
      expect(result.lms_to_vcn_missed![0].action).toBe('SetChargingProfile');
    });

    it('returns undefined lms_to_vcn_ack_rate when LMS sends no commands', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
      ];
      const result = computeInteroperability(events);
      expect(result.lms_to_vcn_ack_rate).toBeUndefined();
      expect(result.lms_to_vcn_sent).toBeUndefined();
    });

    it('lms_to_vcn missed list is sorted by logical_s ascending', () => {
      const events: TelemetryEvent[] = [
        makeAdapterSent('vcn_1', 'msg-1', 'BootNotification'),
        makeAdapterReceived('vcn_1', 'msg-1', 'BootNotification', 'Accepted'),
        makeLmsSent('vcn_1', 'scp-3', 'SetChargingProfile', 30),
        makeLmsSent('vcn_1', 'scp-1', 'SetChargingProfile', 10),
        makeLmsSent('vcn_1', 'scp-2', 'SetChargingProfile', 20),
        // none acknowledged
      ];
      const result = computeInteroperability(events);
      const times = result.lms_to_vcn_missed!.map((m) => m.logical_s);
      expect(times).toEqual([10, 20, 30]);
    });
  });

  // ---------------------------------------------------------------------------
  // Phase 33 — SCP dispatch spread (LMS transport diagnostic)
  // ---------------------------------------------------------------------------

  describe('SCP dispatch spread (Phase 33)', () => {
    /** Build an LMS-initiated SetChargingProfile CALL received by a VCN. */
    function makeLmsScpCall(vcnId: string, messageId: string, logicalS: number): TelemetryEvent {
      return {
        event_type: 'adapter.msg_received',
        vcn_id: vcnId,
        ts: { logical_s: logicalS },
        payload: { unique_id: messageId, action: 'SetChargingProfile', message_type: 'CALL' },
      };
    }

    /** Minimal boot event so computeInteroperability returns non-n/a. */
    function makeBootPair(vcnId: string, msgId: string): TelemetryEvent[] {
      return [
        makeAdapterSent(vcnId, msgId, 'BootNotification', 0),
        makeAdapterReceived(vcnId, msgId, 'BootNotification', 'Accepted', 1),
      ];
    }

    const scenario100to30 = {
      site_limit_schedule: [
        { offset_s: 0, kw: 100 },
        { offset_s: 300, kw: 30 }, // 70% drop — curtailment transition at T=300s
      ],
    };

    it('SCP_DISPATCH_SPREAD_THRESHOLD_S is exported and equals 5', () => {
      expect(SCP_DISPATCH_SPREAD_THRESHOLD_S).toBe(5);
    });

    it('returns undefined spread fields when no site_limit_schedule in scenario', () => {
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
        makeLmsScpCall('vcn_0', 'scp-0', 300),
        makeLmsScpCall('vcn_1', 'scp-1', 321),
      ];
      const result = computeInteroperability(events);
      expect(result.scp_dispatch_spread_s).toBeUndefined();
      expect(result.scp_dispatch_transition_count).toBeUndefined();
      expect(result.scp_dispatch_degraded).toBeUndefined();
    });

    it('returns undefined spread when schedule has no curtailment transitions (only raises)', () => {
      const scenario = {
        site_limit_schedule: [
          { offset_s: 0, kw: 30 },
          { offset_s: 300, kw: 100 }, // raise, not a curtailment
        ],
      };
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
        makeLmsScpCall('vcn_0', 'scp-0', 305),
      ];
      const result = computeInteroperability(events, scenario);
      expect(result.scp_dispatch_spread_s).toBeUndefined();
      expect(result.scp_dispatch_degraded).toBeUndefined();
    });

    it('computes spread correctly for a crisp dispatch (spread < threshold)', () => {
      // 20 VCNs all receive SCP within 0.1s of T=300 — crisp dispatch
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
      ];
      for (let i = 0; i < 20; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `scp-${i}`, 300 + i * 0.005)); // 0.095s spread
      }

      const result = computeInteroperability(events, scenario100to30);
      expect(result.scp_dispatch_spread_s).toBeDefined();
      expect(result.scp_dispatch_spread_s!).toBeLessThan(SCP_DISPATCH_SPREAD_THRESHOLD_S);
      expect(result.scp_dispatch_degraded).toBe(false);
      expect(result.scp_dispatch_transition_count).toBe(1);
    });

    it('flags transport as degraded when spread exceeds threshold', () => {
      // 20 VCNs spread across 21s (blurry run scenario)
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
      ];
      for (let i = 0; i < 20; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `scp-${i}`, 300 + i * 1.1)); // ~21s spread
      }

      const result = computeInteroperability(events, scenario100to30);
      expect(result.scp_dispatch_spread_s).toBeDefined();
      expect(result.scp_dispatch_spread_s!).toBeGreaterThan(SCP_DISPATCH_SPREAD_THRESHOLD_S);
      expect(result.scp_dispatch_degraded).toBe(true);
    });

    it('reports max spread across multiple transitions', () => {
      const scenario = {
        site_limit_schedule: [
          { offset_s: 0, kw: 100 },
          { offset_s: 300, kw: 30 },  // curtailment at T=300
          { offset_s: 600, kw: 100 }, // raise (skipped)
          { offset_s: 900, kw: 20 },  // curtailment at T=900
        ],
      };

      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
      ];
      // Transition 1 at T=300: 3s spread
      for (let i = 0; i < 5; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `scp1-${i}`, 300 + i * 0.75));
      }
      // Transition 2 at T=900: 12s spread (should win)
      for (let i = 0; i < 5; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `scp2-${i}`, 900 + i * 3));
      }

      const result = computeInteroperability(events, scenario);
      expect(result.scp_dispatch_transition_count).toBe(2);
      expect(result.scp_dispatch_spread_s).toBeDefined();
      expect(result.scp_dispatch_spread_s!).toBeGreaterThan(SCP_DISPATCH_SPREAD_THRESHOLD_S);
      expect(result.scp_dispatch_degraded).toBe(true);
    });

    it('does not double-count SCPs when transitions are closer than 2× attribution window', () => {
      // Two transitions at T=100 and T=150 (50s apart, well within 2×60=120s window).
      // SCPs for transition 1 land at T=95-102, SCPs for transition 2 land at T=148-155.
      // Without midpoint clipping, both sets would fall inside both windows,
      // inflating the spread for each transition.
      const scenario = {
        site_limit_schedule: [
          { offset_s: 0, kw: 100 },
          { offset_s: 100, kw: 50 }, // curtailment — 50% drop
          { offset_s: 150, kw: 20 }, // curtailment — 60% drop
        ],
      };
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
      ];
      // Transition 1 at T=100: 5 VCNs in 7s window (T=95..102)
      for (let i = 0; i < 5; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `t1-scp-${i}`, 95 + i * 1.75));
      }
      // Transition 2 at T=150: 5 VCNs in 6s window (T=148..154)
      for (let i = 0; i < 5; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `t2-scp-${i}`, 148 + i * 1.5));
      }

      const result = computeInteroperability(events, scenario);
      expect(result.scp_dispatch_transition_count).toBe(2);
      // Transition 1 spread: ~7s (95 to 102), transition 2 spread: ~6s (148 to 154).
      // Without clipping, each window would absorb both VCN sets → inflated ~57s spread.
      // With clipping at midpoint T=125, each window only sees its own set.
      expect(result.scp_dispatch_spread_s!).toBeLessThan(20);
    });

    it('streaming accumulator matches batch for SCP dispatch spread', () => {
      const events: TelemetryEvent[] = [
        ...makeBootPair('vcn_0', 'boot-0'),
      ];
      for (let i = 0; i < 10; i++) {
        events.push(makeLmsScpCall(`vcn_${i}`, `scp-${i}`, 300 + i * 2));
      }

      const batchResult = computeInteroperability(events, scenario100to30);

      const acc = createInteroperabilityAccumulator(scenario100to30);
      for (const e of events) acc.streamingAccumulate(e);
      const streamResult = acc.finalize(0);

      expect(streamResult.scp_dispatch_spread_s).toBeCloseTo(batchResult.scp_dispatch_spread_s!, 3);
      expect(streamResult.scp_dispatch_transition_count).toBe(batchResult.scp_dispatch_transition_count);
      expect(streamResult.scp_dispatch_degraded).toBe(batchResult.scp_dispatch_degraded);
    });
  });
});
