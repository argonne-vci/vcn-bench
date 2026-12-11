// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Sync/Streaming parity test for Category 5 — Interoperability (finding F044).
 *
 * Asserts that for the same hand-built TelemetryEvent[] and the same scenario,
 * the two code paths in metrics/interoperability.ts return IDENTICAL results:
 *
 *   sync      → computeInteroperability(events, scenario)          (:504)
 *   streaming → createInteroperabilityAccumulator(scenario)        (:250)
 *               fed event-by-event via streamingAccumulate(), then finalize(t0)
 *
 * The contract is the FULL result object, not a subset — the two halves of this
 * module are hand-mirrored, so a field added to one and forgotten in the other is
 * the failure mode this test exists to catch. `expectFullParity` therefore checks
 * the key SET as well as the values, and pins the key set to INTEROP_KEYS.
 *
 * Threshold sensitivity (finding F043): the verdict thresholds are duplicated —
 * streaming at :426-455, sync at :730-760. Duplicated constants drift. The
 * "threshold boundary" tests below land metrics EXACTLY on 95.0 and 99.0 so that
 * a single `>=` turning into a `>` in one half, or one half being retuned alone,
 * flips `status` in that half only and breaks parity.
 *
 * t0 handling: the sync path derives the run start from a `runtime.run_started`
 * event; the streaming path takes it as a finalize() argument. `runBoth()` reads
 * the event and passes the same value to finalize(), which is the documented
 * contract for the two paths being comparable.
 */

import { describe, it, expect } from 'vitest';
import {
  computeInteroperability,
  createInteroperabilityAccumulator,
} from './interoperability.js';
import type { InteroperabilityResult, TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builders — shapes mirror adapters/ocpp16j/ocpp_messaging.ts telemetry
// ---------------------------------------------------------------------------

/** Run start marker. Ignored by the streaming accumulator; read by the sync path for t0. */
function runStarted(logicalS: number): TelemetryEvent {
  return {
    event_type: 'runtime.run_started',
    ts: { logical_s: logicalS },
    payload: {},
  };
}

/** VCN-initiated CALL (BootNotification, StartTransaction, MeterValues, ...). */
function sentCall(
  vcnId: string,
  uniqueId: string,
  action: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      message_type: 'CALL',
      unique_id: uniqueId,
      action,
      payload_full: {},
    },
  };
}

/** LMS CALLRESULT answering a VCN-initiated CALL. */
function receivedCallResult(
  vcnId: string,
  uniqueId: string,
  action: string,
  logicalS: number,
  payloadFull: Record<string, unknown> = {},
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      message_type: 'CALLRESULT',
      unique_id: uniqueId,
      action,
      payload_full: payloadFull,
    },
  };
}

/**
 * LMS CALLERROR answering a VCN-initiated CALL.
 * Shape copied from `_handleCallError` (adapters/ocpp16j/ocpp_messaging.ts:685-700):
 * a real inbound CALLERROR DOES carry `action`, taken from the pending-call entry.
 */
function receivedCallError(
  vcnId: string,
  uniqueId: string,
  action: string,
  logicalS: number,
  errorCode = 'InternalError',
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      message_type: 'CALLERROR',
      unique_id: uniqueId,
      action,
      error_code: errorCode,
      error_description: 'synthetic failure',
      payload_full: { errorCode, errorDescription: 'synthetic failure' },
    },
  };
}

/** LMS-initiated CALL (SetChargingProfile, RemoteStartTransaction, ...). */
function receivedCall(
  vcnId: string,
  uniqueId: string,
  action: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      message_type: 'CALL',
      unique_id: uniqueId,
      action,
      payload_full: {},
    },
  };
}

/** VCN CALLRESULT acknowledging an LMS-initiated CALL. */
function sentCallResult(
  vcnId: string,
  uniqueId: string,
  action: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      message_type: 'CALLRESULT',
      unique_id: uniqueId,
      action,
      payload_full: { status: 'Accepted' },
    },
  };
}

// ---------------------------------------------------------------------------
// Parity harness
// ---------------------------------------------------------------------------

