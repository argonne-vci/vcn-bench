// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * PowerChart — Plan 49-09 Task 1. History-fed power-vs-limit chart drawn
 * through `chart-theme.ts` (DSYS-03): dashed chalk limit, cyan metered,
 * strokes only, no Recharts grid, a dotted chalk line per fleet limit
 * change, a "now" line while live, a faint not-yet-reached region when the
 * run's duration is known, and (full variant only) a crosshair readout
 * listing time/Limit/Metered/Deviation. Built from
 * `Live Dashboard v5.dc.html` lines 93-122, 144-154, 165-185 and the
 * embedded `Component` JS's hover/series logic (lines 108, 144, 168).
 */
import React from "react";
import {
  ComposedChart,
  Line,
  XAxis,
  YAxis,
  ReferenceLine,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import {
  CHART_COLORS,
  LIMIT_LINE_PROPS,
  PRIMARY_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
  timeTickStep,
} from "@/lib/chart-theme";
import { ABOVE_LIMIT_FRACTION, formatMmSs } from "@/lib/live-dashboard-model";
import type { LimitChange } from "@/hooks/use-run-history";

export interface PowerChartPoint {
  tS: number;
  limitKw: number;
  meteredKw: number | null;
}

export interface PowerChartProps {
  points: PowerChartPoint[];
  limitChanges: LimitChange[];
  spanS: number;
  nowS: number;
  live: boolean;
  variant?: "full" | "compact";
}

/** X-axis tick values spaced by `timeTickStep(spanS)`, always ending at `spanS`. */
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

interface CrosshairPayloadEntry {
  dataKey?: string;
  value?: number | null;
}

function CrosshairTooltip({
  active,
  label,
  payload,
}: {
  active?: boolean;
  label?: number;
  payload?: CrosshairPayloadEntry[];
}) {
  if (!active || label === undefined || !payload) return null;
  const limitEntry = payload.find((p) => p.dataKey === "limitKw");
  const meteredEntry = payload.find((p) => p.dataKey === "meteredKw");
  const limitKw = limitEntry?.value ?? null;
  const meteredKw = meteredEntry?.value ?? null;
  const deviationKw = meteredKw !== null && limitKw !== null ? meteredKw - limitKw : null;
  const overLimit =
    deviationKw !== null && limitKw !== null && meteredKw !== null
      ? meteredKw > limitKw * (1 + ABOVE_LIMIT_FRACTION)
      : false;

  return (
    <div className="flex w-[190px] flex-col gap-[3px] rounded-control border border-line-3 bg-surface-3 px-2.5 py-2 text-fs-caption tabular-nums">
      <span className="font-medium text-text-1">{formatMmSs(label)}</span>
      <span className="flex justify-between text-text-3">
        <span>Limit</span>
        <span className="text-text-1">{limitKw !== null ? `${limitKw.toFixed(2)} kW` : "—"}</span>
      </span>
      <span className="flex justify-between text-text-3">
        <span>Metered</span>
        <span className="text-data-primary">
          {meteredKw !== null ? `${meteredKw.toFixed(2)} kW` : "—"}
        </span>
      </span>
      <span className="flex justify-between text-text-3">
        <span>Deviation</span>
        <span className={overLimit ? "text-status-warn" : "text-text-1"}>
          {deviationKw !== null
            ? `${deviationKw >= 0 ? "+" : ""}${deviationKw.toFixed(2)} kW`
            : "—"}
        </span>
      </span>
    </div>
  );
}

export const PowerChart = React.memo(function PowerChart({
  points,
  limitChanges,
  spanS,
  nowS,
  live,
  variant = "full",
}: PowerChartProps) {
  const isCompact = variant === "compact";

  const maxValue = React.useMemo(() => {
    let max = 0;
    for (const p of points) {
      if (p.limitKw > max) max = p.limitKw;
      if (p.meteredKw !== null && p.meteredKw > max) max = p.meteredKw;
    }
    return max;
  }, [points]);

  const yTicks = React.useMemo(() => niceTicks(maxValue), [maxValue]);
  const xTicks = React.useMemo(() => buildTicks(spanS), [spanS]);
  const showNotYetReached = spanS > nowS;

  return (
    <div className={isCompact ? "h-[120px] w-full" : "h-[clamp(220px,24vw,320px)] w-full"}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={points} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
          <XAxis
            dataKey="tS"
            type="number"
            domain={[0, spanS]}
            ticks={isCompact ? [] : xTicks}
            tickFormatter={minuteLabel}
            hide={isCompact}
            {...X_AXIS_PROPS}
          />
          <YAxis
            width={isCompact ? 0 : 44}
            domain={[0, yTicks[yTicks.length - 1] ?? "auto"]}
            ticks={isCompact ? [] : yTicks}
            tickFormatter={(v: number) => (v === 0 ? "0 kW" : String(v))}
            hide={isCompact}
            {...AXIS_PROPS}
          />
          {showNotYetReached && (
            <ReferenceArea x1={nowS} x2={spanS} fill="var(--chalk)" fillOpacity={0.022} />
          )}
          {!isCompact &&
            limitChanges.map((change, i) => (
              <ReferenceLine
                key={i}
                x={change.tS}
                stroke={CHART_COLORS.command}
                strokeDasharray="1 3"
                strokeOpacity={0.6}
                // Only the most recent change gets a text label — one per
                // segment stacked at the same insideTopLeft spot is
                // unreadable when limit changes land close together (e.g.
                // during enrollment ramp-up). The current value is already
                // shown in the Limit stat tile beside the chart.
                label={
                  i === limitChanges.length - 1
                    ? {
                        value: `Limit ${change.toKw.toFixed(2)} kW`,
                        fill: "var(--chalk)",
                        fontSize: 13,
                        position: "insideTopLeft",
                      }
                    : undefined
                }
              />
            ))}
          {live && (
            <ReferenceLine
              x={nowS}
              stroke="var(--text-4)"
              label={
                isCompact
                  ? undefined
                  : { value: "now", fill: "var(--text-3)", fontSize: 13, position: "insideBottomLeft" }
              }
            />
          )}
          <Line dataKey="limitKw" name="Limit" {...LIMIT_LINE_PROPS} />
          <Line
            dataKey="meteredKw"
            name="Metered"
            {...PRIMARY_LINE_PROPS}
            connectNulls={false}
          />
          {!isCompact && <Tooltip content={<CrosshairTooltip />} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
});
