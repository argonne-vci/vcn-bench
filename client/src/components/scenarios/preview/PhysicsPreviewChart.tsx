// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * PhysicsPreviewChart — CSMS-injection mode's Power preview. Migrated onto
 * `chart-theme.ts` in Plan 51-10 (PD-51-04, BUILD-01 / ROADMAP criterion 3):
 * same v3 panel shell as the Fleet-mode `DemandEnvelopeChart` ("Power
 * preview" heading, single "Aggregate power" legend item, one cyan line, no
 * grid, m:ss axis ticks, y-axis in the label column), but with no new
 * series — this chart has only `kw`, no Expected/Limit/Uncurtailed overlay.
 *
 * Unlike the Fleet chart (which drops its Recharts tooltip for the reference
 * hover box driven by shared hover state), this chart KEEPS its existing
 * Recharts `Tooltip`, re-themed with `RECHARTS_TOOLTIP` — see the code
 * comment above the `Tooltip` element below for the rationale. This is
 * intentional, not an oversight: the physics chart is not in the locked
 * reference screen (UI-SPEC backstop row), has a single series, and is not
 * part of D-02's shared hover state (which names the reference's Power
 * preview — the Fleet chart). Neither chart's pointer tooltip is keyboard-
 * reachable today, so neither loses accessibility; the Fleet chart's values
 * are additionally reachable via the keyboard-focusable Script rows and KPI
 * strip. Wiring this chart into the shared hover state would be new
 * behaviour outside the reskin, so it is not done here.
 */
import React from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip } from "recharts";
import { RECHARTS_TOOLTIP } from "@/lib/recharts-tooltip";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";
import { useContainerWidth } from "./useContainerWidth.js";
import {
  PRIMARY_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
  timeTickStep,
} from "@/lib/chart-theme";
import { formatScenarioClock } from "@/lib/builder-time";

interface PreviewPoint {
  t: number; // time in milliseconds from scenario start
  kw: number; // aggregate power in kW
}

interface PhysicsPreviewChartProps {
  points: PreviewPoint[] | undefined;
  isLoading: boolean;
  error: Error | null;
  timeRangeMs: { start: number; end: number };
  /** Reserves space for the Y-axis so the plot aligns with the Fleet-mode
   * chart's 190px timeline label column (Plan 51-02). */
  labelWidth?: number;
}

/** "0 kW" on the zero tick; every other tick is a bare number. */
function formatKwTick(value: number): string {
  return value === 0 ? "0 kW" : `${value}`;
}

export function PhysicsPreviewChart({
  points,
  isLoading,
  error,
  timeRangeMs,
  labelWidth = 190,
}: PhysicsPreviewChartProps) {
  const hasPoints = points != null && points.length > 0;
  const [containerRef, containerWidth] = useContainerWidth();

  const yMax = React.useMemo(() => {
    let max = 0;
    for (const p of points ?? []) if (p.kw > max) max = p.kw;
    return max;
  }, [points]);
  const yTicks = React.useMemo(() => niceTicks(yMax), [yMax]);
  const yDomain = React.useMemo<[number, number]>(
    () => [0, yTicks.length > 0 ? yTicks[yTicks.length - 1] : 0],
    [yTicks],
  );

  const xTicks = React.useMemo(() => {
    const spanSeconds = (timeRangeMs.end - timeRangeMs.start) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const ticks: number[] = [];
    for (let t = timeRangeMs.start; t < timeRangeMs.end; t += stepMs) {
      ticks.push(t);
    }
    if (ticks[ticks.length - 1] !== timeRangeMs.end) ticks.push(timeRangeMs.end);
    return ticks;
  }, [timeRangeMs.start, timeRangeMs.end]);

  return (
    <div
      className="rounded-panel border border-line-2 bg-chart-well overflow-hidden"
      data-testid="physics-preview"
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3.5 border-b border-line-1">
        <h2 className="m-0 text-fs-section font-normal">Power preview</h2>
        <div className="flex items-center gap-2 text-fs-label text-text-3">
          <span className="h-[3px] w-[18px] rounded-sm bg-data-primary" aria-hidden="true" />
          <span>Aggregate power</span>
        </div>
      </div>

      <div ref={containerRef} className="relative h-[260px] pt-5 pr-6 pb-9">
        {error ? (
          <div
            role="alert"
            className="flex h-full items-center justify-center text-fs-label text-status-fail-text"
          >
            {error.message || "Preview failed"}
          </div>
        ) : isLoading && !hasPoints ? (
          <ChartSkeleton height={204} yAxisWidth={labelWidth} leftPadding={0} />
        ) : !hasPoints ? (
          <div className="flex h-full items-center justify-center text-fs-label text-text-4">
            Add blocks to see power preview
          </div>
        ) : containerWidth > 0 ? (
          <LineChart
            width={containerWidth}
            height={204}
            data={points}
            margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
          >
            <YAxis
              width={labelWidth}
              domain={yDomain}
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
            {/* PD-51-18: kept, re-themed — see file header for why this
                chart's pointer tooltip is not replaced by the shared hover
                box the Fleet chart uses. */}
            <Tooltip
              formatter={(val: number) => [`${val.toFixed(1)} kW`, "Aggregate power"]}
              labelFormatter={(t: number) => `t+${formatScenarioClock(t)}`}
              contentStyle={RECHARTS_TOOLTIP.contentStyle}
              labelStyle={RECHARTS_TOOLTIP.labelStyle}
              itemStyle={RECHARTS_TOOLTIP.itemStyle}
            />
            <Line
              dataKey="kw"
              name="Aggregate power"
              type="monotone"
              {...PRIMARY_LINE_PROPS}
            />
          </LineChart>
        ) : null}
      </div>
    </div>
  );
}

void React; // tsc-help for the implicit JSX runtime
