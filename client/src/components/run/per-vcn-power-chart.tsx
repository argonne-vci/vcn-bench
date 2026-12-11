// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The Run Detail "Per-VCN power" tab (RUNDET-01, Plan 49-07 Task 3, PD-09;
 * RUNDET-01 follow-up raised the cap and dropped the "Other" bucket).
 *
 * Stacks every VCN the API returns (already energy-ranked, up to the
 * backend's 50-VCN ceiling) — no hardcoded 5-VCN slice and no synthetic
 * "Other" band for the rest of the fleet. The table doubles as a
 * click-to-toggle legend (same pattern as all-vcns-power-chart.tsx): clicking
 * a row hides that VCN's Area from the stack and dims the row, independent of
 * the existing hover highlight.
 *
 * `buildVcnStack` is the one expensive derivation (step-carrying each shown
 * VCN's own series onto a shared timeline and integrating energy) and is kept
 * pure so `PerVcnPowerChartImpl` can memoize it on `[data, fleetSamples,
 * runVcnCount]` only — hovering/toggling a row changes local/prop state,
 * never these inputs, so it must not rebuild the stack (F101). Hiding a
 * series is handled at render time (filtering `stack.top`), not by rebuilding
 * the memoized stack.
 *
 * `React` is imported by name because vitest.config.ts does not load the
 * React plugin, so JSX in tests compiles to classic `React.createElement`.
 */
import React from "react";
import { AreaChart, Area, XAxis, YAxis, ResponsiveContainer, Tooltip as RechartsTooltip } from "recharts";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";
import { MissingValue } from "@/components/run/field";
import { AXIS_PROPS, X_AXIS_PROPS, kwTickFormatter, niceTicks, timeTickStep, vcnColorByIndex } from "@/lib/chart-theme";
import type { FleetSample } from "@/lib/power-analysis";
import type { PowerChartPoint } from "@/lib/chart-builders";

/** Hover tooltip caps the per-VCN row list here so a huge fleet doesn't render a huge box. */
const MAX_TOOLTIP_ROWS = 12;

/** Response shape of GET /api/runs/:id/chart-data/per-vcn?maxVcns=50. */
export interface PerVcnChartData {
  /** Already energy-ranked by the API, up to the backend's maxVcns ceiling (50). */
  vcns: string[];
  series: Record<string, PowerChartPoint[]>;
  /** Total VCNs enrolled in the run, independent of how many series were returned. */
  totalVcns: number;
}

/** One shown VCN's identity plus its own-series energy total. */
export interface VcnStackTopEntry {
  id: string;
  energyKwh: number;
}

/** A single stacked-area sample: `t` plus one key per shown VCN. */
export interface VcnStackPoint {
  t: number;
  [vcnId: string]: number | undefined;
}

export interface VcnStackResult {
  points: VcnStackPoint[];
  /** Every VCN the API returned (already energy-ranked), no hardcoded slice. */
  top: VcnStackTopEntry[];
  /** `top`'s share of the fleet's own total energy, 0-100, rounded. */
  topSharePct: number;
}

/** kW held from one point to the next, integrated to kWh. The tail point is never held past itself. */
function integrateEnergyKwh(points: PowerChartPoint[]): number {
  let kwh = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const dtMs = points[i + 1].t - points[i].t;
    kwh += (points[i].actual * dtMs) / 3_600_000;
  }
  return kwh;
}

/**
 * Step-carry each returned VCN's own series onto the sorted union of their
 * own timestamps. The API already caps and energy-ranks `data.vcns` (up to
 * its 50-VCN ceiling) — this function stacks exactly what it was given, no
 * further 5-VCN slice and no synthetic "Other" band (RUNDET-01 follow-up):
 * the table + click-to-toggle legend is how a user manages visual clutter
 * now, not a hardcoded cutoff.
 *
 * `fleet` and each VCN's own series are assumed sorted ascending by `t` (the
 * API's contract) so every lookup below can advance a monotonic cursor
 * instead of rescanning, even though the union walk interleaves VCNs.
 */
export function buildVcnStack(
  data: PerVcnChartData | null,
  fleet: FleetSample[],
  runVcnCount: number,
): VcnStackResult {
  void runVcnCount; // kept for call-site compatibility; no longer drives an "Other" bucket
  if (!data || !Array.isArray(data.vcns) || data.vcns.length === 0) {
    return { points: [], top: [], topSharePct: 0 };
  }

  const topIds = data.vcns;

  const tSet = new Set<number>();
  for (const id of topIds) {
    for (const p of data.series[id] ?? []) tSet.add(p.t);
  }
  const times = [...tSet].sort((a, b) => a - b);

  const cursors = topIds.map(() => 0);
  const lastValue = topIds.map(() => 0);

  const points: VcnStackPoint[] = [];
  for (const t of times) {
    const point: VcnStackPoint = { t };
    topIds.forEach((id, i) => {
      const series = data.series[id] ?? [];
      while (cursors[i] < series.length && series[cursors[i]].t <= t) {
        lastValue[i] = series[cursors[i]].actual;
        cursors[i]++;
      }
      point[id] = lastValue[i];
    });
    points.push(point);
  }

  const top: VcnStackTopEntry[] = topIds.map((id) => ({
    id,
    energyKwh: integrateEnergyKwh(data.series[id] ?? []),
  }));
  const topEnergyKwh = top.reduce((sum, e) => sum + e.energyKwh, 0);

  // Share of the fleet's own metered/physics total — a plain ratio against
  // the Fleet tab's own energy, not against a reconstructed "Other" band.
  const fleetEnergyKwh = integrateEnergyKwh(
    fleet.map((s) => ({ t: s.t, actual: s.actual ?? 0, setpoint: 0 })),
  );
  const rawSharePct =
    fleetEnergyKwh > 0 ? (topEnergyKwh / fleetEnergyKwh) * 100 : top.length > 0 ? 100 : 0;
  // Clamped to 100: the Fleet tab's own merged timeline and this chart's
  // per-VCN series are integrated independently (different sampling/carry
  // timelines), so the raw ratio can land a point or two past 100 even
  // though "the top VCNs" can never literally be more than the whole fleet.
  // Showing e.g. "101%" reads as a bug, not as rounding noise.
  const topSharePct = Math.min(100, Math.round(rawSharePct));

  return { points, top, topSharePct };
}

interface VcnStackCrosshairPayloadEntry {
  dataKey?: string;
  value?: number | null;
}

/** Hover readout for the stacked per-VCN chart: time, then each visible VCN sorted highest-power-first (capped, see MAX_TOOLTIP_ROWS). */
function VcnStackCrosshairTooltip({
  active,
  label,
  payload,
  firstT,
  vcnLabel,
  vcnColorOf,
}: {
  active?: boolean;
  label?: number;
  payload?: VcnStackCrosshairPayloadEntry[];
  firstT: number;
  vcnLabel: (id: string) => string;
  vcnColorOf: (id: string) => string;
}) {
  if (!active || label === undefined || !payload) return null;

  const entries = payload
    .filter((p): p is { dataKey: string; value: number } => p.dataKey !== undefined && typeof p.value === "number")
    .sort((a, b) => b.value - a.value);
  const shown = entries.slice(0, MAX_TOOLTIP_ROWS);
  const hiddenCount = entries.length - shown.length;

  return (
    <div className="flex w-[220px] max-h-[260px] flex-col gap-[3px] overflow-y-auto rounded-control border border-line-3 bg-surface-3 px-2.5 py-2 text-fs-caption tabular-nums">
      <span className="font-medium text-text-1">{`${Math.round((label - firstT) / 1000 / 60)} min`}</span>
      {shown.map((entry) => (
        <span key={entry.dataKey} className="flex items-center justify-between gap-2 text-text-3">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className="h-[2px] w-2.5 shrink-0"
              style={{ backgroundColor: vcnColorOf(entry.dataKey) }}
              aria-hidden="true"
            />
            <span className="truncate">{vcnLabel(entry.dataKey)}</span>
          </span>
          <span className="shrink-0 text-text-1">{entry.value.toFixed(2)} kW</span>
        </span>
      ))}
      {hiddenCount > 0 && <span className="text-text-4">+{hiddenCount} more</span>}
    </div>
  );
}

export interface PerVcnPowerChartProps {
  data: PerVcnChartData | null;
  loading: boolean;
  error: string | null;
  /** The Fleet tab's merged timeline — source of the true fleet total for `topSharePct`. */
  fleetSamples: FleetSample[];
  /** Total VCNs enrolled in the run. */
  runVcnCount: number;
  /** VCN id -> EV model name, for the side list. Missing entries render `MissingValue`. */
  vcnModelMap?: Record<string, string>;
  /** Resolves a raw vcnId to its friendly `vcn_<index>` label; falls back to the raw id. */
  vcnLabel?: (id: string) => string;
  /** vcnIds hidden via the legend/table click-to-toggle. */
  hiddenIds?: ReadonlySet<string>;
  /** Toggles one vcnId's hidden state. */
  onToggle?: (id: string) => void;
}

const EMPTY_HIDDEN: ReadonlySet<string> = new Set();

function PerVcnPowerChartImpl({
  data, loading, error, fleetSamples, runVcnCount, vcnModelMap, vcnLabel, hiddenIds, onToggle,
}: PerVcnPowerChartProps) {
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const hidden = hiddenIds ?? EMPTY_HIDDEN;
  const label = vcnLabel ?? ((id: string) => id);

  // Keyed on the data and its two scalar context values only — NOT on
  // `hoveredId` or `hiddenIds`, which is the whole point: hovering/toggling a
  // row must not rebuild the ~15k-point union walk (F101). Hiding a series is
  // handled at render time by skipping it, not by recomputing the stack.
  const stack = React.useMemo(
    () => buildVcnStack(data, fleetSamples, runVcnCount),
    [data, fleetSamples, runVcnCount],
  );

  const visibleTop = React.useMemo(
    () => stack.top.filter((entry) => !hidden.has(entry.id)),
    [stack.top, hidden],
  );

  // Stable color index per vcnId, anchored to the API's own energy-ranked
  // order, never to hide/show toggling — toggling a sibling VCN must not
  // repaint survivors.
  const vcnIndexById = React.useMemo(() => {
    const m = new Map<string, number>();
    stack.top.forEach((entry, i) => m.set(entry.id, i));
    return m;
  }, [stack.top]);
  const vcnColorOf = React.useCallback(
    (id: string) => vcnColorByIndex(vcnIndexById.get(id) ?? 0),
    [vcnIndexById],
  );

  // Only treat the hover as "live" if that row is actually visible —
  // clicking a row to hide it leaves the mouse sitting over that (now
  // hidden) row, and `hoveredId` still points at it; without this guard
  // every still-visible area would grey out too, as if something were still
  // being hovered.
  const isHoverVisible = hoveredId != null && !hidden.has(hoveredId);

  const yTicks = React.useMemo(() => {
    let max = 0;
    for (const p of stack.points) {
      let total = 0;
      for (const entry of visibleTop) {
        const v = p[entry.id];
        if (typeof v === "number") total += v;
      }
      if (total > max) max = total;
    }
    return niceTicks(max);
  }, [stack.points, visibleTop]);
  const yDomain = React.useMemo<[number, number]>(
    () => [0, yTicks.length > 0 ? yTicks[yTicks.length - 1] : 1],
    [yTicks],
  );

  // Explicit domain + tick list, not Recharts' auto-generated "nice number"
  // ticks on the raw epoch-ms scale — those land on round absolute values
  // that are nowhere near the actual (firstT, lastT) span once converted to
  // minutes, producing garbage labels like "-29938803 min". Same approach as
  // fleet-limit-chart.tsx's X-axis.
  const firstT = stack.points.length > 0 ? stack.points[0].t : 0;
  const lastT = stack.points.length > 0 ? stack.points[stack.points.length - 1].t : 0;
  const xDomain = React.useMemo<[number, number]>(() => [firstT, lastT || 1], [firstT, lastT]);
  const xTicks = React.useMemo(() => {
    if (stack.points.length === 0) return [];
    const spanSeconds = (lastT - firstT) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const out: number[] = [];
    for (let t = firstT; t <= lastT; t += stepMs) out.push(t);
    if (out.length === 0 || out[out.length - 1] !== lastT) out.push(lastT);
    return out;
  }, [stack.points.length, firstT, lastT]);
  const xTickFormatter = React.useCallback(
    (t: number) => `${Math.round((t - firstT) / 1000 / 60)} min`,
    [firstT],
  );

  if (loading) {
    return <ChartSkeleton height={300} />;
  }
  if (error) {
    return <p className="text-fs-label text-status-fail-text">{error}</p>;
  }
  if (!data || data.vcns.length === 0) {
    return <p className="text-fs-label text-text-4">No per-VCN power data recorded.</p>;
  }

  return (
    <div className="grid gap-x-8 gap-y-10 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="h-[clamp(240px,30vw,380px)]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={stack.points} margin={{ top: 4, right: 8, bottom: 4, left: 0 }}>
            <XAxis
              dataKey="t"
              type="number"
              domain={xDomain}
              ticks={xTicks}
              tickFormatter={xTickFormatter}
              {...X_AXIS_PROPS}
            />
            <YAxis width={48} ticks={yTicks} domain={yDomain} tickFormatter={kwTickFormatter} {...AXIS_PROPS} />
            <RechartsTooltip
              content={<VcnStackCrosshairTooltip firstT={firstT} vcnLabel={label} vcnColorOf={vcnColorOf} />}
            />
            {/*
              Every VCN keeps its own permanent spot in the "vcn" stack here,
              hover or not — this backdrop's shape (where each band's top and
              bottom sit) never changes. Pulling the hovered series OUT of
              this stackId instead (an earlier version of this fix) made
              Recharts re-sum the remaining series without it, so every band
              above the hovered one visibly dropped down by that VCN's own
              height — the "entire picture reshapes" bug. Dimming colors here
              is the only hover effect on the backdrop.
            */}
            {visibleTop.map((entry) => (
              <Area
                key={entry.id}
                type="linear"
                dataKey={entry.id}
                stackId="vcn"
                isAnimationActive={false}
                strokeWidth={0.6}
                stroke="var(--chart-well)"
                fill={isHoverVisible ? "var(--line-2)" : vcnColorOf(entry.id)}
              />
            ))}
            {/*
              The hovered VCN's full shape, from 0 up to its own value, drawn
              as a second un-stacked copy on top of the (now dimmed) backdrop
              above. No stackId here on purpose: this is a separate overlay,
              not a replacement for that VCN's slot in the stack, so it adds
              the "see the whole band" view without moving anything else.
            */}
            {isHoverVisible && visibleTop.some((entry) => entry.id === hoveredId) && (
              <Area
                key={`${hoveredId}-hover-overlay`}
                type="linear"
                dataKey={hoveredId as string}
                isAnimationActive={false}
                strokeWidth={1.5}
                stroke={vcnColorOf(hoveredId as string)}
                fill={vcnColorOf(hoveredId as string)}
                fillOpacity={0.75}
              />
            )}
          </AreaChart>
        </ResponsiveContainer>
      </div>

      <div className="flex max-h-[380px] flex-col overflow-y-auto">
        <div className="sticky top-0 grid grid-cols-[12px_80px_minmax(0,1fr)_72px] gap-2 bg-chart-well px-2 pb-1.5 text-fs-caption text-text-4">
          <span />
          <span>VCN</span>
          <span>Model</span>
          <span className="text-right">kWh</span>
        </div>
        {stack.top.map((entry) => {
          const isHidden = hidden.has(entry.id);
          return (
            <button
              key={entry.id}
              type="button"
              data-testid={`vcn-row-${entry.id}`}
              aria-pressed={!isHidden}
              aria-label={`Toggle ${label(entry.id)} line`}
              onMouseEnter={() => setHoveredId(entry.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => onToggle?.(entry.id)}
              className={`grid grid-cols-[12px_80px_minmax(0,1fr)_72px] items-center gap-2 rounded-control px-2 py-[7px] text-left transition-colors duration-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                hoveredId === entry.id ? "bg-surface-3" : ""
              } ${isHidden ? "opacity-35" : ""}`}
            >
              <span
                className="h-3 w-3 rounded-[3px]"
                style={{ background: vcnColorByIndex(vcnIndexById.get(entry.id) ?? 0) }}
              />
              <span className={`truncate font-mono text-fs-caption ${isHidden ? "text-text-4" : "text-text-1"}`}>
                {label(entry.id)}
              </span>
              <span className="truncate text-text-4">{vcnModelMap?.[entry.id] ?? <MissingValue />}</span>
              <span className="text-right tabular-nums text-text-3">{entry.energyKwh.toFixed(3)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export const PerVcnPowerChart = React.memo(PerVcnPowerChartImpl);
