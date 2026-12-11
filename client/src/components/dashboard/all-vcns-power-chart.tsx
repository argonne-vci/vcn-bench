// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * AllVcnsPowerChart — the Live Dashboard's "All VCNs" overlay: every VCN's
 * own metered-power line (dashed, one color per VCN via `vcnColor`) plus the
 * fleet aggregate (solid), on one shared time axis. A sibling to
 * `power-chart.tsx`, not a retrofit — `PowerChartPoint`'s fixed 2-key shape
 * and `React.memo`'d structure don't fit a dynamic N-key dataset, so this
 * reuses the same `chart-theme.ts` scaffold directly instead.
 */
import React from "react";
import {
  ComposedChart,
  Line,
  XAxis,
  YAxis,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
} from "recharts";
import {
  CHART_COLORS,
  PRIMARY_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
  timeTickStep,
  vcnColorByIndex,
} from "@/lib/chart-theme";
import { formatMmSs } from "@/lib/live-dashboard-model";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { AllVcnsPoint } from "@/hooks/use-run-history";

/** Past this many VCNs, colors start repeating/clustering — show a disclosure, never a filter. */
const MANY_VCNS_THRESHOLD = 50;
/** Hover tooltip caps the per-VCN row list here so a huge fleet doesn't render a huge box. */
const MAX_TOOLTIP_ROWS = 12;
/** Sentinel id for the Fleet line in the hidden-lines set — never a real vcnId. */
const FLEET_KEY = "fleetKw";

export interface AllVcnsPowerChartProps {
  points: AllVcnsPoint[];
  vcnIds: string[];
  /** Resolves a raw vcnId to its display label (e.g. the Scenario Builder's vcn_<index>). */
  vcnLabel: (id: string) => string;
  spanS: number;
  nowS: number;
  live: boolean;
}

function buildTicks(spanS: number): number[] {
  if (spanS <= 0) return [0];
  const step = timeTickStep(spanS);
  const ticks: number[] = [];
  for (let t = 0; t <= spanS; t += step) ticks.push(t);
  if (ticks[ticks.length - 1] !== spanS) ticks.push(spanS);
  return ticks;
}

function minuteLabel(tS: number): string {
  return `${Math.round(tS / 60)} min`;
}

interface AllVcnsCrosshairPayloadEntry {
  dataKey?: string;
  value?: number | null;
}

