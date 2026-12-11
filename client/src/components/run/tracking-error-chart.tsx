// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The Tracking error tab (Run Detail Power section, RUNDET-01): signed
 * `actual - limit` bars around a zero line. Markup/geometry port of
 * `Run Detail v8.dc.html:110-119`.
 *
 * UI-SPEC resolved inconsistency #1: the reference's own hover-readout logic
 * uses a leftover light-violet hex for a negative deviation
 * (`Run Detail v8.dc.html:258`) — `DESIGN.md` forbids violet entirely, and the
 * same file already defines the correct colour for this exact semantic two
 * lines away (its own `VIOLET` constant, used correctly for `devBars`). This
 * chart uses `CHART_COLORS.under` (the same token) everywhere, including the
 * tooltip text — never violet.
 */
import React from "react";
import {
  Bar, BarChart, Cell, ReferenceLine, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from "recharts";
import type { TooltipProps } from "recharts";
import {
  CHART_COLORS, ZERO_LINE_PROPS, AXIS_PROPS, X_AXIS_PROPS, niceTicks, timeTickStep,
} from "@/lib/chart-theme";

function formatClock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** "+60", "0 kW", "−30" — U+2212 minus sign, never a hyphen. */
function formatSignedTick(value: number): string {
  if (value === 0) return "0 kW";
  return value > 0 ? `+${value}` : `−${Math.abs(value)}`;
}

function formatSignedKw(value: number): string {
  return value >= 0 ? `+${value.toFixed(1)} kW` : `−${Math.abs(value).toFixed(1)} kW`;
}

interface DeviationPoint {
  t: number;
  deviationKw: number;
}

/** Custom readout (same box as the Fleet tab's), one row: "Actual − limit". */
function TrackingTooltip({ active, payload, label }: TooltipProps<number, string>) {
  if (!active || !payload?.length) return null;
  const point = payload[0]?.payload as DeviationPoint | undefined;
  if (!point) return null;
  const time = typeof label === "number" ? formatClock(label) : String(label);

  return (
    <div className="w-[230px] rounded-control border border-line-3 bg-surface-3 px-4 py-3.5 text-fs-label tabular-nums">
      <div className="text-fs-caption text-text-3">{time}</div>
      <div className="mt-2 flex items-center justify-between text-text-3">
        <span>Actual − limit</span>
        <span className={point.deviationKw > 0 ? "text-status-fail-text" : "text-data-under"}>
          {formatSignedKw(point.deviationKw)}
        </span>
      </div>
    </div>
  );
}

export interface TrackingErrorChartProps {
  points: DeviationPoint[];
}

function TrackingErrorChartImpl({ points }: TrackingErrorChartProps) {
  const m = React.useMemo(() => {
    let maxAbs = 0;
    for (const p of points) if (Math.abs(p.deviationKw) > maxAbs) maxAbs = Math.abs(p.deviationKw);
    const ticks = niceTicks(maxAbs);
    const last = ticks.length > 0 ? ticks[ticks.length - 1] : 0;
    return Math.max(1, last);
  }, [points]);

  const yDomain = React.useMemo<[number, number]>(() => [-m, m], [m]);
  const yTicks = React.useMemo(() => [m, m / 2, 0, -m / 2, -m], [m]);

  const firstT = points.length > 0 ? points[0].t : 0;
  const lastT = points.length > 0 ? points[points.length - 1].t : 0;

  const xTicks = React.useMemo(() => {
    if (points.length === 0) return [];
    const spanSeconds = (lastT - firstT) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const out: number[] = [];
    for (let t = firstT; t <= lastT; t += stepMs) out.push(t);
    if (out.length === 0 || out[out.length - 1] !== lastT) out.push(lastT);
    return out;
  }, [points.length, firstT, lastT]);

  const xTickFormatter = React.useCallback(
    (t: number) => `${Math.round((t - firstT) / 1000 / 60)} min`,
    [firstT],
  );

  return (
    <div className="h-[clamp(240px,30vw,380px)]">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={points} margin={{ top: 4, right: 8, bottom: 4, left: 0 }}>
          <YAxis
            width={48}
            domain={yDomain}
            ticks={yTicks}
            tickFormatter={formatSignedTick}
            {...AXIS_PROPS}
          />
          <XAxis
            dataKey="t"
            type="number"
            domain={[firstT, lastT]}
            ticks={xTicks}
            tickFormatter={xTickFormatter}
            {...X_AXIS_PROPS}
          />
          <Tooltip content={<TrackingTooltip />} />
          <ReferenceLine y={0} {...ZERO_LINE_PROPS} />
          <Bar dataKey="deviationKw" isAnimationActive={false}>
            {points.map((p) => (
              <Cell
                key={p.t}
                fill={p.deviationKw > 0 ? CHART_COLORS.overLimit : CHART_COLORS.under}
              />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Keeps this chart from re-rendering when unrelated PowerSection state changes (F101). */
export const TrackingErrorChart = React.memo(TrackingErrorChartImpl);
