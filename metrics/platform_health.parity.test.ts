// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Sync/Streaming Parity Test for Category 6 — Platform Health (F044).
 *
 * The scorer has two independent implementations of platform health:
 *   - computePlatformHealth(events, scenario, runtimeMetrics, siteCapKw)  — sync path
 *   - createPlatformHealthAccumulator(runtimeMetrics, siteCapKw)          — streaming path
 *     (fed event-by-event via streamingAccumulate(), then finalize())
 *
 * CONTRACT: for the same TelemetryEvent[] and the same arguments, both paths MUST
 * return byte-identical PlatformHealthResult objects — every key, not a subset.
 *
 * Why this file exists (F044): the two halves are copy-pasted, not shared. The
 * threshold verdict ladders are duplicated between the streaming half
 * (platform_health.ts:~138-172) and the sync half (platform_health.ts:~375-428)
 * — that duplication is F043. A boundary-value case below sits exactly on each
 * threshold so a one-sided edit to either ladder fails here instead of silently
 * changing a stored scorecard.
 *
 * NOTE ON ARGUMENT SHAPE: the sync path also accepts a `scenario` argument and
 * falls back to `scenario._runtimeMetrics` when the explicit runtimeMetrics arg
 * is absent. The streaming factory has no scenario parameter at all. Callers
 * must therefore resolve runtimeMetrics themselves before constructing the
 * accumulator; the last test in this file pins that asymmetry.
 */

import { describe, it, expect } from 'vitest';
import {
  computePlatformHealth,
  createPlatformHealthAccumulator,
} from './platform_health.js';
import type { TelemetryEvent, PlatformHealthResult } from './types.js';

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function makeCommandSent(
  vcnId: string,
  logicalS: number,
  targetKw: number,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: `cmd-${vcnId}-${logicalS}`, target_kw: targetKw },
  };
}

/** A dispatch.command_sent with NO target_kw — must never count as a violation. */
function makeCommandSentNoTarget(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { command_id: `cmd-${vcnId}-${logicalS}` },
  };
}