/** Hover readout for the All VCNs chart: time, Fleet total, then each VCN sorted highest-power-first (capped, see MAX_TOOLTIP_ROWS). */
function AllVcnsCrosshairTooltip({
  active,
  label,
  payload,
  vcnLabel,
  vcnColorOf,
}: {
  active?: boolean;
  label?: number;
  payload?: AllVcnsCrosshairPayloadEntry[];
  vcnLabel: (id: string) => string;
  vcnColorOf: (id: string) => string;
}) {
  if (!active || label === undefined || !payload) return null;

  const fleetEntry = payload.find((p) => p.dataKey === "fleetKw");
  const vcnEntries = payload
    .filter(
      (p): p is { dataKey: string; value: number } =>
        p.dataKey !== undefined && p.dataKey !== "fleetKw" && typeof p.value === "number",
    )
    .sort((a, b) => b.value - a.value);
  const shown = vcnEntries.slice(0, MAX_TOOLTIP_ROWS);
  const hiddenCount = vcnEntries.length - shown.length;

  return (
    <div className="flex w-[220px] max-h-[260px] flex-col gap-[3px] overflow-y-auto rounded-control border border-line-3 bg-surface-3 px-2.5 py-2 text-fs-caption tabular-nums">
      <span className="font-medium text-text-1">{formatMmSs(label)}</span>
      <span className="flex justify-between text-text-3">
        <span>Fleet</span>
        <span className="text-data-primary">
          {typeof fleetEntry?.value === "number" ? `${fleetEntry.value.toFixed(2)} kW` : "—"}
        </span>
      </span>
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

function InfoIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="shrink-0 text-text-4"
    >
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 7.25V11.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function AllVcnsPowerChart({ points, vcnIds, vcnLabel, spanS, nowS, live }: AllVcnsPowerChartProps) {
  // Lines hidden by a legend click — FLEET_KEY for the Fleet line, raw vcnId
  // for a VCN line. Local to this chart; resets if the component remounts
  // (e.g. switching away from the "All VCNs" tab and back).
  const [hiddenIds, setHiddenIds] = React.useState<ReadonlySet<string>>(() => new Set());

  const toggleId = React.useCallback((id: string) => {
    setHiddenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Stable color index per vcnId, anchored to the fixed `vcnIds` prop order —
  // never to hide/show toggling, so a VCN's color never changes when sibling
  // VCNs are hidden (RUNDET-01 follow-up: small fleets no longer collapse
  // into 2-3 near-identical hues, since position-based assignment walks the
  // fixed 8-hue categorical order instead of hashing each id independently).
  const vcnIndexById = React.useMemo(() => {
    const m = new Map<string, number>();
    vcnIds.forEach((id, i) => m.set(id, i));
    return m;
  }, [vcnIds]);
  const vcnColorOf = React.useCallback(
    (id: string) => vcnColorByIndex(vcnIndexById.get(id) ?? 0),
    [vcnIndexById],
  );

  const maxValue = React.useMemo(() => {
    let max = 0;
    for (const p of points) {
      if (!hiddenIds.has(FLEET_KEY) && typeof p.fleetKw === "number" && p.fleetKw > max) {
        max = p.fleetKw;
      }
      for (const id of vcnIds) {
        if (hiddenIds.has(id)) continue;
        const v = p[id];
        if (typeof v === "number" && v > max) max = v;
      }
    }
    return max;
  }, [points, vcnIds, hiddenIds]);

  const yTicks = React.useMemo(() => niceTicks(maxValue), [maxValue]);
  const xTicks = React.useMemo(() => buildTicks(spanS), [spanS]);

  return (
    <div className="flex flex-col gap-2">
      <div className="h-[clamp(220px,24vw,320px)] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
            <XAxis
              dataKey="tS"
              type="number"
              domain={[0, spanS]}
              ticks={xTicks}
              tickFormatter={minuteLabel}
              {...X_AXIS_PROPS}
            />
            <YAxis
              width={44}
              domain={[0, yTicks[yTicks.length - 1] ?? "auto"]}
              ticks={yTicks}
              tickFormatter={(v: number) => (v === 0 ? "0 kW" : String(v))}
              {...AXIS_PROPS}
            />
            {live && <ReferenceLine x={nowS} stroke="var(--text-4)" />}
            {vcnIds
              .filter((id) => !hiddenIds.has(id))
              .map((id) => (
                <Line
                  key={id}
                  dataKey={id}
                  name={vcnLabel(id)}
                  stroke={vcnColorOf(id)}
                  strokeWidth={1}
                  strokeDasharray="4 3"
                  fill="none"
                  dot={false}
                  isAnimationActive={false}
                  connectNulls={false}
                />
              ))}
            {!hiddenIds.has(FLEET_KEY) && (
              <Line dataKey="fleetKw" name="Fleet" {...PRIMARY_LINE_PROPS} connectNulls={false} />
            )}
            <RechartsTooltip content={<AllVcnsCrosshairTooltip vcnLabel={vcnLabel} vcnColorOf={vcnColorOf} />} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className="flex items-center gap-2">
        <div
          role="group"
          aria-label="All VCNs legend — click a line to hide or show it"
          className="flex max-h-[88px] flex-1 flex-wrap gap-x-3 gap-y-1 overflow-y-auto"
        >
          <button
            type="button"
            aria-pressed={!hiddenIds.has(FLEET_KEY)}
            aria-label="Toggle Fleet line"
            onClick={() => toggleId(FLEET_KEY)}
            className={`flex cursor-pointer items-center gap-1.5 rounded-sm text-fs-caption transition-colors duration-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
              hiddenIds.has(FLEET_KEY) ? "text-text-4" : "text-text-3 hover:text-text-1"
            }`}
          >
            <span
              className="h-[2px] w-3 shrink-0"
              style={{ backgroundColor: CHART_COLORS.primary, opacity: hiddenIds.has(FLEET_KEY) ? 0.35 : 1 }}
              aria-hidden="true"
            />
            Fleet
          </button>
          {vcnIds.map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={!hiddenIds.has(id)}
              aria-label={`Toggle ${vcnLabel(id)} line`}
              onClick={() => toggleId(id)}
              className={`flex cursor-pointer items-center gap-1.5 rounded-sm text-fs-caption transition-colors duration-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                hiddenIds.has(id) ? "text-text-4" : "text-text-3 hover:text-text-1"
              }`}
            >
              <span
                className="h-[2px] w-3 shrink-0"
                style={{ backgroundColor: vcnColorOf(id), opacity: hiddenIds.has(id) ? 0.35 : 1 }}
                aria-hidden="true"
              />
              {vcnLabel(id)}
            </button>
          ))}
        </div>
        {vcnIds.length > MANY_VCNS_THRESHOLD && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="cursor-help">
                <InfoIcon />
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">
              {vcnIds.length} VCNs shown — colors can look close for very large fleets. Every VCN
              still gets its own line, and hovering the chart lists exact values.
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