/**
 * Every key the module puts on a non-`n/a` InteroperabilityResult.
 * Pinned deliberately: if a new field is added to only one of the two paths,
 * the key-set assertion in expectFullParity fails. If it is added to both but
 * not listed here, the pin assertion below fails and this list must be updated.
 */
const INTEROP_KEYS = [
  'status',
  'data_exchange_success_rate',
  'calls_total',
  'calls_matched',
  'vcn_to_lms_ack_rate',
  'vcn_to_lms_sent',
  'vcn_to_lms_acked',
  'vcn_to_lms_missed',
  'lms_to_vcn_ack_rate',
  'lms_to_vcn_sent',
  'lms_to_vcn_acked',
  'lms_to_vcn_missed',
  'schema_compliance_rate',
  'auth_success_rate',
  'protocol_conformance_pct',
  'messages_total',
  'schema_errors_count',
  'vcns_checked',
  'vcns_passing',
  'scp_dispatch_spread_s',
  'scp_dispatch_transition_count',
  'scp_dispatch_degraded',
].sort();

function runBoth(
  events: TelemetryEvent[],
  scenario?: unknown,
): { sync: InteroperabilityResult; streaming: InteroperabilityResult } {
  const sync = computeInteroperability(events, scenario);

  // The sync path reads t0 off the run_started event; the streaming path is told.
  const runStart = events.find((e) => e.event_type === 'runtime.run_started');
  const t0 = runStart?.ts.logical_s ?? 0;

  const acc = createInteroperabilityAccumulator(scenario);
  for (const e of events) acc.streamingAccumulate(e);
  const streaming = acc.finalize(t0);

  return { sync, streaming };
}

/**
 * Asserts the two results are identical across EVERY key, not a chosen subset:
 *   1. same key set (catches a field present in one path only)
 *   2. the key set is the pinned INTEROP_KEYS (catches a field added to both
 *      paths without this test being updated)
 *   3. per-key deep equality, so a failure names the offending key
 *   4. whole-object deep equality as a backstop
 */
function expectFullParity(
  sync: InteroperabilityResult,
  streaming: InteroperabilityResult,
): void {
  const syncKeys = Object.keys(sync).sort();
  const streamingKeys = Object.keys(streaming).sort();
  expect(syncKeys).toEqual(streamingKeys);
  expect(syncKeys).toEqual(INTEROP_KEYS);

  for (const key of INTEROP_KEYS) {
    expect({ key, value: sync[key] }).toEqual({ key, value: streaming[key] });
  }

  expect(sync).toEqual(streaming);
}

// ---------------------------------------------------------------------------
// Scenario 1 — multi-VCN happy path
// ---------------------------------------------------------------------------

const T0 = 1000;

/**
 * Curtailment schedule: 100 kW → 40 kW at offset 30s.
 * Drop fraction 0.60 ≥ CURTAILMENT_DROP_FRACTION (0.20) → one transition at t=30.
 */
const HAPPY_SCENARIO = {
  site_limit_schedule: [
    { offset_s: 0, kw: 100 },
    { offset_s: 30, kw: 40 },
  ],
};

/**
 * 3 VCNs, each running a complete and fully acknowledged OCPP 1.6J session:
 *   BootNotification → Authorize → StartTransaction → MeterValues → StopTransaction
 * plus one LMS-initiated SetChargingProfile per VCN at the curtailment transition,
 * each acknowledged by the VCN.
 *
 * SCP deliveries land at run-relative 30.0 / 31.25 / 32.5 → spread 2.5s, under the
 * 5s SCP_DISPATCH_SPREAD_THRESHOLD_S → scp_dispatch_degraded false.
 */
