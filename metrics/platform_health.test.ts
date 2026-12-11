// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { computePlatformHealth, createPlatformHealthAccumulator } from './platform_health.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCommandSent(
  vcnId: string,
  targetKw: number,
  logicalS = 0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { target_kw: targetKw },
  };
}

function makeRuntimeMetrics(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schedulerDriftMs: [1, 2, 3, 4, 5],
    rssBytes: [100 * 1024 * 1024, 200 * 1024 * 1024],
    eventLoopLagMs: [5, 10, 15, 20, 25],
    vcnSuccessCount: 10,
    vcnTotalCount: 10,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('computePlatformHealth', () => {
  describe('empty input', () => {
    it('returns n/a when events array is empty and no runtimeMetrics', () => {
      const result = computePlatformHealth([]);
      expect(result.status).toBe('n/a');
    });

    it('returns n/a when events have no relevant events and no runtimeMetrics', () => {
      const events: TelemetryEvent[] = [
        {
          event_type: 'session.start',
          vcn_id: 'vcn_1',
          ts: { logical_s: 0 },
          payload: {},
        },
      ];
      const result = computePlatformHealth(events);
      expect(result.status).toBe('n/a');
    });
  });

  describe('timing fidelity (6.1)', () => {
    it('computes p99 from runtimeMetrics.schedulerDriftMs', () => {
      // 100 values, p99 should be ~99
      const driftMs = Array.from({ length: 100 }, (_, i) => i + 1);
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: driftMs });
      const result = computePlatformHealth([], runtimeMetrics);
      // p99 of [1..100] = 99
      expect(result.timing_fidelity_p99_ms).toBe(99);
    });

    it('returns PASS when timing p99 < 5ms', () => {
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: [1, 2, 3, 4] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.timing_fidelity_p99_ms).toBeLessThan(5);
      expect(result.status).not.toBe('FAIL');
    });

    it('returns WARN when timing p99 >= 5ms and < 10ms', () => {
      // 10 values [1,1,1,1,1,1,1,1,1,7] — p99 uses nearest-rank ceil(10*99/100)-1 = index 9 = 7
      const driftMs = [1, 1, 1, 1, 1, 1, 1, 1, 1, 7];
      const runtimeMetrics = makeRuntimeMetrics({
        schedulerDriftMs: driftMs,
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.timing_fidelity_p99_ms).toBeGreaterThanOrEqual(5);
      expect(result.timing_fidelity_p99_ms).toBeLessThan(10);
      expect(result.status).toBe('WARN');
    });

    it('returns FAIL when timing p99 >= 10ms', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        schedulerDriftMs: [15, 20, 25],
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.timing_fidelity_p99_ms).toBeGreaterThanOrEqual(10);
      expect(result.status).toBe('FAIL');
    });
  });

  describe('RSS peak (6.2)', () => {
    it('computes peak RSS in MB from runtimeMetrics.rssBytes', () => {
      const rssBytes = [128 * 1024 * 1024, 256 * 1024 * 1024, 200 * 1024 * 1024];
      const runtimeMetrics = makeRuntimeMetrics({ rssBytes });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.rss_peak_mb).toBe(256);
    });

    it('returns PASS when RSS peak < 512MB', () => {
      const runtimeMetrics = makeRuntimeMetrics({ rssBytes: [256 * 1024 * 1024] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.rss_peak_mb).toBeLessThan(512);
    });
  });

  describe('event loop lag (6.3)', () => {
    it('computes p99 from runtimeMetrics.eventLoopLagMs', () => {
      const lagMs = Array.from({ length: 100 }, (_, i) => i + 1);
      const runtimeMetrics = makeRuntimeMetrics({ eventLoopLagMs: lagMs });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.event_loop_lag_p99_ms).toBe(99);
    });

    it('returns PASS when event loop lag p99 < 50ms', () => {
      const runtimeMetrics = makeRuntimeMetrics({ eventLoopLagMs: [10, 20, 30] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.event_loop_lag_p99_ms).toBeLessThan(50);
    });

    it('returns WARN when event loop lag p99 >= 50ms and < 100ms', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        schedulerDriftMs: [1],
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [75],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.event_loop_lag_p99_ms).toBeGreaterThanOrEqual(50);
      expect(result.event_loop_lag_p99_ms).toBeLessThan(100);
      expect(result.status).toBe('WARN');
    });
  });

  describe('VCN success rate', () => {
    it('computes 90% from vcnSuccessCount=45, vcnTotalCount=50', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        vcnSuccessCount: 45,
        vcnTotalCount: 50,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.vcn_success_rate).toBe(90);
    });

    it('computes 100% when all VCNs succeed', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.vcn_success_rate).toBe(100);
    });

    it('returns FAIL when VCN success rate < 95%', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        schedulerDriftMs: [1],
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 90,
        vcnTotalCount: 100,
      });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.vcn_success_rate).toBe(90);
      expect(result.status).toBe('FAIL');
    });
  });

  describe('safety envelope violations (6.5)', () => {
    it('returns 0 violations when all commands are within site cap', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 50, 0),
        makeCommandSent('vcn_1', 80, 1),
        makeCommandSent('vcn_1', 100, 2),
      ];
      const result = computePlatformHealth(events, undefined, 100);
      expect(result.safety_envelope_violations).toBe(0);
      expect(result.status).not.toBe('FAIL');
    });

    it('counts commands that exceed site cap', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 50, 0),
        makeCommandSent('vcn_1', 110, 1), // VIOLATION: 110 > 100
        makeCommandSent('vcn_1', 120, 2), // VIOLATION: 120 > 100
      ];
      const result = computePlatformHealth(events, undefined, 100);
      expect(result.safety_envelope_violations).toBe(2);
    });

    it('returns FAIL when safety envelope violations > 0', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 110, 1), // VIOLATION
      ];
      const result = computePlatformHealth(events, undefined, 100);
      expect(result.safety_envelope_violations).toBeGreaterThan(0);
      expect(result.status).toBe('FAIL');
    });

    it('omits the count entirely when siteCapKw is not provided (F022)', () => {
      const runtimeMetrics = makeRuntimeMetrics();
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 9999, 0),
      ];
      const result = computePlatformHealth(events, runtimeMetrics);
      // This assertion used to be `toBe(0)`, which encoded the bug: with no cap
      // the check never runs, yet the scorecard published "0 violations" for a
      // command 99x over any plausible cap, and the category passed. Absent is
      // honest; zero is a claim. Same false-clean shape as F130.
      expect(result.safety_envelope_violations).toBeUndefined();
    });

    it('sync and streaming agree on omitting vs reporting the count (F022)', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 110, 0),
        makeCommandSent('vcn_2', 50, 1),
      ];
      for (const cap of [100, undefined]) {
        const sync = computePlatformHealth(events, makeRuntimeMetrics(), cap);
        const acc = createPlatformHealthAccumulator(makeRuntimeMetrics(), cap);
        for (const e of events) acc.streamingAccumulate(e);
        const streamed = acc.finalize();
        expect(streamed.safety_envelope_violations).toBe(sync.safety_envelope_violations);
      }
    });

    it('counts violations across multiple VCNs', () => {
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 110, 0), // VIOLATION
        makeCommandSent('vcn_2', 150, 0), // VIOLATION
        makeCommandSent('vcn_3', 50, 0),  // OK
      ];
      const result = computePlatformHealth(events, undefined, 100);
      expect(result.safety_envelope_violations).toBe(2);
    });

    it('ignores non-command events — only dispatch.command_sent counts toward violations', () => {
      const events: TelemetryEvent[] = [
        // Non-command event with target_kw=9999 — far above cap — to prove value is IGNORED
        // for non-dispatch.command_sent events (filter is event-type-based, not value-based)
        {
          event_type: 'meter_sample',
          vcn_id: 'vcn_1',
          ts: { logical_s: 0 },
          payload: { target_kw: 9999 },
        } as TelemetryEvent,
        // Two dispatch.command_sent events both within the 100 kW cap
        makeCommandSent('vcn_1', 50, 1),
        makeCommandSent('vcn_2', 80, 2),
      ];
      const result = computePlatformHealth(events, undefined, 100);
      expect(result.safety_envelope_violations).toBe(0);
    });
  });

  describe('runtimeMetrics arrives one way only (F153)', () => {
    // This block used to assert the opposite: that a `scenario._runtimeMetrics`
    // fallback worked. It was removed because `createPlatformHealthAccumulator`
    // had no such fallback, so the two scorer paths disagreed on the same run.
    it('reads the explicit argument', () => {
      const result = computePlatformHealth(
        [],
        makeRuntimeMetrics({ vcnSuccessCount: 45, vcnTotalCount: 50 }),
      );
      expect(result.vcn_success_rate).toBe(90);
    });

    it('ignores a scenario-shaped object handed in that slot', () => {
      const scenario = {
        _runtimeMetrics: makeRuntimeMetrics({ vcnSuccessCount: 45, vcnTotalCount: 50 }),
      } as unknown as Record<string, unknown>;
      const result = computePlatformHealth([], scenario);
      expect(result.vcn_success_rate).toBeUndefined();
    });
  });

  describe('overall status', () => {
    it('returns PASS when all metrics are within thresholds', () => {
      const runtimeMetrics = makeRuntimeMetrics({
        schedulerDriftMs: [1, 2, 3],
        rssBytes: [128 * 1024 * 1024],
        eventLoopLagMs: [5, 10],
        vcnSuccessCount: 100,
        vcnTotalCount: 100,
      });
      const events: TelemetryEvent[] = [
        makeCommandSent('vcn_1', 50, 0),
      ];
      const result = computePlatformHealth(events, runtimeMetrics, 100);
      expect(result.status).toBe('PASS');
    });
  });

  // -------------------------------------------------------------------------
  // Scheduler tick drift — the only timing verdict driver
  // -------------------------------------------------------------------------

  describe('scheduler tick drift', () => {
    it('exposes scheduler_tick_drift_p99_ms from rm.schedulerDriftMs', () => {
      const driftMs = Array.from({ length: 100 }, (_, i) => i + 1);
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: driftMs });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.scheduler_tick_drift_p99_ms).toBe(99);
    });

    it('timing_fidelity_p99_ms is the back-compat alias of scheduler_tick_drift_p99_ms', () => {
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: [2, 3, 1] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.timing_fidelity_p99_ms).toBe(result.scheduler_tick_drift_p99_ms);
      expect(result.timing_fidelity_p99_ms).toBeLessThan(5);
    });

    it('scheduler_tick_drift_p99_ms and timing_fidelity_p99_ms are undefined when schedulerDriftMs missing/empty', () => {
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: [] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect(result.scheduler_tick_drift_p99_ms).toBeUndefined();
      expect(result.timing_fidelity_p99_ms).toBeUndefined();
    });

    it('handler_dispatch_latency_p99_ms is not exposed (removed — enrollment latency at scale)', () => {
      const runtimeMetrics = makeRuntimeMetrics({ schedulerDriftMs: [1, 2, 3] });
      const result = computePlatformHealth([], runtimeMetrics);
      expect((result as Record<string, unknown>)['handler_dispatch_latency_p99_ms']).toBeUndefined();
    });

    it('verdict thresholds: PASS<5ms, WARN<10ms, FAIL>=10ms', () => {
      const passRm = makeRuntimeMetrics({
        schedulerDriftMs: [1, 2, 3, 4],
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      expect(computePlatformHealth([], passRm).status).toBe('PASS');

      const warnDrift = [1, 1, 1, 1, 1, 1, 1, 1, 1, 7];
      const warnRm = makeRuntimeMetrics({
        schedulerDriftMs: warnDrift,
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      expect(computePlatformHealth([], warnRm).status).toBe('WARN');

      const failRm = makeRuntimeMetrics({
        schedulerDriftMs: [15, 20, 25],
        rssBytes: [100 * 1024 * 1024],
        eventLoopLagMs: [1],
        vcnSuccessCount: 10,
        vcnTotalCount: 10,
      });
      expect(computePlatformHealth([], failRm).status).toBe('FAIL');
    });
  });

  // Phase 32: SCORE-06 parity test — sync and streaming return identical diagnostic fields
  describe('Phase 32 SCORE-06 diagnostic parity', () => {
    it('sync and streaming return identical scheduler/eventLoop p50, max, spikes for same runtimeMetrics', () => {
      const rm = makeRuntimeMetrics({
        schedulerDriftMs: [1, 5, 12, 3, 15, 8],
        eventLoopLagMs: [10, 30, 5, 40],
      });

      const syncResult = computePlatformHealth([], rm);

      const acc = createPlatformHealthAccumulator(rm);
      const streamResult = acc.finalize();

      // p50 of sorted schedulerDriftMs [1, 3, 5, 8, 12, 15]:
      //   ceil(6 * 50 / 100) - 1 = ceil(3) - 1 = 2 → index 2 → value 5
      expect(syncResult.scheduler_tick_drift_p50_ms).toBe(streamResult.scheduler_tick_drift_p50_ms);

      // drift_events_over_10ms: values > 10 are [12, 15] → count 2
      expect(syncResult.drift_events_over_10ms).toBe(streamResult.drift_events_over_10ms);

      // p50 of sorted eventLoopLagMs [5, 10, 30, 40]:
      //   ceil(4 * 50 / 100) - 1 = ceil(2) - 1 = 1 → index 1 → value 10
      expect(syncResult.event_loop_lag_p50_ms).toBe(streamResult.event_loop_lag_p50_ms);

      // lag_events_over_25ms: values > 25 are [30, 40] → count 2
      expect(syncResult.lag_events_over_25ms).toBe(streamResult.lag_events_over_25ms);

      // All four must be defined (non-undefined)
      expect(syncResult.scheduler_tick_drift_p50_ms).toBeDefined();
      expect(syncResult.drift_events_over_10ms).toBeDefined();
      expect(syncResult.event_loop_lag_p50_ms).toBeDefined();
      expect(syncResult.lag_events_over_25ms).toBeDefined();
    });

    it('streaming accumulator counts dispatch.command_sent violations', () => {
      const rm = makeRuntimeMetrics();
      const acc = createPlatformHealthAccumulator(rm, 100);

      acc.streamingAccumulate(makeCommandSent('vcn_1', 110, 0)); // violation: 110 > 100
      acc.streamingAccumulate(makeCommandSent('vcn_2', 150, 1)); // violation: 150 > 100
      acc.streamingAccumulate(makeCommandSent('vcn_3', 80, 2));  // ok

      const result = acc.finalize();
      expect(result.safety_envelope_violations).toBe(2);
      expect(result.status).toBe('FAIL');
    });
  });
});
