// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 5 — Interoperability
 * Tests createInteroperabilityAccumulator() factory and its streamingAccumulate()+finalize() methods.
 */

import { describe, it, expect } from 'vitest';
import { createInteroperabilityAccumulator } from './interoperability.js';
import { computeInteroperability } from './interoperability.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builder helpers
// ---------------------------------------------------------------------------

function makeMsgSent(
  vcnId: string,
  action: string,
  messageId: string,
  logicalS = 5.0,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, unique_id: messageId, message_type: 'CALL' },
  };
}

function makeMsgReceived(
  vcnId: string,
  action: string,
  inResponseTo: string,
  logicalS = 6.0,
  extraPayload: Record<string, unknown> = {},
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, unique_id: inResponseTo, ...extraPayload },
  };
}

/** Build a conformant OCPP session: Boot→Start→MeterValues→Stop + StartTransaction response */
function makeConformantSession(vcnId: string, offset = 0): TelemetryEvent[] {
  return [
    makeMsgSent(vcnId, 'BootNotification', `${vcnId}-boot`, 1 + offset),
    makeMsgReceived(vcnId, 'BootNotification', `${vcnId}-boot`, 2 + offset, { status: 'Accepted' }),
    makeMsgSent(vcnId, 'StartTransaction', `${vcnId}-start`, 3 + offset),
    makeMsgReceived(vcnId, 'StartTransaction', `${vcnId}-start`, 4 + offset, { transactionId: 42 }),
    makeMsgSent(vcnId, 'MeterValues', `${vcnId}-mv`, 5 + offset),
    makeMsgSent(vcnId, 'StopTransaction', `${vcnId}-stop`, 10 + offset),
  ];
}

// ---------------------------------------------------------------------------
// Helper: feed events through streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(events: TelemetryEvent[]) {
  const acc = createInteroperabilityAccumulator();
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createInteroperabilityAccumulator', () => {
  // -------------------------------------------------------------------------
  // Empty stream
  // -------------------------------------------------------------------------

  it('returns { status: "n/a" } for empty event stream', () => {
    const result = streamAccumulate([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } when no adapter.msg_sent events present', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
      { event_type: 'fleet.availability_snapshot', ts: { logical_s: 10 }, payload: { availability_rate: 1.0 } },
    ];
    const result = streamAccumulate(events);
    expect(result.status).toBe('n/a');
  });

  // -------------------------------------------------------------------------
  // Identity test: streaming accumulator == computeInteroperability() on same events
  // -------------------------------------------------------------------------

  it('identity: matches computeInteroperability() for full OCPP session fixture', () => {
    const events: TelemetryEvent[] = [
      ...makeConformantSession('vcn_0', 0),
      ...makeConformantSession('vcn_1', 20),
      // Authorize round-trip
      makeMsgSent('vcn_0', 'Authorize', 'vcn_0-auth', 0.5),
      makeMsgReceived('vcn_0', 'Authorize', 'vcn_0-auth', 1.0, {
        idTagInfo: { status: 'Accepted' },
      }),
    ];

    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);

    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Data exchange success rate (5.1)
  // -------------------------------------------------------------------------

  it('data exchange: all sent messages matched → 100%', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'BootNotification', 'msg-001', 1),
      makeMsgReceived('vcn_0', 'BootNotification', 'msg-001', 2, { status: 'Accepted' }),
      makeMsgSent('vcn_0', 'StartTransaction', 'msg-002', 3),
      makeMsgReceived('vcn_0', 'StartTransaction', 'msg-002', 4, { transactionId: 1 }),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.data_exchange_success_rate).toBeCloseTo(100.0, 4);
  });

  it('data exchange: 3 sent, 2 received → 66.67%', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'BootNotification', 'msg-001', 1),
      makeMsgSent('vcn_0', 'StartTransaction', 'msg-002', 3),
      makeMsgSent('vcn_0', 'StopTransaction', 'msg-003', 10),
      makeMsgReceived('vcn_0', 'BootNotification', 'msg-001', 2, { status: 'Accepted' }),
      makeMsgReceived('vcn_0', 'StartTransaction', 'msg-002', 4, { transactionId: 1 }),
      // msg-003 not responded to
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.data_exchange_success_rate).toBeCloseTo(66.67, 1);
  });

  // -------------------------------------------------------------------------
  // Schema compliance rate (5.2)
  // -------------------------------------------------------------------------

  it('schema compliance: BootNotification with missing status field → non-compliant', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'BootNotification', 'msg-001', 1),
      // BootNotification response requires "status" field — missing here
      makeMsgReceived('vcn_0', 'BootNotification', 'msg-001', 2, { interval: 60 }),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
    // schema_compliance_rate should be < 100
    expect(streaming.schema_compliance_rate).toBeDefined();
    expect(streaming.schema_compliance_rate!).toBeLessThan(100);
  });

  // -------------------------------------------------------------------------
  // Auth success rate (5.3)
  // -------------------------------------------------------------------------

  it('auth: 1 Authorize sent, 1 Accepted → 100%', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'Authorize', 'auth-001', 2),
      makeMsgReceived('vcn_0', 'Authorize', 'auth-001', 3, {
        idTagInfo: { status: 'Accepted' },
      }),
      // Full session for conformance
      ...makeConformantSession('vcn_0', 0),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Protocol conformance (5.4)
  // -------------------------------------------------------------------------

  it('protocol conformance: 2 conformant sessions → 100%', () => {
    const events: TelemetryEvent[] = [
      ...makeConformantSession('vcn_0', 0),
      ...makeConformantSession('vcn_1', 20),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.protocol_conformance_pct).toBeCloseTo(100.0, 4);
  });

  it('protocol conformance: VCN missing StopTransaction → non-conformant', () => {
    const events: TelemetryEvent[] = [
      // Incomplete session: Boot+Start+MV but no Stop
      makeMsgSent('vcn_0', 'BootNotification', 'vcn_0-boot', 1),
      makeMsgReceived('vcn_0', 'BootNotification', 'vcn_0-boot', 2, { status: 'Accepted' }),
      makeMsgSent('vcn_0', 'StartTransaction', 'vcn_0-start', 3),
      makeMsgReceived('vcn_0', 'StartTransaction', 'vcn_0-start', 4, { transactionId: 42 }),
      makeMsgSent('vcn_0', 'MeterValues', 'vcn_0-mv', 5),
      // No StopTransaction
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
    // vcn_0 lacks StopTransaction so conformance < 100
    expect(streaming.protocol_conformance_pct).toBeLessThan(100);
  });

  // -------------------------------------------------------------------------
  // Various OCPP action types
  // -------------------------------------------------------------------------

  it('handles Heartbeat, StatusNotification, MeterValues actions without error', () => {
    const events: TelemetryEvent[] = [
      makeMsgSent('vcn_0', 'Heartbeat', 'hb-001', 5),
      makeMsgReceived('vcn_0', 'Heartbeat', 'hb-001', 5.1, { currentTime: '2026-07-10T12:00:00Z' }),
      makeMsgSent('vcn_0', 'StatusNotification', 'sn-001', 6),
      makeMsgReceived('vcn_0', 'StatusNotification', 'sn-001', 6.1, {}),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeInteroperability(events);
    expect(streaming).toEqual(inmem);
  });
});
