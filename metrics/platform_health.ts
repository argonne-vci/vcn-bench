// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { TelemetryEvent, PlatformHealthResult, CategoryStatus } from './types.js';
import { percentile, worstStatus } from './types.js';

// ---------------------------------------------------------------------------
// Threshold bands (F043)
//
// Written out twice — once in the streaming accumulator, once in
// `computePlatformHealth` — as bare literals on both sides. One definition
// each, both paths call it, matching `reliability.ts`'s helper pattern.
//
// Values are intentionally unchanged from the pre-split implementation so
// historical scoring is preserved.
// ---------------------------------------------------------------------------

/** Scheduler tick drift p99: < 5 ms PASS, < 10 ms WARN, else FAIL. */
function schedulerDriftStatus(p99Ms: number): CategoryStatus {
  if (p99Ms < 5) return 'PASS';
  if (p99Ms < 10) return 'WARN';
  return 'FAIL';
}

/** RSS peak: < 512 MB PASS, < 1024 MB WARN, else FAIL. */
function rssPeakStatus(mb: number): CategoryStatus {
  if (mb < 512) return 'PASS';
  if (mb < 1024) return 'WARN';
  return 'FAIL';
}

/** Event loop lag p99: < 50 ms PASS, < 100 ms WARN, else FAIL. */
function eventLoopLagStatus(p99Ms: number): CategoryStatus {
  if (p99Ms < 50) return 'PASS';
  if (p99Ms < 100) return 'WARN';
  return 'FAIL';
}

/** VCN success rate: >= 99% PASS, >= 95% WARN, else FAIL. */
function vcnSuccessRateStatus(pct: number): CategoryStatus {
  if (pct >= 99) return 'PASS';
  if (pct >= 95) return 'WARN';
  return 'FAIL';
}

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

export interface PlatformHealthStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  finalize(): PlatformHealthResult;
}

/**
 * Factory that creates a streaming accumulator for Category 6 (Platform Health).
 * runtimeMetrics is captured at construction time (passed from score.worker arg file).
 * Only safety envelope violations are extracted from the event stream.
 * All other metrics come from runtimeMetrics — mirroring computePlatformHealth().
 */
