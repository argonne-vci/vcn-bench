// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Pure, client-side derivations for the Run Detail "Power" section (RUNDET-01,
 * Phase 49 Plan 03). All of these walk the existing `/api/runs/:id/chart-data`
 * response (`physics`/`meter` series) — no new server endpoint is involved.
 *
 * Every constant below is lifted verbatim from `Run Detail v8.dc.html`'s
 * embedded `Component` logic (lines 194-196), which is this project's locked,
 * pre-approved source for the breach-detection rule (PD-01,
 * `.planning/STATE.md` "Planner judgment calls — 2026-11-04 — Phase 49") — NOT
 * the 5% tolerance guess from `49-RESEARCH.md`'s Open Question 2.
 */
import type { PowerChartPoint } from "@/lib/chart-builders";

/** `Math.max(1, L[t]*.02)` — the 1 kW floor half of the over-limit threshold. */
export const OVER_LIMIT_MIN_KW = 1;
/** `Math.max(1, L[t]*.02)` — the 2% fraction half of the over-limit threshold. */
export const OVER_LIMIT_FRACTION = 0.02;
/** `t-cur.e<=3` (seconds) — contiguous-enough over-limit samples merge into one period. */
export const BREACH_MERGE_GAP_MS = 3000;
/** `w.e-w.s>=1` — a period lasting under 2 one-second samples is dropped. */
export const BREACH_MIN_LASTED_MS = 2000;
/** `Wb.slice(0,6)` — the breach table shows at most this many rows, largest first. */
export const BREACH_TABLE_ROWS = 6;

/** A single merged fleet-timeline sample feeding every Power-tab chart. */
export interface FleetSample {
  t: number;
  limit: number;
  metered: number | null;
  actual: number | null;
  /** 0 when not over limit; the physics-sourced overage in kW otherwise. */
  overKw: number;
}

export interface BreachPeriod {
  startT: number;
  endT: number;
  /** Timestamp of the sample with the largest overage within this period. */
  peakT: number;
  peakOverKw: number;
  lastedMs: number;
}

/**
 * `o>Math.max(1,L[t]*.02)` (`Run Detail v8.dc.html:195`). A non-positive limit
 * means "no limit was in effect" — the reference's own loop (`if(L[t]<=0)
 * continue`) never evaluates this rule in that case, so it returns 0 here too.
 */
export function overLimitKw(actual: number, limit: number): number {
  if (limit <= 0) return 0;
  const over = actual - limit;
  const threshold = Math.max(OVER_LIMIT_MIN_KW, limit * OVER_LIMIT_FRACTION);
  return over > threshold ? over : 0;
}

/**
 * Merge physics and meter series onto one timeline for the Fleet tab.
 *
 * The physics timeline is the base (it is the over-limit source of truth —
 * 49-03-PLAN.md context note): for each physics sample, the metered value is
 * carried forward from the latest meter sample at or before that time, or
 * `null` if no meter sample has arrived yet. `limit`/`actual` come straight
 * from the physics sample; `overKw` is derived from physics `actual` via
 * `overLimitKw`.
 *
 * When physics is empty (no physics telemetry at all), falls back to the
 * meter timeline with `actual: null` — there is no over-limit signal in that
 * case, so `overKw` is always 0.
 */
export function mergeFleetSeries(
  physics: PowerChartPoint[],
  meter: PowerChartPoint[],
): FleetSample[] {
  if (physics.length === 0) {
    return meter.map((m) => ({
      t: m.t,
      limit: m.setpoint,
      metered: m.actual,
      actual: null,
      overKw: 0,
    }));
  }

  const samples: FleetSample[] = [];
  let j = 0;
  for (const p of physics) {
    while (j + 1 < meter.length && meter[j + 1].t <= p.t) j++;
    const metered = meter.length > 0 && meter[j].t <= p.t ? meter[j].actual : null;
    samples.push({
      t: p.t,
      limit: p.setpoint,
      metered,
      actual: p.actual,
      overKw: overLimitKw(p.actual, p.setpoint),
    });
  }
  return samples;
}

/** Median of the positive deltas between consecutive sample timestamps. */
function medianStepMs(samples: FleetSample[]): number {
  const deltas: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const d = samples[i].t - samples[i - 1].t;
    if (d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return 0;
  deltas.sort((a, b) => a - b);
  const mid = Math.floor(deltas.length / 2);
  return deltas.length % 2 === 0 ? (deltas[mid - 1] + deltas[mid]) / 2 : deltas[mid];
}

/**
 * Group over-limit samples into discrete periods (`Run Detail v8.dc.html:195-196`):
 * contiguous-enough samples (gap <= `BREACH_MERGE_GAP_MS`) merge into one
 * period; a period lasting under `BREACH_MIN_LASTED_MS` is dropped. `lastedMs`
 * adds one sample-step to `endT - startT` so a single-sample period reports a
 * non-zero duration (the reference's `w.e-w.s>=1` compares sample-count, not
 * elapsed time, so this derives the equivalent duration from the series'
 * own cadence). Returned sorted by `peakOverKw` descending, matching
 * `[...D.W].sort((a,b)=>b.max-a.max)`.
 */
export function breachPeriods(samples: FleetSample[]): BreachPeriod[] {
  if (samples.length === 0) return [];
  const step = medianStepMs(samples);

  interface Building {
    startT: number;
    endT: number;
    peakT: number;
    peakOverKw: number;
  }
  const periods: Building[] = [];
  let cur: Building | null = null;

  for (const s of samples) {
    if (s.overKw <= 0) continue;
    if (cur && s.t - cur.endT <= BREACH_MERGE_GAP_MS) {
      cur.endT = s.t;
      if (s.overKw > cur.peakOverKw) {
        cur.peakOverKw = s.overKw;
        cur.peakT = s.t;
      }
    } else {
      cur = { startT: s.t, endT: s.t, peakT: s.t, peakOverKw: s.overKw };
      periods.push(cur);
    }
  }

  return periods
    .map((p): BreachPeriod => ({ ...p, lastedMs: p.endT - p.startT + step }))
    .filter((p) => p.lastedMs >= BREACH_MIN_LASTED_MS)
    .sort((a, b) => b.peakOverKw - a.peakOverKw);
}

/** `Math.abs(d)<0.3` (`Run Detail v8.dc.html:265`) — the reference draws no bar below this. */
export const TRACKING_NOISE_KW = 0.3;

/**
 * Signed `actual - limit` per sample for the Tracking-error tab
 * (`Run Detail v8.dc.html:265`). Skips samples with no limit in effect or no
 * physics reading; a deviation smaller than `TRACKING_NOISE_KW` reports as 0
 * (no bar) rather than a sign-flipping sliver.
 */
export function trackingDeviation(
  samples: FleetSample[],
): { t: number; deviationKw: number }[] {
  const out: { t: number; deviationKw: number }[] = [];
  for (const s of samples) {
    if (s.limit <= 0 || s.actual == null) continue;
    const deviationKw = s.actual - s.limit;
    out.push({ t: s.t, deviationKw: Math.abs(deviationKw) < TRACKING_NOISE_KW ? 0 : deviationKw });
  }
  return out;
}