function buildHappyPathEvents(): TelemetryEvent[] {
  const events: TelemetryEvent[] = [runStarted(T0)];

  for (let k = 0; k < 3; k++) {
    const vcn = `vcn-00${k + 1}`;
    const skew = k * 0.1;

    events.push(sentCall(vcn, `boot-${k}`, 'BootNotification', T0 + 1 + skew));
    events.push(
      receivedCallResult(vcn, `boot-${k}`, 'BootNotification', T0 + 1.5 + skew, {
        status: 'Accepted',
        interval: 300,
      }),
    );

    events.push(sentCall(vcn, `auth-${k}`, 'Authorize', T0 + 2 + skew));
    events.push(
      receivedCallResult(vcn, `auth-${k}`, 'Authorize', T0 + 2.5 + skew, {
        idTagInfo: { status: 'Accepted' },
      }),
    );

    events.push(sentCall(vcn, `start-${k}`, 'StartTransaction', T0 + 3 + skew));
    events.push(
      receivedCallResult(vcn, `start-${k}`, 'StartTransaction', T0 + 3.5 + skew, {
        transactionId: 100 + k,
        idTagInfo: { status: 'Accepted' },
      }),
    );

    events.push(sentCall(vcn, `mv-${k}`, 'MeterValues', T0 + 10 + skew));
    events.push(receivedCallResult(vcn, `mv-${k}`, 'MeterValues', T0 + 10.5 + skew));

    // LMS pushes a charging profile at the curtailment transition; VCN acknowledges.
    const scpAt = T0 + 30 + k * 1.25;
    events.push(receivedCall(vcn, `scp-${k}`, 'SetChargingProfile', scpAt));
    events.push(sentCallResult(vcn, `scp-${k}`, 'SetChargingProfile', scpAt + 0.05));

    events.push(sentCall(vcn, `stop-${k}`, 'StopTransaction', T0 + 60 + skew));
    events.push(receivedCallResult(vcn, `stop-${k}`, 'StopTransaction', T0 + 60.5 + skew));
  }

  return events;
}