/** Noise the module must ignore entirely. */
function makeMeterSample(vcnId: string, logicalS: number, powerKw: number): TelemetryEvent {
  return {
    event_type: 'adapter.meter_sample',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

const MB = 1024 * 1024;

// ---------------------------------------------------------------------------
// Parity harness
// ---------------------------------------------------------------------------

/**
 * Every key the module can emit. Asserted individually so a newly added field
 * that only one of the two paths populates is named in the failure message,
 * rather than hiding inside a whole-object diff.
 */
const ALL_KEYS: Array<keyof PlatformHealthResult> = [
  'status',
  'timing_fidelity_p99_ms',
  'scheduler_tick_drift_p99_ms',
  'rss_peak_mb',
  'event_loop_lag_p99_ms',
  'vcn_success_rate',
  'safety_envelope_violations',
  'scheduler_tick_drift_p50_ms',
  'scheduler_tick_drift_max_ms',
  'drift_events_over_10ms',
  'event_loop_lag_p50_ms',
  'event_loop_lag_max_ms',
  'lag_events_over_25ms',
  'rss_avg_mb',
  'rss_at_end_mb',
  'vcns_total',
  'vcns_failed',
  'worst_violation_kw',
];

/**
 * Runs both paths over the same inputs and asserts full equality.
 * Returns the sync result so the caller can pin absolute expected values too —
 * parity alone is satisfiable by two identically-wrong implementations.
 */
function assertParity(
  events: TelemetryEvent[],
  runtimeMetrics: Record<string, unknown> | undefined,
  siteCapKw: number | undefined,
): PlatformHealthResult {
  const sync = computePlatformHealth(events, runtimeMetrics, siteCapKw);

  const acc = createPlatformHealthAccumulator(runtimeMetrics, siteCapKw);
  for (const e of events) acc.streamingAccumulate(e);
  const streaming = acc.finalize();

  for (const key of ALL_KEYS) {
    expect(streaming[key], `key "${key}" diverged between sync and streaming`).toStrictEqual(
      sync[key],
    );
  }
  // Whole-object comparison catches any key NOT listed in ALL_KEYS.
  expect(streaming).toStrictEqual(sync);

  return sync;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('platform_health sync/streaming parity (F044)', () => {
  // -------------------------------------------------------------------------
  // 1. Happy path
  // -------------------------------------------------------------------------

  it('multi-VCN happy path: every metric key is identical across the two paths', () => {
    // 4 VCNs, 8 commands, all at or below the 50 kW site cap → 0 violations.
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 7.2),
      makeCommandSent('VCN-002', 10, 11.0),
      makeCommandSent('VCN-003', 10, 50.0), // exactly AT the cap — not a violation
      makeCommandSent('VCN-004', 10, 0),
      makeMeterSample('VCN-001', 12, 7.1),
      makeCommandSent('VCN-001', 20, 3.3),
      makeCommandSent('VCN-002', 20, 3.3),
      makeCommandSentNoTarget('VCN-003', 20), // no target_kw → cannot violate
      makeMeterSample('VCN-002', 22, 3.2),
      makeCommandSent('VCN-004', 20, 49.999),
    ];

    const runtimeMetrics = {
      schedulerDriftMs: [0.4, 1.1, 0.8, 2.3, 0.9, 1.4, 12.0, 0.6, 1.0, 3.2],
      rssBytes: [120 * MB, 180 * MB, 240 * MB, 205 * MB],
      eventLoopLagMs: [2, 4, 3, 30, 8, 5, 6, 40, 3, 2],
      vcnSuccessCount: 4,
      vcnTotalCount: 4,
    };

    const result = assertParity(events, runtimeMetrics, 50);

    // Absolute values — parity is necessary but not sufficient. Two identically
    // wrong implementations would satisfy assertParity() on its own.
    expect(result.safety_envelope_violations).toBe(0);
    // sorted drift = [0.4,0.6,0.8,0.9,1.0,1.1,1.4,2.3,3.2,12.0]
    // p99 → idx ceil(10*99/100)-1 = 9 → 12.0, which is >= 10 → FAIL.
    // The envelope, RSS, lag and VCN sub-verdicts are all PASS here, so this
    // also pins that the worst sub-verdict wins.
    expect(result.scheduler_tick_drift_p99_ms).toBe(12.0);
    expect(result.drift_events_over_10ms).toBe(1);
    expect(result.lag_events_over_25ms).toBe(2); // 30 and 40 ms
    expect(result.status).toBe('FAIL');
  });

  it('multi-VCN happy path: drift, RSS, lag and VCN diagnostics all agree', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 5, 6.0),
      makeCommandSent('VCN-002', 5, 6.0),
      makeCommandSent('VCN-003', 5, 6.0),
    ];

    const runtimeMetrics = {
      // 10 samples, all well under 5 ms → PASS
      schedulerDriftMs: [0.4, 1.1, 0.8, 2.3, 0.9, 1.4, 1.2, 0.6, 1.0, 3.2],
      rssBytes: [100 * MB, 200 * MB, 300 * MB, 150 * MB],
      eventLoopLagMs: [2, 4, 3, 9, 8, 5, 6, 7, 3, 2],
      vcnSuccessCount: 3,
      vcnTotalCount: 3,
    };

    const result = assertParity(events, runtimeMetrics, 50);

    expect(result.status).toBe('PASS');
    // sorted = [0.4,0.6,0.8,0.9,1.0,1.1,1.2,1.4,2.3,3.2]
    expect(result.scheduler_tick_drift_p99_ms).toBe(3.2); // idx ceil(10*99/100)-1 = 9
    expect(result.timing_fidelity_p99_ms).toBe(3.2); // back-compat alias
    expect(result.scheduler_tick_drift_p50_ms).toBe(1.0); // idx ceil(5)-1 = 4
    expect(result.scheduler_tick_drift_max_ms).toBe(3.2);
    expect(result.drift_events_over_10ms).toBe(0);
    expect(result.rss_peak_mb).toBe(300);
    expect(result.rss_avg_mb).toBe(187.5); // (100+200+300+150)/4
    expect(result.rss_at_end_mb).toBe(150); // last sample, NOT the max
    expect(result.event_loop_lag_p99_ms).toBe(9);
    expect(result.event_loop_lag_p50_ms).toBe(4);
    expect(result.event_loop_lag_max_ms).toBe(9);
    expect(result.lag_events_over_25ms).toBe(0);
    expect(result.vcn_success_rate).toBe(100);
    expect(result.vcns_total).toBe(3);
    expect(result.vcns_failed).toBe(0);
    expect(result.safety_envelope_violations).toBe(0);
  });

  it('accepts the bridge getSummary() shapes (rss_mb / event_loop_lag_ms objects) identically', () => {
    // The CLI path passes raw arrays; the bridge passes pre-summarised objects.
    // Both halves must take the same branch.
    const events: TelemetryEvent[] = [makeCommandSent('VCN-001', 1, 4.0)];
    const runtimeMetrics = {
      rss_mb: { avg: 210.5, max: 340.25 },
      event_loop_lag_ms: { avg: 3.1, max: 62.0, p95: 18.0 },
      vcnSuccessCount: 9,
      vcnTotalCount: 10,
    };

    const result = assertParity(events, runtimeMetrics, 25);

    expect(result.rss_peak_mb).toBe(340.25);
    expect(result.rss_avg_mb).toBe(210.5);
    expect(result.rss_at_end_mb).toBeUndefined(); // not derivable from a summary
    expect(result.event_loop_lag_p99_ms).toBe(18.0); // p95 used as the P99 proxy
    expect(result.event_loop_lag_max_ms).toBe(62.0);
    expect(result.event_loop_lag_p50_ms).toBeUndefined();
    expect(result.lag_events_over_25ms).toBeUndefined();
    expect(result.vcn_success_rate).toBe(90);
    expect(result.status).toBe('FAIL'); // 90% VCN success is below the 95% WARN floor
  });

  // -------------------------------------------------------------------------
  // 2. Edge cases — no data
  // -------------------------------------------------------------------------

  it('EDGE: empty event array with no runtime metrics returns the bare n/a object from both paths', () => {
    const result = assertParity([], undefined, undefined);
    expect(result).toStrictEqual({ status: 'n/a' });
  });

  it('EDGE: empty event array with a site cap still returns n/a — a cap alone is not data', () => {
    const result = assertParity([], undefined, 50);
    expect(result).toStrictEqual({ status: 'n/a' });
  });

  it('EDGE: empty event array WITH runtime metrics scores the runtime half and omits the safety count', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [1.0, 2.0],
      vcnSuccessCount: 10,
      vcnTotalCount: 10,
    };
    const result = assertParity([], runtimeMetrics, 50);

    expect(result.status).toBe('PASS');
    // No dispatch.command_sent events → the envelope check never ran.
    // undefined, not 0: absent is honest, zero is a claim (F022).
    expect(result.safety_envelope_violations).toBeUndefined();
    expect(result.vcn_success_rate).toBe(100);
  });

  it('EDGE: empty runtimeMetrics object with no events is indistinguishable from undefined', () => {
    const result = assertParity([], {}, undefined);
    expect(result).toStrictEqual({ status: 'n/a' });
  });

  it('EDGE: empty arrays inside runtimeMetrics do not fabricate percentiles', () => {
    // percentile() throws on an empty array — both paths must guard with a
    // length check rather than publishing a 0.
    const runtimeMetrics = {
      schedulerDriftMs: [],
      eventLoopLagMs: [],
      rssBytes: [],
      vcnTotalCount: 0,
    };
    const result = assertParity([], runtimeMetrics, undefined);

    expect(result).toStrictEqual({ status: 'n/a' });
  });

  it('EDGE: vcnTotalCount present but vcnSuccessCount missing exposes the total with no rate', () => {
    const runtimeMetrics = { vcnTotalCount: 250 };
    const events: TelemetryEvent[] = [makeCommandSent('VCN-001', 1, 4.0)];
    const result = assertParity(events, runtimeMetrics, 10);

    expect(result.vcns_total).toBe(250);
    expect(result.vcn_success_rate).toBeUndefined();
    expect(result.vcns_failed).toBeUndefined();
    // Only the safety verdict contributes → PASS.
    expect(result.status).toBe('PASS');
  });

  it('EDGE: only non-dispatch events present → still n/a (meter samples are not platform health data)', () => {
    const events: TelemetryEvent[] = [
      makeMeterSample('VCN-001', 1, 7.0),
      makeMeterSample('VCN-002', 2, 7.0),
    ];
    const result = assertParity(events, undefined, 50);
    expect(result).toStrictEqual({ status: 'n/a' });
  });

  // -------------------------------------------------------------------------
  // 3. Safety envelope violations
  // -------------------------------------------------------------------------

  it('SAFETY: dispatch.command_sent above the site cap is counted identically and hard-FAILs', () => {
    // Cap = 20 kW. Three commands exceed it.
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 10, 19.9), // under
      makeCommandSent('VCN-002', 10, 20.0), // exactly at cap — NOT a violation
      makeCommandSent('VCN-003', 10, 20.1), // violation 1
      makeCommandSent('VCN-001', 20, 45.0), // violation 2
      makeCommandSent('VCN-002', 20, 1000), // violation 3
      makeCommandSentNoTarget('VCN-004', 20), // no target_kw → not a violation
      makeMeterSample('VCN-003', 21, 20.05),
    ];

    const runtimeMetrics = {
      schedulerDriftMs: [0.5, 0.6],
      rssBytes: [90 * MB],
      eventLoopLagMs: [1, 2],
      vcnSuccessCount: 4,
      vcnTotalCount: 4,
    };

    const result = assertParity(events, runtimeMetrics, 20);

    expect(result.safety_envelope_violations).toBe(3);
    // Every other sub-verdict is a PASS; the envelope breach alone drives FAIL.
    expect(result.status).toBe('FAIL');
  });

  it('SAFETY: a cap of 0 (full curtailment) is honoured, not treated as "no cap"', () => {
    // siteCapKw === 0 is falsy. A truthiness check instead of an `undefined`
    // check in either half would silently stop measuring here.
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 5, 0), // at cap — compliant
      makeCommandSent('VCN-002', 5, 0.1), // violation under full curtailment
    ];
    const result = assertParity(events, undefined, 0);

    expect(result.safety_envelope_violations).toBe(1);
    expect(result.status).toBe('FAIL');
  });

  it('SAFETY: no site cap means the count is undefined, never a false-clean 0', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 5, 5000),
      makeCommandSent('VCN-002', 5, 9000),
    ];
    const result = assertParity(events, undefined, undefined);

    // hasData is true (command events exist) but nothing was measurable.
    expect(result.status).toBe('n/a');
    expect(result.safety_envelope_violations).toBeUndefined();
  });

  it('SAFETY: violations are counted per event, not per VCN', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 1, 100),
      makeCommandSent('VCN-001', 2, 100),
      makeCommandSent('VCN-001', 3, 100),
    ];
    const result = assertParity(events, undefined, 10);
    expect(result.safety_envelope_violations).toBe(3);
  });

  // -------------------------------------------------------------------------
  // 4. Threshold boundaries — the F043 duplicated-ladder guard
  //
  // Both halves carry their own copy of the verdict thresholds. Each case below
  // sits EXACTLY on a boundary, where an off-by-one edit (`<` vs `<=`) in one
  // copy changes the verdict in one path only.
  //
  // CRITICAL: each ladder is exercised in ISOLATION — the runtimeMetrics object
  // contains ONLY that ladder's input, and no cap/command events are supplied.
  // `status` is worstStatus() over all sub-verdicts, so a bundled fixture masks
  // a one-sided threshold edit behind some other metric's worse verdict. Only
  // an isolated fixture makes `status` a faithful readout of one ladder.
  //
  // Single-sample arrays are used deliberately: percentile() of a 1-element
  // array is that element, so every percentile lands precisely on the boundary.
  // -------------------------------------------------------------------------

  const DRIFT_LADDER: Array<[number, string]> = [
    [4.999, 'PASS'],
    [5, 'WARN'], // < 5 PASS, so 5 falls through to WARN
    [9.999, 'WARN'],
    [10, 'FAIL'], // < 10 WARN, so 10 falls through to FAIL
  ];
  for (const [driftMs, expected] of DRIFT_LADDER) {
    it(`F043 BOUNDARY (isolated): scheduler drift p99 = ${driftMs} ms → ${expected} in both paths`, () => {
      const result = assertParity([], { schedulerDriftMs: [driftMs] }, undefined);
      expect(result.scheduler_tick_drift_p99_ms).toBe(driftMs);
      expect(result.status).toBe(expected);
    });
  }

  const RSS_LADDER: Array<[number, string]> = [
    [511, 'PASS'],
    [512, 'WARN'],
    [1023, 'WARN'],
    [1024, 'FAIL'],
  ];
  for (const [peakMb, expected] of RSS_LADDER) {
    it(`F043 BOUNDARY (isolated): RSS peak = ${peakMb} MB → ${expected} in both paths`, () => {
      const result = assertParity([], { rssBytes: [peakMb * MB] }, undefined);
      expect(result.rss_peak_mb).toBe(peakMb);
      expect(result.status).toBe(expected);
    });
  }

  const LAG_LADDER: Array<[number, string]> = [
    [49.999, 'PASS'],
    [50, 'WARN'],
    [99.999, 'WARN'],
    [100, 'FAIL'],
  ];
  for (const [lagMs, expected] of LAG_LADDER) {
    it(`F043 BOUNDARY (isolated): event loop lag p99 = ${lagMs} ms → ${expected} in both paths`, () => {
      const result = assertParity([], { eventLoopLagMs: [lagMs] }, undefined);
      expect(result.event_loop_lag_p99_ms).toBe(lagMs);
      expect(result.status).toBe(expected);
    });
  }

  const VCN_LADDER: Array<[number, number, number, string]> = [
    [100, 100, 100, 'PASS'],
    [99, 100, 99, 'PASS'], // >= 99 PASS — 99 is inclusive
    [989, 1000, 98.9, 'WARN'],
    [95, 100, 95, 'WARN'], // >= 95 WARN — 95 is inclusive
    [949, 1000, 94.9, 'FAIL'],
  ];
  for (const [success, total, pct, expected] of VCN_LADDER) {
    it(`F043 BOUNDARY (isolated): VCN success ${success}/${total} = ${pct}% → ${expected} in both paths`, () => {
      const result = assertParity(
        [],
        { vcnSuccessCount: success, vcnTotalCount: total },
        undefined,
      );
      expect(result.vcn_success_rate).toBeCloseTo(pct, 9);
      expect(result.vcns_total).toBe(total);
      expect(result.vcns_failed).toBe(total - success);
      expect(result.status).toBe(expected);
    });
  }

  it('F043 BOUNDARY (isolated): the safety ladder alone — 0 violations PASS, 1 violation FAIL', () => {
    // No runtimeMetrics at all, so `status` reflects only the envelope verdict.
    const clean = assertParity([makeCommandSent('VCN-001', 1, 20.0)], undefined, 20);
    expect(clean.safety_envelope_violations).toBe(0);
    expect(clean.status).toBe('PASS');

    const dirty = assertParity([makeCommandSent('VCN-001', 1, 20.01)], undefined, 20);
    expect(dirty.safety_envelope_violations).toBe(1);
    expect(dirty.status).toBe('FAIL');
  });

  it('F043 BOUNDARY: the drift_events_over_10ms / lag_events_over_25ms counters are strict >', () => {
    const runtimeMetrics = {
      // 10.0 is NOT over 10; 10.0001 is.
      schedulerDriftMs: [1, 10, 10.0001, 11],
      // 25 is NOT over 25; 25.0001 is.
      eventLoopLagMs: [5, 25, 25.0001, 26],
    };
    const result = assertParity([], runtimeMetrics, undefined);

    expect(result.drift_events_over_10ms).toBe(2);
    expect(result.lag_events_over_25ms).toBe(2);
  });

  it('F043 BOUNDARY: the worst sub-verdict wins — one FAIL among PASSes is a FAIL', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [0.1], // PASS
      rssBytes: [64 * MB], // PASS
      eventLoopLagMs: [1], // PASS
      vcnSuccessCount: 50,
      vcnTotalCount: 100, // 50% → FAIL
    };
    const events: TelemetryEvent[] = [makeCommandSent('VCN-001', 1, 1.0)]; // PASS
    const result = assertParity(events, runtimeMetrics, 10);

    expect(result.status).toBe('FAIL');
    expect(result.vcns_failed).toBe(50);
  });

  // -------------------------------------------------------------------------
  // 5. Event ordering — streaming sees events one at a time
  // -------------------------------------------------------------------------

  it('ORDERING: shuffled event order does not change either path', () => {
    const base: TelemetryEvent[] = [
      makeCommandSent('VCN-001', 1, 30),
      makeMeterSample('VCN-002', 2, 5),
      makeCommandSent('VCN-002', 3, 5),
      makeCommandSent('VCN-003', 4, 80),
      makeMeterSample('VCN-001', 5, 29),
      makeCommandSent('VCN-001', 6, 12),
    ];
    const shuffled = [base[3], base[0], base[5], base[1], base[4], base[2]];

    const inOrder = assertParity(base, { vcnSuccessCount: 3, vcnTotalCount: 3 }, 25);
    const outOfOrder = assertParity(shuffled, { vcnSuccessCount: 3, vcnTotalCount: 3 }, 25);

    expect(outOfOrder).toStrictEqual(inOrder);
    expect(inOrder.safety_envelope_violations).toBe(2); // 30 and 80 exceed 25
  });

  // -------------------------------------------------------------------------
  // 6. F153 — the asymmetry is gone: one way in, both paths
  // -------------------------------------------------------------------------

  it('F153: computePlatformHealth has no scenario fallback — both paths take runtimeMetrics directly', () => {
    // Until F153, `computePlatformHealth(events, scenario, ...)` read
    // `scenario._runtimeMetrics` and the accumulator had no scenario argument
    // at all. That was the one way a caller could get two different answers
    // from "the same" inputs: a real vcn_success_rate from sync, n/a from
    // streaming, decided by telemetry file size. The fallback was removed
    // rather than copied into the factory.
    const events: TelemetryEvent[] = [makeCommandSent('VCN-001', 1, 4.0)];
    const runtimeMetrics = {
      schedulerDriftMs: [1.0, 2.0],
      vcnSuccessCount: 10,
      vcnTotalCount: 10,
    };

    // The orchestrator resolves the metrics and hands the SAME object to both.
    assertParity(events, runtimeMetrics, 50);

    const sync = computePlatformHealth(events, runtimeMetrics, 50);
    expect(sync.vcn_success_rate).toBe(100);
    expect(sync.scheduler_tick_drift_p99_ms).toBe(2.0);
  });

  it('F153: a scenario-shaped object is no longer a back door into the sync path', () => {
    // Regression guard. If someone reinstates the fallback, this starts
    // reporting 100 and the streaming path still reports undefined.
    const events: TelemetryEvent[] = [makeCommandSent('VCN-001', 1, 4.0)];
    const scenario = {
      _runtimeMetrics: { vcnSuccessCount: 10, vcnTotalCount: 10 },
    } as unknown as Record<string, unknown>;

    const sync = computePlatformHealth(events, scenario, 50);
    expect(sync.vcn_success_rate).toBeUndefined();

    const acc = createPlatformHealthAccumulator(scenario, 50);
    for (const e of events) acc.streamingAccumulate(e);
    // Same nothing from both sides — which is the point.
    expect(acc.finalize().vcn_success_rate).toBeUndefined();
  });
});