export function createPlatformHealthAccumulator(
  runtimeMetrics?: Record<string, unknown>,
  siteCapKw?: number,
): PlatformHealthStreamAccumulator {
  let safetyViolations = 0;
  let commandEventsSeen = 0;

  return {
    streamingAccumulate(e: TelemetryEvent) {
      if (e.event_type === 'dispatch.command_sent') {
        commandEventsSeen++;
        if (siteCapKw === undefined) return;
        const targetKw = e.payload.target_kw as number | undefined;
        if (typeof targetKw === 'number' && targetKw > siteCapKw) {
          safetyViolations++;
        }
      }
    },

    finalize(): PlatformHealthResult {
      // Mirror the runtimeMetrics resolution from computePlatformHealth
      const rm: Record<string, unknown> = runtimeMetrics ?? {};

      // 6.1 Scheduler tick drift
      let schedulerTickDriftP99Ms: number | undefined;
      let schedulerTickDriftP50Ms: number | undefined;
      let schedulerTickDriftMaxMs: number | undefined;
      let driftEventsOver10Ms: number | undefined;
      const schedulerDriftMs = rm['schedulerDriftMs'];
      if (Array.isArray(schedulerDriftMs) && schedulerDriftMs.length > 0) {
        const sorted = [...(schedulerDriftMs as number[])].sort((a, b) => a - b);
        schedulerTickDriftP99Ms = percentile(sorted, 99);
        // Phase 32: SCORE-06 diagnostics
        schedulerTickDriftP50Ms = percentile(sorted, 50);
        schedulerTickDriftMaxMs = sorted[sorted.length - 1];
        driftEventsOver10Ms = sorted.filter(v => v > 10).length;
      }

      // Back-compat alias
      const timingFidelityP99Ms = schedulerTickDriftP99Ms;

      // 6.2 RSS peak
      // Accepts two shapes:
      //   raw byte array (CLI path):      rm['rssBytes'] = number[]
      //   getSummary() object (bridge):   rm['rss_mb'] = { avg, max }
      let rssPeakMb: number | undefined;
      let rssAvgMb: number | undefined;
      let rssAtEndMb: number | undefined;
      const rssBytes = rm['rssBytes'];
      const rssMbSummary = rm['rss_mb'] as { avg?: number; max?: number } | undefined;
      if (Array.isArray(rssBytes) && rssBytes.length > 0) {
        const maxBytes = Math.max(...(rssBytes as number[]));
        rssPeakMb = maxBytes / (1024 * 1024);
        rssAvgMb = (rssBytes as number[]).reduce((a, b) => a + b, 0) / rssBytes.length / (1024 * 1024);
        rssAtEndMb = (rssBytes as number[])[(rssBytes as number[]).length - 1] / (1024 * 1024);
      } else if (rssMbSummary && typeof rssMbSummary.max === 'number') {
        rssPeakMb = rssMbSummary.max;
        if (typeof rssMbSummary.avg === 'number') rssAvgMb = rssMbSummary.avg;
      }

      // 6.3 Event loop lag
      // Accepts two shapes:
      //   raw ms array (CLI path):        rm['eventLoopLagMs'] = number[]
      //   getSummary() object (bridge):   rm['event_loop_lag_ms'] = { avg, max, p95 }
      let eventLoopLagP99Ms: number | undefined;
      let eventLoopLagP50Ms: number | undefined;
      let eventLoopLagMaxMs: number | undefined;
      let lagEventsOver25Ms: number | undefined;
      const eventLoopLagMs = rm['eventLoopLagMs'];
      const lagSummary = rm['event_loop_lag_ms'] as { avg?: number; max?: number; p95?: number } | undefined;
      if (Array.isArray(eventLoopLagMs) && eventLoopLagMs.length > 0) {
        const sorted = [...(eventLoopLagMs as number[])].sort((a, b) => a - b);
        eventLoopLagP99Ms = percentile(sorted, 99);
        eventLoopLagP50Ms = percentile(sorted, 50);
        eventLoopLagMaxMs = sorted[sorted.length - 1];
        lagEventsOver25Ms = sorted.filter(v => v > 25).length;
      } else if (lagSummary && typeof lagSummary.p95 === 'number') {
        // p95 is the closest available percentile from getSummary(); use as P99 proxy
        eventLoopLagP99Ms = lagSummary.p95;
        if (typeof lagSummary.max === 'number') eventLoopLagMaxMs = lagSummary.max;
      }

      // 6.4 VCN success rate
      let vcnSuccessRate: number | undefined;
      let vcnsTotal: number | undefined;
      let vcnsFailed: number | undefined;
      const vcnSuccessCount = rm['vcnSuccessCount'];
      const vcnTotalCount = rm['vcnTotalCount'];
      if (
        typeof vcnSuccessCount === 'number' &&
        typeof vcnTotalCount === 'number' &&
        vcnTotalCount > 0
      ) {
        vcnSuccessRate = (vcnSuccessCount / vcnTotalCount) * 100;
        // Phase 32: SCORE-06 diagnostics
        vcnsTotal = vcnTotalCount;
        vcnsFailed = vcnTotalCount - vcnSuccessCount;
      } else if (typeof vcnTotalCount === 'number') {
        // Phase 32: expose total even when success count missing
        vcnsTotal = vcnTotalCount;
      }

      // Check hasData
      const hasData =
        schedulerTickDriftP99Ms !== undefined ||
        rssPeakMb !== undefined ||
        eventLoopLagP99Ms !== undefined ||
        vcnSuccessRate !== undefined ||
        commandEventsSeen > 0;

      if (!hasData) {
        return { status: 'n/a' };
      }

      // Threshold verdicts
      const verdicts: CategoryStatus[] = [];

      const safetyMeasured = siteCapKw !== undefined && commandEventsSeen > 0;
      // Safety violations: measured only when siteCapKw is known
      if (safetyMeasured) {
        if (safetyViolations > 0) {
          verdicts.push('FAIL');
        } else {
          verdicts.push('PASS');
        }
      }

      // Scheduler tick drift
      if (schedulerTickDriftP99Ms !== undefined) {
        verdicts.push(schedulerDriftStatus(schedulerTickDriftP99Ms));
      }

      // RSS peak
      if (rssPeakMb !== undefined) verdicts.push(rssPeakStatus(rssPeakMb));

      // Event loop lag
      if (eventLoopLagP99Ms !== undefined) verdicts.push(eventLoopLagStatus(eventLoopLagP99Ms));

      // VCN success rate
      if (vcnSuccessRate !== undefined) verdicts.push(vcnSuccessRateStatus(vcnSuccessRate));

      const status = worstStatus(verdicts);

      return {
        status,
        timing_fidelity_p99_ms: timingFidelityP99Ms,
        scheduler_tick_drift_p99_ms: schedulerTickDriftP99Ms,
        rss_peak_mb: rssPeakMb,
        event_loop_lag_p99_ms: eventLoopLagP99Ms,
        vcn_success_rate: vcnSuccessRate,
        // undefined, not 0, when unmeasured (F022). The verdict above is
        // already gated on siteCapKw, but the COUNT was emitted regardless — so a
        // run scored without a cap published "0 violations" and a PASS for a check
        // that never ran. Same false-clean shape as F130. Absent is honest; zero
        // is a claim.
        safety_envelope_violations: safetyMeasured ? safetyViolations : undefined,
        // Phase 32: SCORE-06 diagnostics
        scheduler_tick_drift_p50_ms: schedulerTickDriftP50Ms,
        scheduler_tick_drift_max_ms: schedulerTickDriftMaxMs,
        drift_events_over_10ms: driftEventsOver10Ms,
        event_loop_lag_p50_ms: eventLoopLagP50Ms,
        event_loop_lag_max_ms: eventLoopLagMaxMs,
        lag_events_over_25ms: lagEventsOver25Ms,
        rss_avg_mb: rssAvgMb,
        rss_at_end_mb: rssAtEndMb,
        vcns_total: vcnsTotal,
        vcns_failed: vcnsFailed,
      };
    },
  };
}