describe('interoperability parity — multi-VCN happy path', () => {
  it('sync and streaming return identical results for a fully acknowledged 3-VCN run', () => {
    const { sync, streaming } = runBoth(buildHappyPathEvents(), HAPPY_SCENARIO);
    expectFullParity(sync, streaming);
  });

  it('the agreed-on happy-path values are the expected ones', () => {
    const { sync, streaming } = runBoth(buildHappyPathEvents(), HAPPY_SCENARIO);

    for (const result of [sync, streaming]) {
      expect(result.status).toBe('PASS');

      // 5.1a VCN→LMS: 3 VCNs × 5 CALLs = 15 sent, all acknowledged.
      expect(result.vcn_to_lms_sent).toBe(15);
      expect(result.vcn_to_lms_acked).toBe(15);
      expect(result.vcn_to_lms_ack_rate).toBe(100);
      expect(result.vcn_to_lms_missed).toBeUndefined();
      expect(result.data_exchange_success_rate).toBe(100);
      expect(result.calls_total).toBe(15);
      expect(result.calls_matched).toBe(15);

      // 5.1b LMS→VCN: 3 SetChargingProfile CALLs, all acknowledged.
      expect(result.lms_to_vcn_sent).toBe(3);
      expect(result.lms_to_vcn_acked).toBe(3);
      expect(result.lms_to_vcn_ack_rate).toBe(100);
      expect(result.lms_to_vcn_missed).toBeUndefined();

      // 5.2 Schema: 15 CALLRESULTs, all carrying their required fields.
      expect(result.messages_total).toBe(15);
      expect(result.schema_errors_count).toBe(0);
      expect(result.schema_compliance_rate).toBe(100);

      // 5.3 Auth: 3 Authorize CALLs, all Accepted.
      expect(result.auth_success_rate).toBe(100);

      // 5.4 Conformance: all 3 VCNs have Boot < Start < Stop, MeterValues, and a
      // received StartTransaction response.
      expect(result.vcns_checked).toBe(3);
      expect(result.vcns_passing).toBe(3);
      expect(result.protocol_conformance_pct).toBe(100);

      // Phase 33 SCP dispatch spread: deliveries at 30.0 / 31.25 / 32.5 run-relative.
      expect(result.scp_dispatch_transition_count).toBe(1);
      expect(result.scp_dispatch_spread_s).toBe(2.5);
      expect(result.scp_dispatch_degraded).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 — edge case: no events at all
// ---------------------------------------------------------------------------

describe('interoperability parity — empty event array', () => {
  it('both paths return the bare n/a result and nothing else', () => {
    const { sync, streaming } = runBoth([]);

    // Neither path reaches the metric block, so expectFullParity's key pin does
    // not apply here — the contract is that BOTH short-circuit the same way.
    expect(sync).toEqual({ status: 'n/a' });
    expect(streaming).toEqual({ status: 'n/a' });
    expect(Object.keys(sync)).toEqual(Object.keys(streaming));
    expect(sync).toEqual(streaming);
  });

  it('a run with only a run_started marker is still n/a in both paths', () => {
    const { sync, streaming } = runBoth([runStarted(T0)], HAPPY_SCENARIO);

    expect(sync).toEqual({ status: 'n/a' });
    expect(streaming).toEqual({ status: 'n/a' });
    expect(sync).toEqual(streaming);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3 — boundary: a CSMS CALLERROR in the response stream
// ---------------------------------------------------------------------------

/**
 * One VCN whose first StartTransaction is answered with a CALLERROR, then retried
 * successfully. Everything else in the session is clean.
 *
 * 5 VCN→LMS CALLs, 5 responses (4 CALLRESULT + 1 CALLERROR).
 */
function buildCallErrorEvents(): TelemetryEvent[] {
  const vcn = 'vcn-err';
  return [
    runStarted(T0),

    sentCall(vcn, 'boot-e', 'BootNotification', T0 + 1),
    receivedCallResult(vcn, 'boot-e', 'BootNotification', T0 + 1.5, { status: 'Accepted' }),

    // First attempt is rejected at the protocol layer.
    sentCall(vcn, 'start-e1', 'StartTransaction', T0 + 3),
    receivedCallError(vcn, 'start-e1', 'StartTransaction', T0 + 3.5),

    // Retry succeeds.
    sentCall(vcn, 'start-e2', 'StartTransaction', T0 + 5),
    receivedCallResult(vcn, 'start-e2', 'StartTransaction', T0 + 5.5, {
      transactionId: 42,
      idTagInfo: { status: 'Accepted' },
    }),

    sentCall(vcn, 'mv-e', 'MeterValues', T0 + 10),
    receivedCallResult(vcn, 'mv-e', 'MeterValues', T0 + 10.5),

    sentCall(vcn, 'stop-e', 'StopTransaction', T0 + 60),
    receivedCallResult(vcn, 'stop-e', 'StopTransaction', T0 + 60.5),
  ];
}

describe('interoperability parity — CALLERROR response path', () => {
  /**
   * PARITY MISMATCH — FIXED (F149). Kept as the regression guard.
   *
   * An inbound CALLERROR carries an `action` (real adapter telemetry always does
   * — see `_handleCallError`, adapters/ocpp16j/ocpp_messaging.ts:685-700), and the
   * two halves used to gate on it differently:
   *
   *   sync    `if (!action || msgType === 'CALL') continue;`
   *           → CALLERROR was schema-checked, and failed, because its payload_full
   *             is {errorCode, errorDescription} rather than the action's fields.
   *   stream  `if (action && (messageType === 'CALLRESULT' || messageType === undefined))`
   *           → CALLERROR skipped entirely.
   *
   * Observed on this 5-message fixture before the fix:
   *   messages_total 5 vs 4, schema_errors_count 1 vs 0,
   *   schema_compliance_rate 80 vs 100, status FAIL vs PASS.
   *
   * The same telemetry graded FAIL from the audit/batch path and PASS from the
   * live/streaming path. Streaming's reading is the correct one: a CALLERROR is a
   * protocol error, not a malformed CALLRESULT, and it is counted as a response
   * elsewhere. Sync now uses the same gate.
   */
  it('an inbound CALLERROR is excluded from schema compliance on both paths', () => {
    const { sync, streaming } = runBoth(buildCallErrorEvents());
    expectFullParity(sync, streaming);
  });

  it('pins the agreed values so a one-sided change is caught', () => {
    const { sync, streaming } = runBoth(buildCallErrorEvents());

    // The CALLERROR is not a schema-checked message on either path.
    expect(sync.messages_total).toBe(4);
    expect(streaming.messages_total).toBe(4);

    expect(sync.schema_errors_count).toBe(0);
    expect(streaming.schema_errors_count).toBe(0);

    expect(sync.schema_compliance_rate).toBe(100);
    expect(streaming.schema_compliance_rate).toBe(100);

    expect(sync.status).toBe(streaming.status);
  });

  it('every field NOT touched by the schema-compliance divergence still matches', () => {
    const { sync, streaming } = runBoth(buildCallErrorEvents());

    const UNAFFECTED = INTEROP_KEYS.filter(
      (k) =>
        k !== 'status' &&
        k !== 'messages_total' &&
        k !== 'schema_errors_count' &&
        k !== 'schema_compliance_rate',
    );
    for (const key of UNAFFECTED) {
      expect({ key, value: sync[key] }).toEqual({ key, value: streaming[key] });
    }

    // A CALLERROR IS a valid acknowledgement in both paths — 5 sent, 5 acked.
    expect(sync.vcn_to_lms_sent).toBe(5);
    expect(sync.vcn_to_lms_acked).toBe(5);
    expect(sync.vcn_to_lms_ack_rate).toBe(100);

    // The CALLERROR still registers a received StartTransaction, so the VCN is
    // conformant in both paths.
    expect(sync.vcns_checked).toBe(1);
    expect(sync.vcns_passing).toBe(1);
    expect(sync.protocol_conformance_pct).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Scenario 4 — threshold boundary A: ack rate 95.0, conformance 95.0 (F043)
// ---------------------------------------------------------------------------

/**
 * 20 VCNs × 4 VCN→LMS CALLs = 80 sent.
 *
 * Exactly 4 responses are dropped → 76/80 = 95.0% ack rate, which sits ON the
 * WARN/FAIL boundary (`>= 95` → WARN). The dropped responses are MeterValues and
 * StopTransaction only, so no VCN loses its required received StartTransaction.
 *
 * vcn-020 sends Heartbeat where the others send MeterValues → non-conformant
 * (MeterValues is a hard requirement) → 19/20 = 95.0% conformance, ON the
 * PASS/WARN boundary (`>= 95` → PASS).
 *
 * Expected status: WARN (ack WARN ∧ conformance PASS ∧ schema PASS).
 */
function buildBoundaryAckEvents(): TelemetryEvent[] {
  const events: TelemetryEvent[] = [runStarted(T0)];
  const DROPPED = new Set(['mv-1', 'mv-2', 'stop-3', 'stop-4']);

  for (let k = 1; k <= 20; k++) {
    const vcn = `vcn-${String(k).padStart(3, '0')}`;
    // vcn-020 never meters — the one non-conformant VCN.
    const thirdAction = k === 20 ? 'Heartbeat' : 'MeterValues';
    const seq: Array<[string, string, number]> = [
      [`boot-${k}`, 'BootNotification', T0 + 1 + k * 0.01],
      [`start-${k}`, 'StartTransaction', T0 + 3 + k * 0.01],
      [`mv-${k}`, thirdAction, T0 + 10 + k * 0.01],
      [`stop-${k}`, 'StopTransaction', T0 + 60 + k * 0.01],
    ];

    for (const [uid, action, at] of seq) {
      events.push(sentCall(vcn, uid, action, at));
      if (DROPPED.has(uid)) continue;
      const body =
        action === 'BootNotification'
          ? { status: 'Accepted' }
          : action === 'StartTransaction'
            ? { transactionId: 500 + k, idTagInfo: { status: 'Accepted' } }
            : {};
      events.push(receivedCallResult(vcn, uid, action, at + 0.5, body));
    }
  }

  return events;
}

describe('interoperability parity — threshold boundary: 95.0% ack rate and 95.0% conformance', () => {
  it('sync and streaming return identical results exactly on both 95% boundaries', () => {
    const { sync, streaming } = runBoth(buildBoundaryAckEvents());
    expectFullParity(sync, streaming);
  });

  it('both paths land on the same side of the duplicated thresholds (F043)', () => {
    const { sync, streaming } = runBoth(buildBoundaryAckEvents());

    for (const result of [sync, streaming]) {
      // 76/80 — exactly on the >= 95 WARN boundary, exactly below the 99 PASS one.
      expect(result.vcn_to_lms_sent).toBe(80);
      expect(result.vcn_to_lms_acked).toBe(76);
      expect(result.vcn_to_lms_ack_rate).toBe(95);
      expect(result.vcn_to_lms_missed).toHaveLength(4);

      // 19/20 — exactly on the >= 95 PASS boundary for conformance.
      expect(result.vcns_checked).toBe(20);
      expect(result.vcns_passing).toBe(19);
      expect(result.protocol_conformance_pct).toBe(95);

      // 76 responses arrived, all well-formed.
      expect(result.messages_total).toBe(76);
      expect(result.schema_errors_count).toBe(0);
      expect(result.schema_compliance_rate).toBe(100);

      // No Authorize and no LMS-initiated CALLs in this fixture.
      expect(result.auth_success_rate).toBeUndefined();
      expect(result.lms_to_vcn_ack_rate).toBeUndefined();
      expect(result.lms_to_vcn_sent).toBeUndefined();
      expect(result.lms_to_vcn_acked).toBeUndefined();
      expect(result.lms_to_vcn_missed).toBeUndefined();

      // No site_limit_schedule → no dispatch-spread verdict.
      expect(result.scp_dispatch_spread_s).toBeUndefined();
      expect(result.scp_dispatch_transition_count).toBeUndefined();
      expect(result.scp_dispatch_degraded).toBeUndefined();

      // WARN comes from the 95.0 ack rate; conformance at 95.0 must stay PASS.
      expect(result.status).toBe('WARN');
    }
  });

  it('the missed-message list is identical in content AND order', () => {
    const { sync, streaming } = runBoth(buildBoundaryAckEvents());

    // Ordering is worth its own assertion: both paths iterate an insertion-ordered
    // Map and then sort by logical_s, so a change to either half reorders the audit
    // evidence without changing any scalar metric.
    expect(sync.vcn_to_lms_missed).toEqual(streaming.vcn_to_lms_missed);
    expect(sync.vcn_to_lms_missed!.map((m) => m.vcn_id)).toEqual([
      'vcn-001',
      'vcn-002',
      'vcn-003',
      'vcn-004',
    ]);
    // logical_s is run-relative in both paths (t0 = 1000 subtracted).
    for (const missed of sync.vcn_to_lms_missed!) {
      expect(missed.logical_s).toBeLessThan(100);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 5 — threshold boundary B: schema 99.0, auth 95.0 (F043)
// ---------------------------------------------------------------------------

/**
 * 20 VCNs × 5 VCN→LMS CALLs = 100 sent, all acknowledged.
 *
 * vcn-001's BootNotification CALLRESULT omits the required `status` field →
 * 99/100 = 99.0% schema compliance, ON the PASS/WARN boundary (`>= 99` → PASS).
 *
 * vcn-020's Authorize returns idTagInfo.status = "Blocked" → 19/20 = 95.0% auth
 * success, ON the WARN/FAIL boundary (`>= 95` → WARN). "Blocked" still satisfies
 * the schema check (the field exists), so it does not disturb the 99.0.
 *
 * Expected status: WARN (auth WARN ∧ everything else PASS).
 */
function buildBoundarySchemaAuthEvents(): TelemetryEvent[] {
  const events: TelemetryEvent[] = [runStarted(T0)];

  for (let k = 1; k <= 20; k++) {
    const vcn = `vcn-${String(k).padStart(3, '0')}`;

    events.push(sentCall(vcn, `boot-${k}`, 'BootNotification', T0 + 1 + k * 0.01));
    events.push(
      receivedCallResult(
        vcn,
        `boot-${k}`,
        'BootNotification',
        T0 + 1.5 + k * 0.01,
        // vcn-001 gets a malformed BootNotification response: no `status`.
        k === 1 ? { interval: 300 } : { status: 'Accepted', interval: 300 },
      ),
    );

    events.push(sentCall(vcn, `auth-${k}`, 'Authorize', T0 + 2 + k * 0.01));
    events.push(
      receivedCallResult(vcn, `auth-${k}`, 'Authorize', T0 + 2.5 + k * 0.01, {
        idTagInfo: { status: k === 20 ? 'Blocked' : 'Accepted' },
      }),
    );

    events.push(sentCall(vcn, `start-${k}`, 'StartTransaction', T0 + 3 + k * 0.01));
    events.push(
      receivedCallResult(vcn, `start-${k}`, 'StartTransaction', T0 + 3.5 + k * 0.01, {
        transactionId: 700 + k,
        idTagInfo: { status: 'Accepted' },
      }),
    );

    events.push(sentCall(vcn, `mv-${k}`, 'MeterValues', T0 + 10 + k * 0.01));
    events.push(receivedCallResult(vcn, `mv-${k}`, 'MeterValues', T0 + 10.5 + k * 0.01));

    events.push(sentCall(vcn, `stop-${k}`, 'StopTransaction', T0 + 60 + k * 0.01));
    events.push(receivedCallResult(vcn, `stop-${k}`, 'StopTransaction', T0 + 60.5 + k * 0.01));
  }

  return events;
}

describe('interoperability parity — threshold boundary: 99.0% schema and 95.0% auth', () => {
  it('sync and streaming return identical results exactly on the 99% and 95% boundaries', () => {
    const { sync, streaming } = runBoth(buildBoundarySchemaAuthEvents());
    expectFullParity(sync, streaming);
  });

  it('both paths land on the same side of the duplicated thresholds (F043)', () => {
    const { sync, streaming } = runBoth(buildBoundarySchemaAuthEvents());

    for (const result of [sync, streaming]) {
      expect(result.vcn_to_lms_sent).toBe(100);
      expect(result.vcn_to_lms_acked).toBe(100);
      expect(result.vcn_to_lms_ack_rate).toBe(100);
      expect(result.vcn_to_lms_missed).toBeUndefined();

      // 99/100 — exactly on the >= 99 PASS boundary.
      expect(result.messages_total).toBe(100);
      expect(result.schema_errors_count).toBe(1);
      expect(result.schema_compliance_rate).toBe(99);

      // 19/20 — exactly on the >= 95 WARN boundary.
      expect(result.auth_success_rate).toBe(95);

      expect(result.vcns_checked).toBe(20);
      expect(result.vcns_passing).toBe(20);
      expect(result.protocol_conformance_pct).toBe(100);

      // WARN comes from auth alone; schema at 99.0 must stay PASS.
      expect(result.status).toBe('WARN');
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 6 — threshold boundary C: SCP dispatch spread exactly 5.0s
// ---------------------------------------------------------------------------

/**
 * Two VCNs receive their SetChargingProfile 5.0s apart at the single curtailment
 * transition. SCP_DISPATCH_SPREAD_THRESHOLD_S is 5 and the test is strict `>`,
 * so degraded must be FALSE in both paths.
 *
 * Each VCN also runs a minimal acknowledged session so the module does not
 * short-circuit to n/a.
 */
const SPREAD_SCENARIO = {
  site_limit_schedule: [
    { offset_s: 0, kw: 80 },
    { offset_s: 30, kw: 20 },
  ],
};

function buildSpreadBoundaryEvents(): TelemetryEvent[] {
  const events: TelemetryEvent[] = [runStarted(T0)];
  const scpOffsets = [30, 35]; // run-relative → spread exactly 5.0s

  for (let k = 0; k < 2; k++) {
    const vcn = `vcn-s${k + 1}`;

    events.push(sentCall(vcn, `boot-s${k}`, 'BootNotification', T0 + 1 + k * 0.01));
    events.push(
      receivedCallResult(vcn, `boot-s${k}`, 'BootNotification', T0 + 1.5 + k * 0.01, {
        status: 'Accepted',
      }),
    );

    events.push(sentCall(vcn, `start-s${k}`, 'StartTransaction', T0 + 3 + k * 0.01));
    events.push(
      receivedCallResult(vcn, `start-s${k}`, 'StartTransaction', T0 + 3.5 + k * 0.01, {
        transactionId: 900 + k,
      }),
    );

    events.push(sentCall(vcn, `mv-s${k}`, 'MeterValues', T0 + 10 + k * 0.01));
    events.push(receivedCallResult(vcn, `mv-s${k}`, 'MeterValues', T0 + 10.5 + k * 0.01));

    const scpAt = T0 + scpOffsets[k];
    events.push(receivedCall(vcn, `scp-s${k}`, 'SetChargingProfile', scpAt));
    events.push(sentCallResult(vcn, `scp-s${k}`, 'SetChargingProfile', scpAt + 0.05));

    events.push(sentCall(vcn, `stop-s${k}`, 'StopTransaction', T0 + 60 + k * 0.01));
    events.push(receivedCallResult(vcn, `stop-s${k}`, 'StopTransaction', T0 + 60.5 + k * 0.01));
  }

  return events;
}

describe('interoperability parity — SCP dispatch spread exactly at the 5s threshold', () => {
  it('sync and streaming return identical results at the spread boundary', () => {
    const { sync, streaming } = runBoth(buildSpreadBoundaryEvents(), SPREAD_SCENARIO);
    expectFullParity(sync, streaming);
  });

  it('a spread of exactly 5.0s is NOT degraded in either path', () => {
    const { sync, streaming } = runBoth(buildSpreadBoundaryEvents(), SPREAD_SCENARIO);

    for (const result of [sync, streaming]) {
      expect(result.scp_dispatch_transition_count).toBe(1);
      expect(result.scp_dispatch_spread_s).toBe(5);
      // Strict `>` against SCP_DISPATCH_SPREAD_THRESHOLD_S = 5.
      expect(result.scp_dispatch_degraded).toBe(false);
      expect(result.status).toBe('PASS');
    }
  });
});

// ---------------------------------------------------------------------------
// F152 — the "no data" gate must be the same question on both paths
// ---------------------------------------------------------------------------

describe('interoperability parity — n/a short-circuit', () => {
  /**
   * A run whose only outbound traffic is CALLRESULTs answering LMS-initiated
   * CALLs. There is no VCN-initiated CALL, so there is nothing whose ack rate
   * could be measured.
   *
   * Before F152 the sync path gated on `sentEvents.length === 0` — non-empty
   * here — and went on to compute `vcn_to_lms_ack_rate` from an empty
   * denominator, which falls back to `: 100` and grades the category PASS off no
   * data at all. The streaming path gated on the VCN-initiated CALL count and
   * returned `n/a`. Streaming's reading is the correct one.
   */
  it('a run with no VCN-initiated CALL is n/a on both paths', () => {
    const events: TelemetryEvent[] = [
      runStarted(0),
      // LMS asks, the VCN answers. Outbound traffic exists; none of it is a CALL.
      receivedCall('vcn_0', 'lms-1', 'SetChargingProfile', 5),
      sentCallResult('vcn_0', 'lms-1', 'SetChargingProfile', 5.2),
      receivedCall('vcn_0', 'lms-2', 'SetChargingProfile', 9),
      sentCallResult('vcn_0', 'lms-2', 'SetChargingProfile', 9.1),
    ];

    const { sync, streaming } = runBoth(events);

    expect(sync).toEqual(streaming);
    // Absolute: no fabricated 100% ack rate, and no PASS.
    expect(sync).toEqual({ status: 'n/a' });
    expect(sync.vcn_to_lms_ack_rate).toBeUndefined();
  });

  it('one VCN-initiated CALL is enough to produce a result on both paths', () => {
    const events: TelemetryEvent[] = [
      runStarted(0),
      sentCall('vcn_0', 'm-1', 'BootNotification', 1),
      receivedCallResult('vcn_0', 'm-1', 'BootNotification', 1.2),
    ];

    const { sync, streaming } = runBoth(events);

    expect(sync.status).not.toBe('n/a');
    expect(streaming.status).not.toBe('n/a');
    expectFullParity(sync, streaming);
  });
});
