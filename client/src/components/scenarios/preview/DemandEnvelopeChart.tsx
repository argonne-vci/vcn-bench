// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * DemandEnvelopeChart — Plan 15-09 / ENV-02; migrated to chart-theme.ts in
 * Plan 51-01 (BUILD-01, D-04); hover crosshair box added in Plan 51-10
 * (D-02, chart side).
 *
 * Fleet-mode "Power preview" chart. The envelope computation itself is now
 * lifted to builder.tsx (PD-51-03) — this component is a thin presentational
 * wrapper over an already-computed `envelope` result. It renders three
 * reference series through chart-theme.ts: the raw uncurtailed demand sum
 * ("Uncurtailed demand", `kw`), the site-limit schedule ("Limit",
 * `siteLimitKw`), and the resulting curtailment projection ("Expected if the
 * CSMS follows the limit", `expectedKw`) — computed as a sibling of
 * `siteLimitKw` inside the existing single-pass `mergeSiteLimit` loop
 * (PD-51-19 / review finding 51-01 HIGH). `expectedKw` is only a projection
 * of what the CSMS would deliver if it honors the declared limit — nothing
 * downstream may claim compliance against a limit that was not dispatched.
 *
 * Curtailment label (Phase 51 QA SB103): when a site-limit schedule is
 * active and uncurtailed demand exceeds it, a small label reads "LMS must
 * curtail up to X kW" near the point of worst overshoot — `curtailment`
 * below. Suppressed near the plot edges (reference mockup's inner-10%
 * guard). Says "LMS" (Load Management System, i.e. Opti-VGI), not "CSMS" —
 * this is about the dispatched site cap, not the OCPP/CSMS protocol layer.
 *
 * Hover crosshair (Plan 51-10): the effective hover time is the lifted
 * `hoverTimeMs` prop when defined, else local state — `emit` writes through
 * whichever one applies, deduping repeat values via a ref (T-51-02). A
 * Recharts `ReferenceLine` plus an absolutely positioned reference box (the
 * "t+<clock>" / Active sessions / Demand / Limit / Expected readout) render
 * inside the same `useContainerWidth`-tracked wrapper the `LineChart` is
 * sized from, positioned by the pure `hoverBoxLeft` export on the identical
 * x scale as the `ReferenceLine` (review finding 51-10 MEDIUM) — never the
 * padded outer plot div, whose `pr-6` would offset it from the crosshair.
 * `normalizeActiveLabel` accepts Recharts' numeric-or-string `activeLabel`
 * and clears hover (rather than leaving a stale value) on anything
 * unusable or out of range (review finding 51-10 MEDIUM).
 */
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";
import { useContainerWidth } from "./useContainerWidth.js";
import type { UseDemandEnvelopeResult } from "./useDemandEnvelope.js";
import type { BuilderState } from "@/lib/scenarioBuilder";
import {
  SITE_LIMIT_ACTION,
  normalizeSiteLimitSchedule,
} from "@/lib/siteLimitConstants";
import {
  PRIMARY_LINE_PROPS,
  LIMIT_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
  timeTickStep,
} from "@/lib/chart-theme";
import { formatScenarioClock, countActiveSessionsAt } from "@/lib/builder-time";

export interface DemandEnvelopeChartProps {
  state: BuilderState;
  envelope: UseDemandEnvelopeResult;
  timeRangeMs: { start: number; end: number };
  /** Reserves space for the Y-axis so the plot aligns with the 190px
   * timeline label column (Plan 51-02). */
  labelWidth?: number;
  /** Hover crosshair wiring (D-02, chart side): the effective hover time is
   * this prop when defined, else local state. Plan 51-08 wires both props
   * from `builder.tsx`'s shared hover-time state. */
  hoverTimeMs?: number | null;
  onHoverTimeChange?: (t: number | null) => void;
}

/** "0 kW" on the zero tick; every other tick is a bare number. */
function formatKwTick(value: number): string {
  return value === 0 ? "0 kW" : `${value}`;
}

/**
 * Build a parallel data array merging envelope buckets with setpoint cap values.
 * Each point: { t, kw, setpointKw? }. setpointKw is null outside any setpoint window
 * so recharts Line with connectNulls=false renders gaps between setpoint blocks.
 * Exported for unit testing.
 */
export function mergeSetpoints(
  buckets: { t: number; kw: number }[],
  blocks: BuilderState["blocks"],
  vcnCount: number,
): { t: number; kw: number; setpointKw: number | null }[] {
  const setpoints = blocks
    .filter((b) => b.action === "control.setpoint")
    .map((b) => ({
      start: b.span.start,
      end: b.span.end,
      fleetKw: ((b.params?.kw as number) ?? 0) * vcnCount,
    }));

  if (setpoints.length === 0) {
    return buckets.map((b) => ({ ...b, setpointKw: null }));
  }

  const resolveKw = (t: number): number | null => {
    const active = setpoints.find((s) => t >= s.start && t < s.end);
    return active ? active.fleetKw : null;
  };

  // Merge bucket points with synthetic boundary points at each setpoint
  // start/end so that step transitions render sharp vertical edges.
  // Also add a closing anchor 1 ms before each end so adjacent windows
  // always produce ≥ 2 non-null points — Recharts can't draw a line
  // segment from a single point.
  const bucketTimes = new Set(buckets.map((b) => b.t));
  const boundaryTs: number[] = [];
  for (const s of setpoints) {
    if (!bucketTimes.has(s.start)) boundaryTs.push(s.start);
    const closingAnchor = s.end - 1;
    if (closingAnchor > s.start && !bucketTimes.has(closingAnchor)) boundaryTs.push(closingAnchor);
    if (s.end > 0 && !bucketTimes.has(s.end)) boundaryTs.push(s.end);
  }

  // Interpolate kw for boundary points from adjacent buckets (use last bucket ≤ t)
  const allPoints: { t: number; kw: number; setpointKw: number | null }[] = [
    ...buckets.map((b) => ({ ...b, setpointKw: resolveKw(b.t) })),
    ...boundaryTs.map((t) => {
      // WR-03: right-to-left scan avoids O(N) spread+reverse allocation per boundary point.
      // buckets is always sorted ascending (from computeDemandEnvelope), so scanning
      // right-to-left finds the last bucket ≤ t in O(N) worst case but zero allocation.
      let prev: { t: number; kw: number } | undefined;
      for (let i = buckets.length - 1; i >= 0; i--) {
        if (buckets[i].t <= t) { prev = buckets[i]; break; }
      }
      return { t, kw: prev?.kw ?? 0, setpointKw: resolveKw(t) };
    }),
  ];

  allPoints.sort((a, b) => a.t - b.t);
  return allPoints;
}

/**
 * Merge site-limit schedule steps into chart data, producing `siteLimitKw`
 * (the stepped limit itself — D-05's original overlay, unchanged) and the
 * new `expectedKw` (`min(kw, siteLimitKw)` when a limit is active, else
 * `kw`) as a sibling computed inside the same single pass (D-04, PD-51-19).
 *
 * The limit applies from 0 s: `normalizeSiteLimitSchedule` auto-prepends a
 * synthetic `{ offset_s: 0, ... }` step whenever the first authored step
 * starts later, so `schedule[0].offset_s` is always 0 once any site-limit
 * block exists (review finding 51-01 HIGH). A 0 kW step is a real limit —
 * every comparison below uses `!= null`, never truthiness.
 *
 * Algorithm (REVIEWS MED #11 — single-pass O(N+M), NOT O(N×M)):
 * 1. Extract site-limit blocks from `blocks` and pass through
 *    `normalizeSiteLimitSchedule` (REVIEWS MED #7 — reuses the canonical
 *    helper that builderStateToYaml also calls, preventing semantic drift).
 * 2. Walk chartData in ascending tMs order. Advance a `stepIdx` pointer
 *    monotonically as chart time progresses past each schedule step offset.
 *    Never re-scans the schedule from the start — O(1) amortized per point.
 *
 * When schedule is empty, `siteLimitKw` is null and `expectedKw` equals
 * `kw` at every point, so Recharts Line with connectNulls=false renders no
 * Limit series (SC4 regression prevention).
 *
 * Exported for unit testing.
 */
export function mergeSiteLimit(
  chartData: Array<{ tMs: number; [k: string]: unknown }>,
  blocks: BuilderState["blocks"],
): Array<{
  tMs: number;
  siteLimitKw: number | null;
  expectedKw: number;
  [k: string]: unknown;
}> {
  // Step A: build raw steps from site-limit blocks, then normalize (sort +
  // auto-prepend at offset_s=0 per REVIEWS MED #9 / D-04 contract).
  // REVIEWS MED #6: SITE_LIMIT_ACTION from shared constant — no raw string literal.
  const rawSteps = blocks
    .filter((b) => b.action === SITE_LIMIT_ACTION)
    .map((b) => ({
      offset_s: Math.round(b.span.start / 1000),
      kw: (b.params?.kw as number) ?? 0,
    }));

  const schedule = normalizeSiteLimitSchedule(rawSteps); // REVIEWS MED #7

  if (schedule.length === 0) {
    return chartData.map((pt) => ({
      ...pt,
      siteLimitKw: null,
      expectedKw: pt.kw as number,
    }));
  }

  // Step B: single-pass O(N+M) merge — REVIEWS MED #11.
  // chartData is in ascending tMs order (mergeSetpoints preserves order).
  // stepIdx advances monotonically; total schedule scans = O(M) across all N points.
  let stepIdx = 0;
  const result = new Array(chartData.length) as Array<{
    tMs: number;
    siteLimitKw: number | null;
    expectedKw: number;
    [k: string]: unknown;
  }>;

  for (let i = 0; i < chartData.length; i++) {
    const pt = chartData[i];
    const tMs = pt.tMs;

    // Advance stepIdx while the NEXT step's offset has been passed by tMs.
    while (
      stepIdx + 1 < schedule.length &&
      schedule[stepIdx + 1].offset_s * 1000 <= tMs
    ) {
      stepIdx++;
    }

    // normalizeSiteLimitSchedule guarantees schedule[0].offset_s === 0, so the
    // current step's offset is always ≤ tMs when chart time ≥ 0 — the limit
    // applies from 0 s (PD-51-19). Defensive null for the edge case where
    // t < 0 (shouldn't occur in practice).
    const currentKw =
      schedule[stepIdx].offset_s * 1000 <= tMs ? schedule[stepIdx].kw : null;
    const kw = pt.kw as number;

    result[i] = {
      ...pt,
      siteLimitKw: currentKw,
      expectedKw: currentKw != null ? Math.min(kw, currentKw) : kw,
    };
  }

  return result;
}

export interface PreviewPoint {
  t: number;
  tMs: number;
  kw: number;
  setpointKw: number | null;
  siteLimitKw: number | null;
  expectedKw: number;
}

/**
 * Runs the existing `mergeSetpoints` → `.t`→`.tMs` alias → `mergeSiteLimit`
 * chain and returns the merged array the chart plots, in ascending `t`
 * order. The single envelope computation lives in builder.tsx (PD-51-03) —
 * this is the one data-shaping pass over it; no second envelope computation
 * is performed here.
 *
 * Exported for unit testing.
 */
export function buildPreviewSeries(
  buckets: { t: number; kw: number }[],
  blocks: BuilderState["blocks"],
  vcnCount: number,
): PreviewPoint[] {
  const withSetpoints = mergeSetpoints(buckets, blocks, vcnCount);
  // mergeSiteLimit reads pt.tMs — map .t → .tMs in each point.
  const withTMs = withSetpoints.map((pt) => ({ ...pt, tMs: pt.t }));
  return mergeSiteLimit(withTMs, blocks) as unknown as PreviewPoint[];
}

export interface PreviewLineSpec {
  dataKey: "expectedKw" | "kw" | "siteLimitKw";
  name: string;
  lineProps: Record<string, unknown>;
}

/**
 * Ordered line specs for the Power preview's reference series. The
 * component maps over this array to render its `<Line>` children instead of
 * hand-rolling conditional JSX, so tests can assert the line structure
 * directly rather than inspecting Recharts' generated SVG (review finding
 * 51-01 LOW).
 *
 * Exported for unit testing.
 */
export function previewLineSpecs(hasSiteLimit: boolean): PreviewLineSpec[] {
  const specs: PreviewLineSpec[] = [
    {
      dataKey: "expectedKw",
      name: "Expected if the CSMS follows the limit",
      lineProps: { ...PRIMARY_LINE_PROPS },
    },
    {
      dataKey: "kw",
      name: "Uncurtailed demand",
      lineProps: {
        ...PRIMARY_LINE_PROPS,
        strokeDasharray: "4 3",
        strokeOpacity: 0.7,
        strokeWidth: 1.5,
      },
    },
  ];
  if (hasSiteLimit) {
    specs.push({
      dataKey: "siteLimitKw",
      name: "Limit",
      lineProps: { ...LIMIT_LINE_PROPS, connectNulls: false },
    });
  }
  return specs;
}

/**
 * Normalize Recharts' `onMouseMove` `activeLabel`, which its own types
 * declare as `string | undefined` (`node_modules/recharts/types/chart/
 * types.d.ts:33`) even though a numeric x-axis actually passes the raw tick
 * value, into a finite number inside `range`, or `null` for anything
 * unusable — review finding 51-10 MEDIUM. A finite number passes through
 * unchanged; a non-empty string whose `Number(...)` is finite is parsed;
 * everything else (undefined, null, empty, non-numeric, non-finite, or
 * outside `[range.start, range.end]`) is `null` so the caller clears hover
 * instead of silently keeping a stale value.
 *
 * Exported for unit testing.
 */
export function normalizeActiveLabel(
  label: unknown,
  range: { start: number; end: number },
): number | null {
  let value: number | null = null;
  if (typeof label === "number") {
    value = label;
  } else if (typeof label === "string" && label.trim() !== "") {
    const parsed = Number(label);
    if (Number.isFinite(parsed)) value = parsed;
  }
  if (value === null || !Number.isFinite(value)) return null;
  if (value < range.start || value > range.end) return null;
  return value;
}

export interface HoverBoxLeftParams {
  /** Hover position as a fraction of the plot's time span, 0 at `start`, 1 at `end`. */
  fraction: number;
  /** Y-axis label column width — the plot's x scale starts here, not at 0 (review finding 51-10 MEDIUM). */
  labelWidth: number;
  /** The `useContainerWidth`-tracked wrapper width the `LineChart` is sized from. */
  width: number;
  boxWidth?: number;
  gap?: number;
  flipAt?: number;
}

/**
 * Crosshair-aligned left offset (px, relative to the tracked wrapper) for
 * the hover reference box. The crosshair itself sits at
 * `labelWidth + fraction * (width - labelWidth)` — the same x scale Recharts
 * uses for the plot (margin `{ left: 0, right: 0 }`, `YAxis
 * width={labelWidth}`). The box sits `gap` px to the right of the crosshair,
 * or `gap + boxWidth` px to its left once `fraction` passes `flipAt`, and is
 * always clamped to `[labelWidth, width - boxWidth]` so it never clips
 * either edge of the plot (review finding 51-10 MEDIUM).
 *
 * Exported for unit testing.
 */
export function hoverBoxLeft({
  fraction,
  labelWidth,
  width,
  boxWidth = 230,
  gap = 12,
  flipAt = 0.72,
}: HoverBoxLeftParams): number {
  const x = labelWidth + fraction * (width - labelWidth);
  const left = fraction > flipAt ? x - gap - boxWidth : x + gap;
  return Math.min(Math.max(left, labelWidth), width - boxWidth);
}

/**
 * Last series point with `t <= hoverMs` (binary search — chartData is
 * memoised in ascending `t` order, T-51-02: no linear re-scan per
 * mousemove). Returns null when `points` is empty or every point is after
 * `hoverMs`.
 */
function findPointAtOrBefore(points: PreviewPoint[], hoverMs: number): PreviewPoint | null {
  let lo = 0;
  let hi = points.length - 1;
  let result: PreviewPoint | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= hoverMs) {
      result = points[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/** "<n> kW" rounded to one decimal — shared by every hover-box value row. */
function formatKw(kw: number): string {
  return `${kw.toFixed(1)} kW`;
}

export function DemandEnvelopeChart({
  state,
  envelope,
  timeRangeMs,
  labelWidth = 190,
  hoverTimeMs,
  onHoverTimeChange,
}: DemandEnvelopeChartProps) {
  const { buckets, isLoading, error } = envelope;
  const hasBuckets = buckets.length > 0;
  const [containerRef, containerWidth] = useContainerWidth();

  // D-02 (chart side): effective hover is the lifted prop when provided,
  // else local state. `emit` writes through whichever applies and skips a
  // call when the value is unchanged from the last one emitted (T-51-02).
  const [localHover, setLocalHover] = useState<number | null>(null);
  const effectiveHover = hoverTimeMs !== undefined ? hoverTimeMs : localHover;
  const lastEmittedRef = useRef<{ value: number | null } | null>(null);
  const emit = useCallback(
    (value: number | null) => {
      if (lastEmittedRef.current !== null && lastEmittedRef.current.value === value) return;
      lastEmittedRef.current = { value };
      if (onHoverTimeChange) onHoverTimeChange(value);
      else setLocalHover(value);
    },
    [onHoverTimeChange],
  );
  const handleMouseMove = useCallback(
    (s: { activeLabel?: unknown } | null) => {
      emit(normalizeActiveLabel(s?.activeLabel, timeRangeMs));
    },
    [emit, timeRangeMs],
  );
  const handleMouseLeave = useCallback(() => emit(null), [emit]);

  // D-04 / PD-51-03: no second envelope computation — buildPreviewSeries
  // runs the existing mergeSetpoints → mergeSiteLimit chain over the
  // already-computed `buckets` prop.
  const chartData = useMemo(
    () => buildPreviewSeries(buckets, state.blocks, state.vcnCount),
    [buckets, state.blocks, state.vcnCount],
  );

  // D-05: gate the Limit series/legend item on whether any site_limit
  // blocks exist. REVIEWS MED #6: SITE_LIMIT_ACTION from shared constant.
  const hasSiteLimit = state.blocks.some((b) => b.action === SITE_LIMIT_ACTION);
  const lineSpecs = useMemo(() => previewLineSpecs(hasSiteLimit), [hasSiteLimit]);

  const peakAcrossKwAndLimit = useMemo(
    () => chartData.reduce((m, pt) => Math.max(m, pt.kw, pt.siteLimitKw ?? 0), 0),
    [chartData],
  );
  const yTicks = useMemo(() => niceTicks(peakAcrossKwAndLimit), [peakAcrossKwAndLimit]);
  const yMax = yTicks.length > 0 ? yTicks[yTicks.length - 1] : 0;

  const xTicks = useMemo(() => {
    const spanSeconds = (timeRangeMs.end - timeRangeMs.start) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const ticks: number[] = [];
    for (let t = timeRangeMs.start; t < timeRangeMs.end; t += stepMs) {
      ticks.push(t);
    }
    if (ticks[ticks.length - 1] !== timeRangeMs.end) ticks.push(timeRangeMs.end);
    return ticks;
  }, [timeRangeMs.start, timeRangeMs.end]);

  // D-02: the box only draws when the effective hover falls inside the
  // visible range — a time outside it (e.g. from a lifted hover source
  // elsewhere on the page) draws neither the crosshair nor the box.
  const showHover =
    effectiveHover != null &&
    effectiveHover >= timeRangeMs.start &&
    effectiveHover <= timeRangeMs.end;
  const hoverPoint = useMemo(
    () => (showHover ? findPointAtOrBefore(chartData, effectiveHover as number) : null),
    [showHover, chartData, effectiveHover],
  );
  const hoverSpanMs = timeRangeMs.end - timeRangeMs.start;
  const hoverFraction =
    showHover && hoverSpanMs > 0 ? (((effectiveHover as number) - timeRangeMs.start) / hoverSpanMs) : 0;
  const hoverLeft = hoverBoxLeft({ fraction: hoverFraction, labelWidth, width: containerWidth });

  // SB103: "LMS must curtail up to X kW" — the point where uncurtailed demand
  // exceeds the limit by the most, labeled near that peak. Text says "LMS"
  // (Load Management System), not "CSMS" — operator-specified wording
  // (2026-11-17), since this annotation is about Opti-VGI's dispatched cap,
  // not the CSMS protocol layer. Suppressed within the reference mockup's
  // inner-10%-margin guard so the label never clips a plot edge.
  const curtailment = useMemo(() => {
    if (!hasSiteLimit) return null;
    const span = timeRangeMs.end - timeRangeMs.start;
    const margin = span * 0.1;
    const windowStart = timeRangeMs.start + margin;
    const windowEnd = timeRangeMs.end - margin;
    // Searches only within the inner-80% window so the chosen point is never
    // suppressed by the edge guard below — a flat plateau's earliest (global)
    // peak can fall before `windowStart` even though the same overshoot
    // persists well inside the window.
    let best: { amount: number; t: number; limitKw: number } | null = null;
    for (const pt of chartData) {
      if (pt.siteLimitKw == null) continue;
      if (pt.t < windowStart || pt.t > windowEnd) continue;
      const amount = pt.kw - pt.siteLimitKw;
      if (amount > 0 && (!best || amount > best.amount)) {
        best = { amount, t: pt.t, limitKw: pt.siteLimitKw };
      }
    }
    return best;
  }, [hasSiteLimit, chartData, timeRangeMs]);

  const plotHeightPx = 204;
  const curtailmentLeft = useMemo(() => {
    if (!curtailment || containerWidth <= 0) return 0;
    const span = timeRangeMs.end - timeRangeMs.start;
    const fraction = span > 0 ? (curtailment.t - timeRangeMs.start) / span : 0;
    return labelWidth + fraction * (containerWidth - labelWidth);
  }, [curtailment, containerWidth, timeRangeMs, labelWidth]);
  const curtailmentTop = useMemo(() => {
    if (!curtailment || yMax <= 0) return 0;
    const limitY = plotHeightPx * (1 - curtailment.limitKw / yMax);
    return Math.max(2, limitY - 32);
  }, [curtailment, yMax]);

  return (
    <div
      className="rounded-panel border border-line-2 bg-chart-well overflow-hidden"
      data-testid="demand-envelope"
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3.5 border-b border-line-1">
        <h2 className="m-0 text-fs-section font-normal">Power preview</h2>
        <div className="flex items-center gap-2 text-fs-label text-text-3">
          <span className="h-[3px] w-[18px] rounded-sm bg-data-primary" aria-hidden="true" />
          <span>Expected if the CSMS follows the limit</span>
        </div>
        <div className="flex items-center gap-2 text-fs-label text-text-3">
          <span className="w-[18px] border-t-2 border-dashed border-data-primary" aria-hidden="true" />
          <span>Uncurtailed demand</span>
        </div>
        {hasSiteLimit && (
          <div className="flex items-center gap-2 text-fs-label text-text-3">
            <span className="w-[18px] border-t-2 border-dashed border-data-limit" aria-hidden="true" />
            <span>Limit</span>
          </div>
        )}
      </div>

      <div ref={containerRef} className="relative h-[260px] pt-5 pr-6 pb-9">
        {error ? (
          <div
            role="alert"
            className="flex h-full items-center justify-center text-fs-label text-status-fail-text"
          >
            {error}
          </div>
        ) : isLoading && !hasBuckets ? (
          <ChartSkeleton height={204} yAxisWidth={labelWidth} leftPadding={0} />
        ) : !hasBuckets ? (
          <div className="flex h-full items-center justify-center text-fs-label text-text-4">
            Add charging sessions to preview demand
          </div>
        ) : containerWidth > 0 ? (
          <>
            <LineChart
              width={containerWidth}
              height={204}
              data={chartData}
              margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
              onMouseMove={handleMouseMove}
              onMouseLeave={handleMouseLeave}
            >
              <YAxis
                width={labelWidth}
                domain={[0, yMax]}
                ticks={yTicks}
                tickFormatter={formatKwTick}
                {...AXIS_PROPS}
              />
              <XAxis
                dataKey="t"
                type="number"
                domain={[timeRangeMs.start, timeRangeMs.end]}
                allowDataOverflow
                ticks={xTicks}
                tickFormatter={formatScenarioClock}
                {...X_AXIS_PROPS}
              />
              {lineSpecs.map((spec) => (
                <Line
                  key={spec.dataKey}
                  type="stepAfter"
                  dataKey={spec.dataKey}
                  name={spec.name}
                  {...spec.lineProps}
                />
              ))}
              {showHover && (
                <ReferenceLine x={effectiveHover as number} stroke="var(--text-3)" ifOverflow="hidden" />
              )}
            </LineChart>
            {curtailment && (
              <div
                data-testid="curtailment-label"
                className="pointer-events-none absolute z-10 -translate-x-1/2 whitespace-nowrap rounded-control border border-line-3 bg-surface-3 px-2 py-0.5 text-fs-caption text-text-1"
                style={{ left: curtailmentLeft, top: curtailmentTop }}
              >
                {`LMS must curtail up to ${formatKw(curtailment.amount)}`}
              </div>
            )}
            {showHover && (
              <div
                data-testid="power-preview-hover-box"
                className="pointer-events-none absolute top-2 z-10 flex w-[230px] flex-col gap-1.5 rounded-control border border-line-3 bg-surface-3 px-3.5 py-3 text-fs-label tabular-nums"
                style={{ left: hoverLeft }}
              >
                <span className="text-fs-caption text-text-3">{`t+${formatScenarioClock(effectiveHover as number)}`}</span>
                <span className="flex justify-between text-text-3">
                  <span>Active sessions</span>
                  <span className="text-text-1">
                    {countActiveSessionsAt(state.blocks, effectiveHover as number)}
                  </span>
                </span>
                <span className="flex justify-between text-text-3">
                  <span>Demand</span>
                  <span className="text-text-1">{formatKw(hoverPoint?.kw ?? 0)}</span>
                </span>
                <span className="flex justify-between text-text-3">
                  <span>Limit</span>
                  <span className="text-chalk">
                    {hoverPoint?.siteLimitKw != null ? formatKw(hoverPoint.siteLimitKw) : "None"}
                  </span>
                </span>
                <span className="flex justify-between text-text-3">
                  <span>Expected</span>
                  <span className="text-data-primary">{formatKw(hoverPoint?.expectedKw ?? 0)}</span>
                </span>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

void React; // tsc-help for the implicit JSX runtime