/**
 * Category 6 — Platform Health
 *
 * Computes:
 *   6.1 Timing fidelity (p99 scheduler drift ms) — part of METR-15
 *   6.2 RSS peak (MB) — part of METR-15
 *   6.3 Event loop lag (p99 ms) — part of METR-15
 *   6.4 VCN success rate — part of METR-15
 *   6.5 Safety envelope violations — METR-15 (hard FAIL trigger)
 *
 * Reads metrics from the optional runtimeMetrics parameter.
 *
 * F153: this used to also accept a `scenario` and fall back to
 * `scenario._runtimeMetrics`. `createPlatformHealthAccumulator` never had that
 * parameter, so a caller that used the fallback got a real `vcn_success_rate`
 * from this path and `n/a` from the streaming path — the same run scored two
 * ways depending on telemetry file size. The fallback is gone rather than
 * copied: one way in, and the orchestrator resolves it for both paths.
 */
export function computePlatformHealth(
  events: TelemetryEvent[],
  runtimeMetrics?: Record<string, unknown>,
  siteCapKw?: number,
): PlatformHealthResult {
  const rm: Record<string, unknown> = runtimeMetrics ?? {};

  // ---------------------------------------------------------------------------
  // 6.5 Safety envelope violations
  // Count dispatch.command_sent events where target_kw exceeds site_cap_kw.
  // Measured only when siteCapKw is known — the CSMS must never command above
  // the site's contracted power cap. Should always be 0 on a well-behaved CSMS.
  // ---------------------------------------------------------------------------
  let safetyViolations = 0;
  const commandEvents = events.filter((e) => e.event_type === 'dispatch.command_sent');

  if (siteCapKw !== undefined) {
    for (const e of commandEvents) {
      const targetKw = e.payload.target_kw as number | undefined;
      if (typeof targetKw === 'number' && targetKw > siteCapKw) {
        safetyViolations++;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 6.1 Timing fidelity — split into two INDEPENDENT metrics (Phase 14-02).
  //   - scheduler_tick_drift_p99_ms: real wall-clock tick drift from the
  //     DeterministicScheduler's tick loop (sole verdict driver).
  //   - handler_dispatch_latency_p99_ms: per-event handler dispatch latency
  //     (informational only — does NOT drive the platform_health verdict).
  //   - timing_fidelity_p99_ms: back-compat alias = scheduler_tick_drift_p99_ms.
  //
  // The previous implementation conflated the two: when schedulerDriftMs was
  // empty the field silently fell back to handler latency, producing headline
  // values in the 13-second range that were labeled as "scheduler tick drift".
  // The alias is intentionally left undefined when schedulerDriftMs is empty
  // (rather than substituting handler latency) so stored runs that lack the
  // new collector render `—` instead of the wrong value.
  // ---------------------------------------------------------------------------
  let schedulerTickDriftP99Ms: number | undefined;
  let schedulerTickDriftP50Ms: number | undefined;
  let schedulerTickDriftMaxMs: number | undefined;
  let driftEventsOver10Ms: number | undefined;
  const schedulerDriftMs = rm['schedulerDriftMs'];
  if (Array.isArray(schedulerDriftMs) && schedulerDriftMs.length > 0) {
    const sorted = [...(schedulerDriftMs as number[])].sort((a, b) => a - b);
    schedulerTickDriftP99Ms = percentile(sorted, 99);
    // Phase 32: SCORE-06 diagnostics
    schedulerTickDriftP50Ms = percentile(sorted, 50);
    schedulerTickDriftMaxMs = sorted[sorted.length - 1];
    driftEventsOver10Ms = sorted.filter(v => v > 10).length;
  }

  // handler_dispatch_latency_p99_ms previously computed here from
  // runtime.event_executed error_ms. At 1000 VCNs the p99 reaches 385s —
  // a CSMS StartTransaction throughput ceiling, not a platform health signal.
  // Removed from output; scheduler_tick_drift_p99_ms remains the timing verdict.

  // Back-compat alias for scheduler tick drift (unchanged).
  const timingFidelityP99Ms = schedulerTickDriftP99Ms;

  // ---------------------------------------------------------------------------
  // 6.2 RSS peak — max of rssBytes / (1024 * 1024)
  // Accepts two shapes:
  //   raw byte array (CLI path):      rm['rssBytes'] = number[]
  //   getSummary() object (bridge):   rm['rss_mb'] = { avg, max }
  // ---------------------------------------------------------------------------
  let rssPeakMb: number | undefined;
  let rssAvgMb: number | undefined;
  let rssAtEndMb: number | undefined;
  const rssBytes = rm['rssBytes'];
  const rssMbSummary = rm['rss_mb'] as { avg?: number; max?: number } | undefined;
  if (Array.isArray(rssBytes) && rssBytes.length > 0) {
    const maxBytes = Math.max(...(rssBytes as number[]));
    rssPeakMb = maxBytes / (1024 * 1024);
    rssAvgMb = (rssBytes as number[]).reduce((a, b) => a + b, 0) / rssBytes.length / (1024 * 1024);
    rssAtEndMb = (rssBytes as number[])[(rssBytes as number[]).length - 1] / (1024 * 1024);
  } else if (rssMbSummary && typeof rssMbSummary.max === 'number') {
    rssPeakMb = rssMbSummary.max;
    if (typeof rssMbSummary.avg === 'number') rssAvgMb = rssMbSummary.avg;
  }

  // ---------------------------------------------------------------------------
  // 6.3 Event loop lag — p99 of eventLoopLagMs
  // Accepts two shapes:
  //   raw ms array (CLI path):        rm['eventLoopLagMs'] = number[]
  //   getSummary() object (bridge):   rm['event_loop_lag_ms'] = { avg, max, p95 }
  // ---------------------------------------------------------------------------
  let eventLoopLagP99Ms: number | undefined;
  let eventLoopLagP50Ms: number | undefined;
  let eventLoopLagMaxMs: number | undefined;
  let lagEventsOver25Ms: number | undefined;
  const eventLoopLagMs = rm['eventLoopLagMs'];
  const lagSummary = rm['event_loop_lag_ms'] as { avg?: number; max?: number; p95?: number } | undefined;
  if (Array.isArray(eventLoopLagMs) && eventLoopLagMs.length > 0) {
    const sorted = [...(eventLoopLagMs as number[])].sort((a, b) => a - b);
    eventLoopLagP99Ms = percentile(sorted, 99);
    eventLoopLagP50Ms = percentile(sorted, 50);
    eventLoopLagMaxMs = sorted[sorted.length - 1];
    lagEventsOver25Ms = sorted.filter(v => v > 25).length;
  } else if (lagSummary && typeof lagSummary.p95 === 'number') {
    // p95 is the closest available percentile from getSummary(); use as P99 proxy
    eventLoopLagP99Ms = lagSummary.p95;
    if (typeof lagSummary.max === 'number') eventLoopLagMaxMs = lagSummary.max;
  }

  // ---------------------------------------------------------------------------
  // 6.4 VCN success rate
  // ---------------------------------------------------------------------------
  let vcnSuccessRate: number | undefined;
  let vcnsTotal: number | undefined;
  let vcnsFailed: number | undefined;
  const vcnSuccessCount = rm['vcnSuccessCount'];
  const vcnTotalCount = rm['vcnTotalCount'];
  if (
    typeof vcnSuccessCount === 'number' &&
    typeof vcnTotalCount === 'number' &&
    vcnTotalCount > 0
  ) {
    vcnSuccessRate = (vcnSuccessCount / vcnTotalCount) * 100;
    // Phase 32: SCORE-06 diagnostics
    vcnsTotal = vcnTotalCount;
    vcnsFailed = vcnTotalCount - vcnSuccessCount;
  } else if (typeof vcnTotalCount === 'number') {
    vcnsTotal = vcnTotalCount;
  }

  // ---------------------------------------------------------------------------
  // Check if we have any data at all
  // ---------------------------------------------------------------------------
  const hasData =
    schedulerTickDriftP99Ms !== undefined ||
    rssPeakMb !== undefined ||
    eventLoopLagP99Ms !== undefined ||
    vcnSuccessRate !== undefined ||
    commandEvents.length > 0;

  if (!hasData) {
    return { status: 'n/a' };
  }

  // ---------------------------------------------------------------------------
  // Threshold verdicts
  // ---------------------------------------------------------------------------
  const verdicts: CategoryStatus[] = [];

  const safetyMeasured = siteCapKw !== undefined && commandEvents.length > 0;
  // Safety violations: measured only when siteCapKw is known
  if (safetyMeasured) {
    if (safetyViolations > 0) {
      verdicts.push('FAIL');
    } else {
      verdicts.push('PASS');
    }
  }

  // Scheduler tick drift. handler_dispatch_latency_p99_ms is informational
  // only and does NOT contribute a verdict.
  if (schedulerTickDriftP99Ms !== undefined) {
    verdicts.push(schedulerDriftStatus(schedulerTickDriftP99Ms));
  }

  // RSS peak
  if (rssPeakMb !== undefined) verdicts.push(rssPeakStatus(rssPeakMb));

  // Event loop lag
  if (eventLoopLagP99Ms !== undefined) verdicts.push(eventLoopLagStatus(eventLoopLagP99Ms));

  // VCN success rate
  if (vcnSuccessRate !== undefined) verdicts.push(vcnSuccessRateStatus(vcnSuccessRate));

  const status = worstStatus(verdicts);

  return {
    status,
    timing_fidelity_p99_ms: timingFidelityP99Ms, // back-compat alias
    scheduler_tick_drift_p99_ms: schedulerTickDriftP99Ms,
    rss_peak_mb: rssPeakMb,
    event_loop_lag_p99_ms: eventLoopLagP99Ms,
    vcn_success_rate: vcnSuccessRate,
    // undefined, not 0, when unmeasured (F022). The verdict above is
    // already gated on siteCapKw, but the COUNT was emitted regardless — so a
    // run scored without a cap published "0 violations" and a PASS for a check
    // that never ran. Same false-clean shape as F130. Absent is honest; zero
    // is a claim.
    safety_envelope_violations: safetyMeasured ? safetyViolations : undefined,
    // Phase 32: SCORE-06 diagnostics
    scheduler_tick_drift_p50_ms: schedulerTickDriftP50Ms,
    scheduler_tick_drift_max_ms: schedulerTickDriftMaxMs,
    drift_events_over_10ms: driftEventsOver10Ms,
    event_loop_lag_p50_ms: eventLoopLagP50Ms,
    event_loop_lag_max_ms: eventLoopLagMaxMs,
    lag_events_over_25ms: lagEventsOver25Ms,
    rss_avg_mb: rssAvgMb,
    rss_at_end_mb: rssAtEndMb,
    vcns_total: vcnsTotal,
    vcns_failed: vcnsFailed,
  };
}
