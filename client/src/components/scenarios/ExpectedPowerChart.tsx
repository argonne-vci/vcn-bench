// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ExpectedPowerChart — Phase 50 Plan 07 Task 2 (D-02, PD-50-08).
 *
 * Scenario Detail's "Expected power" chart: a forecast/preview line over
 * `useDemandEnvelope`'s buckets (the same single envelope-computation path
 * the Scenario Builder's physics preview and the scorer baseline share —
 * D-02). A new, small component rather than reusing the Builder's
 * `DemandEnvelopeChart` (PD-50-08): the reference is one cyan line with no
 * stacked areas or setpoint legend, so reusing the Builder's richer chart
 * would visually diverge from the locked reference.
 *
 * Renders identically whether or not the scenario has ever been run — the
 * buckets come entirely from the scenario's own saved configuration, never
 * from run telemetry.
 */
import React from "react";
import { LineChart, Line, XAxis, YAxis, ResponsiveContainer } from "recharts";
import { useDemandEnvelope } from "./preview/useDemandEnvelope";
import type { BuilderState } from "@/lib/scenarioBuilder";
import type { EvModelConfig, ModelEntry } from "@/lib/evModels";
import { PRIMARY_LINE_PROPS, AXIS_PROPS, X_AXIS_PROPS, niceTicks, timeTickStep } from "@/lib/chart-theme";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";

export interface ExpectedPowerChartProps {
  state: BuilderState;
  evModelConfig: EvModelConfig | null;
  modelsMap: Map<string, ModelEntry>;
}

/** "0 kW" on the zero tick; every other tick is a bare number (matches tracking-error-chart.tsx's formatSignedTick precedent). */
function formatKwTick(value: number): string {
  return value === 0 ? "0 kW" : `${value}`;
}

function formatMinuteTick(value: number): string {
  return `${Math.round(value)} min`;
}

export function ExpectedPowerChart({ state, evModelConfig, modelsMap }: ExpectedPowerChartProps) {
  const { buckets, isLoading, error } = useDemandEnvelope(state, evModelConfig, modelsMap);

  const peak = React.useMemo(() => buckets.reduce((m, b) => Math.max(m, b.kw), 0), [buckets]);
  const yTicks = React.useMemo(() => niceTicks(peak), [peak]);
  const yMax = yTicks.length > 0 ? yTicks[yTicks.length - 1] : 0;

  const data = React.useMemo(
    () => buckets.map((b) => ({ tMin: b.t / 60000, kw: b.kw })),
    [buckets],
  );
  const lastTMin = data.length > 0 ? data[data.length - 1].tMin : 0;

  const xTicks = React.useMemo(() => {
    if (data.length === 0 || lastTMin <= 0) return [0];
    const spanSeconds = lastTMin * 60;
    const stepMin = timeTickStep(spanSeconds) / 60;
    const ticks: number[] = [];
    for (let t = 0; t <= lastTMin; t += stepMin) ticks.push(Number(t.toFixed(4)));
    if (ticks[ticks.length - 1] !== lastTMin) ticks.push(Number(lastTMin.toFixed(4)));
    return ticks;
  }, [data.length, lastTMin]);

  const showEmpty = !isLoading && (error != null || buckets.length === 0);

  return (
    <div className="flex flex-col gap-3.5 rounded-panel border border-line-2 bg-chart-well px-[clamp(12px,1.7vw,24px)] pb-10 pt-6">
      <div className="flex flex-wrap items-center gap-2 text-fs-label text-text-3">
        <span className="h-[2px] w-4 flex-none bg-data-primary" aria-hidden="true" />
        <span>Uncurtailed demand</span>
      </div>
      {isLoading ? (
        <ChartSkeleton height={240} />
      ) : showEmpty ? (
        <div className="flex h-[clamp(200px,22vw,280px)] items-center justify-center text-fs-label text-text-4">
          This scenario has no charging sessions to chart.
        </div>
      ) : (
        <div className="h-[clamp(200px,22vw,280px)]">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 4, right: 8, bottom: 4, left: 0 }}>
              <YAxis
                width={48}
                domain={[0, yMax]}
                ticks={yTicks}
                tickFormatter={formatKwTick}
                {...AXIS_PROPS}
              />
              <XAxis
                dataKey="tMin"
                type="number"
                domain={[0, lastTMin]}
                ticks={xTicks}
                tickFormatter={formatMinuteTick}
                {...X_AXIS_PROPS}
              />
              <Line
                dataKey="kw"
                name="Uncurtailed demand"
                {...PRIMARY_LINE_PROPS}
                dot={false}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
