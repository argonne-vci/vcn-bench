// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * compare-builders.ts — Plan 14-03 (Phase 14, Run Comparison)
 *
 * Pure, framework-agnostic helpers that power the run-comparison UI:
 *   - buildRunSeries(run, events)        → per-run aggregated PowerChartPoint[]
 *                                          with timestamps relativized to
 *                                          fractional seconds since run start.
 *   - unifyRunSeries(runs, gridStep=1)   → single N-way time grid (per-run
 *                                          carry-forward; absent keys past
 *                                          each run's end so Recharts breaks
 *                                          the line with connectNulls=false).
 *   - normalizePowerSeries(series, n)    → divide actual + setpoint by the
 *                                          run's OWN vcnCount (D-17 / T-14-05).
 *   - detectScenarioMismatch(runs)       → true only when ≥2 non-null
 *                                          scenarioIds are present AND ≥2
 *                                          distinct values (Pitfall #3 / D-18).
 *
 * Re-exports from metrics/metadata.ts give client consumers a single import
 * path (this file) for everything they need to render comparison UI:
 *   computeDelta, normalizeMetric, isNormalizable, METRIC_METADATA, MetricMetadata.
 *
 * Why these are isolated:
 *   - Pitfall #2 (normalizing a rate by vcnCount) is impossible by construction:
 *     normalizeMetric gates on meta.normalizable.
 *   - Pitfall #3 (scenarioMismatch false-positive on legacy all-null runs) is
 *     fixed in detectScenarioMismatch — UI components never re-derive the rule.
 *   - Pitfall #7 (losing fractional seconds when relativizing) is enforced by
 *     buildRunSeries dividing by 1000 (not flooring).
 *   - Pattern 3 (grid cap at 3600 points for Recharts perf — RESEARCH Q-2) lives
 *     in unifyRunSeries.
 */

import {
  buildMeterChart,
  type PowerChartPoint,
  type TelemetryEvent,
} from "./chart-builders.js";

// ---------------------------------------------------------------------------
// Re-exports from the metrics/metadata source of truth (Plan 14-01).
// Client consumers MUST import from this module — one stable surface for the
// comparison UI; metrics/metadata.ts stays the upstream definition site.
// ---------------------------------------------------------------------------
export {
  METRIC_METADATA,
  computeDelta,
  normalizeMetric,
  isNormalizable,
} from "../../../metrics/metadata.js";
export type { MetricMetadata, DirectionOfGood, MetricCategory } from "../../../metrics/metadata.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A run's chart-ready power series. Timestamps in `points[].t` are FRACTIONAL
 * SECONDS since the run's first telemetry sample (Pitfall #7) — never floored
 * to integers, so 100ms-resolution samples remain distinguishable.
 */
export interface RunSeries {
  runId: string;
  scenarioName: string;
  vcnCount: number;
  scenarioId: string | null;
  points: PowerChartPoint[];
}

/** Minimal Run shape consumed by buildRunSeries — superset of shared/schema.ts Run. */
interface RunMeta {
  id: string;
  scenarioName: string;
  vcnCount: number;
  scenarioId: string | null;
}

/** Minimal shape consumed by detectScenarioMismatch — only scenarioId is read. */
interface RunScenarioFlag {
  scenarioId: string | null;
}

/**
 * A single row in the unified comparison grid. The fixed `t` key is the
 * absolute grid time in seconds; additional keys are `{runId}__metered` and
 * `{runId}__setpoint`. A row OMITS keys for runs that ended before `t`, so
 * Recharts (with connectNulls=false) draws a true break in the line.
 */
export type UnifiedRow = { t: number } & Record<string, number | undefined>;

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Recharts line perf cap — Open Question Q-2 in RESEARCH.md. 3600 grid points
 *  is enough for a 1-hour run at 1Hz, and well within smooth pan/zoom budgets
 *  even with 5 concurrent runs overlaid (≈18k DOM points worst case). */
const MAX_GRID_POINTS = 3600;

/** Event types consumed by buildMeterChart (chart-builders.ts). Anything else
 *  in the events array is ignored. Used both to filter and to short-circuit
 *  buildRunSeries when the array contains no chart-relevant events. */
const METER_CHART_EVENT_TYPES = new Set<string>([
  "control.envelope_received",
  "control.setpoint_received",
  "model.meter_sample",
  "vcn.state_transition",
]);

// ---------------------------------------------------------------------------
// buildRunSeries
// ---------------------------------------------------------------------------

/**
 * Build a per-run aggregated PowerChartPoint[] for a single run, reusing
 * `buildMeterChart` from chart-builders.ts (so per-VCN carry-forward,
 * envelope/setpoint clamping, and state-transition zeroing are exactly the
 * same as the run-detail MeterValues chart — Pattern 2).
 *
 * Returns `null` when the run has no chart-relevant telemetry (so callers can
 * filter empties out of the overlay without rendering a stub).
 *
 * Timestamps are relativized: every `points[i].t` is fractional seconds
 * elapsed since the run's first sample (Pitfall #7 — D-11: t=0 at each run's
 * start; longest run sets the x-extent).
 */
export function buildRunSeries(
  run: RunMeta,
  events: TelemetryEvent[],
): RunSeries | null {
  // Fast path: no events at all → no series.
  if (!events || events.length === 0) return null;

  // Filter by the 4 chart-relevant event types. If none survive, the run has
  // no MeterValues-relevant telemetry and we return null instead of an empty
  // series so callers can skip rendering it entirely.
  const envelopeEvents: TelemetryEvent[] = [];
  const setpointEvents: TelemetryEvent[] = [];
  const meterEvents: TelemetryEvent[] = [];
  const stateEvents: TelemetryEvent[] = [];

  for (const ev of events) {
    const type = ev.event_type;
    if (!type || !METER_CHART_EVENT_TYPES.has(type)) continue;
    if (type === "control.envelope_received") envelopeEvents.push(ev);
    else if (type === "control.setpoint_received") setpointEvents.push(ev);
    else if (type === "model.meter_sample") meterEvents.push(ev);
    else if (type === "vcn.state_transition") stateEvents.push(ev);
  }

  if (
    envelopeEvents.length === 0 &&
    setpointEvents.length === 0 &&
    meterEvents.length === 0 &&
    stateEvents.length === 0
  ) {
    return null;
  }

  // compare.ts single-pass dedup keeps only the LAST envelope per VCN.
  // For 1000-VCN runs, those last envelopes arrive near run end (~t=580s),
  // so envState is empty for the whole visible chart → setpoint = 0.
  // Fallback: synthesize setpoint events from meter_sample.setpoint_kw,
  // which carries the effective commanded target at each sample time.
  // Only triggered when no control.setpoint_received events are present.
  //
  // Guard: only use meter_samples that arrive BEFORE the VCN's leave event.
  // aggregateEffectiveTarget's "sp" handler calls active.add(vcnId), so a
  // synthetic setpoint arriving after a leave would re-activate the VCN and
  // produce phantom setpoint values with zero actual power in the tail.
  const effectiveSetpointEvents: TelemetryEvent[] = (() => {
    if (setpointEvents.length > 0) return setpointEvents;
    // Build per-VCN first-leave timestamp so we can exclude post-leave samples.
    // "finishing" is the state that triggers the leave path in buildMeterChart
    // (to_state !== "active"). "enrolled" also satisfies that condition but
    // occurs at run START before any meter_samples, so we must not use it here.
    const LEAVE_STATES = new Set(["finishing", "idle", "error", "stopped"]);
    const firstLeaveTs = new Map<string, number>();
    for (const ev of stateEvents) {
      const toState = ev.payload?.to_state ?? "";
      if (!LEAVE_STATES.has(toState)) continue;
      const ts = new Date(ev.ts?.iso ?? 0).getTime();
      const vcnId = ev.vcn_id ?? "";
      const existing = firstLeaveTs.get(vcnId);
      if (existing === undefined || ts < existing) firstLeaveTs.set(vcnId, ts);
    }
    return meterEvents
      .filter((ev) => {
        if ((ev.payload?.setpoint_kw ?? 0) <= 0) return false;
        const leave = firstLeaveTs.get(ev.vcn_id ?? "");
        if (leave === undefined) return true;
        return new Date(ev.ts?.iso ?? 0).getTime() < leave;
      })
      .map((ev) => ({
        ...ev,
        event_type: "control.setpoint_received",
        payload: { setpoint_kw: ev.payload!.setpoint_kw },
      }));
  })();

  // When using synthesized setpoints (no control.setpoint_received events),
  // do NOT pass the deduped envelopes: compare.ts keeps only the LAST envelope
  // per VCN, which for 1000-VCN runs arrives at run end (t≈580s). Passing them
  // causes buildMeterChart to re-activate already-finished VCNs via the "env"
  // handler's active.add() call, creating phantom setpoints after power is zero.
  // Synthesized setpoints are pre-clamped (meter_sample.setpoint_kw reflects the
  // effective commanded target), so envelopes provide no additional information.
  const effectiveEnvelopeEvents =
    setpointEvents.length > 0 ? envelopeEvents : [];

  const absolute = buildMeterChart(
    effectiveEnvelopeEvents,
    meterEvents,
    stateEvents,
    effectiveSetpointEvents,
  );

  if (absolute.length === 0) return null;

  // Relativize: t0 is the first sample's absolute timestamp (ms — chart-builders
  // emits ms-resolution buckets). Divide by 1000 to get FRACTIONAL seconds — do
  // NOT floor, or 100ms-resolution samples collapse into a single bucket.
  const t0 = absolute[0].t;
  const points: PowerChartPoint[] = absolute.map((p) => ({
    t: (p.t - t0) / 1000,
    actual: p.actual,
    setpoint: p.setpoint,
  }));

  return {
    runId: run.id,
    scenarioId: run.scenarioId,
    scenarioName: run.scenarioName,
    vcnCount: run.vcnCount,
    points,
  };
}

// ---------------------------------------------------------------------------
// unifyRunSeries
// ---------------------------------------------------------------------------

/**
 * Project N per-run series onto a single shared time grid. Each run contributes
 * two keys per row: `{runId}__metered` and `{runId}__setpoint`. Per-run
 * carry-forward is applied within a run's lifetime; past a run's end time the
 * keys are OMITTED from the row entirely so Recharts (with connectNulls=false)
 * draws a clean break in the line (D-11 — longest run sets the x-extent).
 *
 * Grid size is capped at MAX_GRID_POINTS (3600) regardless of duration —
 * a 2-hour run with gridStep=1s would otherwise emit 7200 DOM points per run.
 * The actual step is `maxT / stepCount` so the grid still spans the full range.
 */
export function unifyRunSeries(
  runs: RunSeries[],
  gridStepSeconds = 1,
): UnifiedRow[] {
  if (!runs || runs.length === 0) return [];

  // Determine the longest run's end time. Runs with no points contribute 0.
  let maxT = 0;
  for (const r of runs) {
    const last = r.points[r.points.length - 1];
    const endT = last?.t ?? 0;
    if (endT > maxT) maxT = endT;
  }

  if (maxT <= 0) {
    // Single point at t=0 for any non-empty run.
    const row: UnifiedRow = { t: 0 };
    for (const r of runs) {
      if (r.points.length === 0) continue;
      row[`${r.runId}__metered`] = r.points[0].actual;
      row[`${r.runId}__setpoint`] = r.points[0].setpoint;
    }
    return [row];
  }

  // Naive step count from the requested grid step. Cap to MAX_GRID_POINTS to
  // protect Recharts perf, then back-derive the actual step so the grid still
  // covers [0, maxT].
  const naiveSteps = Math.ceil(maxT / gridStepSeconds);
  const stepCount = Math.min(naiveSteps, MAX_GRID_POINTS);
  const actualStep = stepCount > 0 ? maxT / stepCount : gridStepSeconds;

  // Per-run cursor advancing through points[]. Each run's `last` holds the
  // most-recent-at-or-before sample; once we pass a run's end we stop emitting
  // its keys (Recharts break) rather than carrying its final value indefinitely.
  const cursors: Array<{
    run: RunSeries;
    idx: number;
    last: PowerChartPoint | null;
    endT: number;
  }> = runs.map((r) => ({
    run: r,
    idx: 0,
    last: null,
    endT: r.points[r.points.length - 1]?.t ?? -Infinity,
  }));

  const rows: UnifiedRow[] = [];
  for (let step = 0; step <= stepCount; step++) {
    const t = step === stepCount ? maxT : step * actualStep;
    const row: UnifiedRow = { t };

    for (const c of cursors) {
      // Run has no points at all → never emit its keys.
      if (c.run.points.length === 0) continue;

      // Advance the cursor while points[idx].t <= t (carry-forward).
      while (c.idx < c.run.points.length && c.run.points[c.idx].t <= t + 1e-9) {
        c.last = c.run.points[c.idx];
        c.idx++;
      }

      // No sample at-or-before t yet (t is before run.points[0].t) → omit keys.
      if (c.last === null) continue;

      // Past the run's end → omit keys so the line breaks here. Tolerance to
      // allow the exact-endpoint sample to render.
      if (t > c.endT + 1e-9) continue;

      row[`${c.run.runId}__metered`] = c.last.actual;
      row[`${c.run.runId}__setpoint`] = c.last.setpoint;
    }

    rows.push(row);
  }

  return rows;
}

// ---------------------------------------------------------------------------
// normalizePowerSeries
// ---------------------------------------------------------------------------

/**
 * Per-VCN power view: divide each run's actual + setpoint by THAT RUN'S OWN
 * vcnCount (D-17, T-14-05). A single shared denominator across runs would
 * misrepresent comparisons when runs have different fleet sizes.
 *
 * Safety:
 *   - vcnCount <= 0 → return the input series UNCHANGED (avoid NaN/Infinity).
 *     The caller is responsible for showing the un-normalized fleet view in
 *     that edge case; we do not throw.
 *   - The transform is immutable — the original series and its points are not
 *     mutated; the result is a fresh object with fresh points.
 */
export function normalizePowerSeries(
  series: RunSeries,
  vcnCount: number,
): RunSeries {
  if (vcnCount <= 0) return series;
  return {
    ...series,
    points: series.points.map((p) => ({
      t: p.t,
      actual: p.actual / vcnCount,
      setpoint: p.setpoint / vcnCount,
    })),
  };
}

// ---------------------------------------------------------------------------
// detectScenarioMismatch
// ---------------------------------------------------------------------------

/**
 * True ONLY when ≥2 selected runs have a non-null scenarioId AND those non-null
 * values span ≥2 distinct scenarios. This rule eliminates the legacy-data
 * false-positive Pitfall #3 / T-14-06 calls out:
 *
 *   [null, null]         → false  (all-null — legacy runs, no scenarios assigned)
 *   ["A", "A"]           → false  (same scenario)
 *   [null, "A"]          → false  (only 1 non-null — nothing to mismatch)
 *   ["A", "B"]           → true
 *   [null, "A", "B"]     → true   (2 non-null AND 2 distinct)
 *
 * UI uses this to render the scenario-mismatch warning banner (D-18).
 */
export function detectScenarioMismatch(runs: RunScenarioFlag[]): boolean {
  if (!runs || runs.length < 2) return false;
  const nonNull = runs.map((r) => r.scenarioId).filter((id): id is string => !!id);
  if (nonNull.length < 2) return false;
  return new Set(nonNull).size > 1;
}
