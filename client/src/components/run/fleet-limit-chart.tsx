// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The Fleet power vs limit chart, Over-limit lane and breach table (Run
 * Detail Power section, RUNDET-01). Markup/geometry port of
 * `Run Detail v8.dc.html:88-107`, drawn entirely through `@/lib/chart-theme.ts`
 * (DSYS-03) — no Recharts grid, no Area fill, no gradient defs, strokes only.
 *
 * Crosshair pinning (this file, Task 2) is a second, independent readout from
 * the hover `Tooltip` added in Task 1: clicking a breach table row pins a
 * plain, absolutely-positioned readout div for the nearest sample and draws a
 * `ReferenceLine` at that timestamp; moving the mouse over the chart clears
 * the pin (`Run Detail v8.dc.html:283`).
 */
import React from "react";
import {
  Bar, BarChart, ComposedChart, Line, ReferenceLine, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from "recharts";
import type { TooltipProps } from "recharts";
import {
  LIMIT_LINE_PROPS, PRIMARY_LINE_PROPS, SECONDARY_LINE_PROPS, OVER_LIMIT_BAR_PROPS,
  AXIS_PROPS, X_AXIS_PROPS, niceTicks, timeTickStep, kwTickFormatter,
} from "@/lib/chart-theme";
import { MISSING_DASH, formatDuration } from "@/lib/format";
import {
  BREACH_TABLE_ROWS, type FleetSample, type BreachPeriod,
} from "@/lib/power-analysis";

function formatClock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** The Limit/Metered/Actual/Over limit rows shared by the hover tooltip and the pinned readout. */
function ReadoutRows({ sample }: { sample: FleetSample }) {
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div className="flex items-center justify-between text-text-3">
        <span>Limit</span>
        <span className="text-chalk">{sample.limit.toFixed(1)} kW</span>
      </div>
      <div className="flex items-center justify-between text-text-3">
        <span>Metered</span>
        <span className="text-data-primary">
          {sample.metered != null ? `${sample.metered.toFixed(1)} kW` : MISSING_DASH}
        </span>
      </div>
      <div className="flex items-center justify-between text-text-3">
        <span>Actual</span>
        <span className="text-data-secondary">
          {sample.actual != null ? `${sample.actual.toFixed(1)} kW` : MISSING_DASH}
        </span>
      </div>
      <div className="flex items-center justify-between text-text-3">
        <span>Over limit</span>
        <span className={sample.overKw > 0 ? "text-status-fail-text" : "text-text-4"}>
          {sample.overKw > 0 ? `+${sample.overKw.toFixed(1)} kW` : MISSING_DASH}
        </span>
      </div>
    </div>
  );
}

/** Custom crosshair readout (`Run Detail v8.dc.html:97`): time, Limit, Metered, Actual, Over limit. */
function FleetChartTooltip({ active, payload, label }: TooltipProps<number, string>) {
  if (!active || !payload?.length) return null;
  const sample = payload[0]?.payload as FleetSample | undefined;
  if (!sample) return null;
  const time = typeof label === "number" ? formatClock(label) : String(label);

  return (
    <div className="w-[230px] rounded-control border border-line-3 bg-surface-3 px-4 py-3.5 text-fs-label tabular-nums">
      <div className="text-fs-caption text-text-3">{time}</div>
      <ReadoutRows sample={sample} />
    </div>
  );
}

export interface FleetLimitChartProps {
  samples: FleetSample[];
  pinnedT: number | null;
  onPin: (t: number | null) => void;
  /** Line keys ("limit" | "metered" | "actual") hidden via the legend toggle. */
  hiddenIds?: ReadonlySet<string>;
}

const EMPTY_HIDDEN: ReadonlySet<string> = new Set();

function nearestSample(samples: FleetSample[], t: number): FleetSample | null {
  if (samples.length === 0) return null;
  let nearest = samples[0];
  let nearestDist = Math.abs(samples[0].t - t);
  for (const s of samples) {
    const d = Math.abs(s.t - t);
    if (d < nearestDist) {
      nearest = s;
      nearestDist = d;
    }
  }
  return nearest;
}

function FleetLimitChartImpl({ samples, pinnedT, onPin, hiddenIds }: FleetLimitChartProps) {
  const hidden = hiddenIds ?? EMPTY_HIDDEN;

  const yMax = React.useMemo(() => {
    let max = 0;
    for (const s of samples) {
      if (!hidden.has("limit") && s.limit > max) max = s.limit;
      if (!hidden.has("metered") && s.metered != null && s.metered > max) max = s.metered;
      if (!hidden.has("actual") && s.actual != null && s.actual > max) max = s.actual;
    }
    return max;
  }, [samples, hidden]);

  const yTicks = React.useMemo(() => niceTicks(yMax), [yMax]);
  const yDomain = React.useMemo<[number, number]>(
    () => [0, yTicks.length > 0 ? yTicks[yTicks.length - 1] : 1],
    [yTicks],
  );
  const xDomain = React.useMemo<[number, number]>(() => {
    if (samples.length === 0) return [0, 1];
    return [samples[0].t, samples[samples.length - 1].t];
  }, [samples]);

  const firstT = samples.length > 0 ? samples[0].t : 0;
  const lastT = samples.length > 0 ? samples[samples.length - 1].t : 0;
  const xTicks = React.useMemo(() => {
    if (samples.length === 0) return [];
    const spanSeconds = (lastT - firstT) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const out: number[] = [];
    for (let t = firstT; t <= lastT; t += stepMs) out.push(t);
    if (out.length === 0 || out[out.length - 1] !== lastT) out.push(lastT);
    return out;
  }, [samples.length, firstT, lastT]);
  const xTickFormatter = React.useCallback(
    (t: number) => `${Math.round((t - firstT) / 1000 / 60)} min`,
    [firstT],
  );

  const pinnedSample = React.useMemo(
    () => (pinnedT != null ? nearestSample(samples, pinnedT) : null),
    [pinnedT, samples],
  );

  const pinnedIsRightAligned = React.useMemo(() => {
    if (pinnedSample == null) return false;
    const span = xDomain[1] - xDomain[0];
    if (span <= 0) return false;
    return (pinnedSample.t - xDomain[0]) / span > 0.75;
  }, [pinnedSample, xDomain]);

  // Reference :283 — moving the mouse over the plot clears an existing pin.
  function handleMouseMove() {
    if (pinnedT != null) onPin(null);
  }

  return (
    <div className="relative h-[clamp(240px,30vw,380px)]">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart
          data={samples}
          syncId="runPower"
          margin={{ top: 4, right: 8, bottom: 4, left: 0 }}
          onMouseMove={handleMouseMove}
        >
          <XAxis
            dataKey="t"
            type="number"
            domain={xDomain}
            ticks={xTicks}
            tickFormatter={xTickFormatter}
            {...X_AXIS_PROPS}
          />
          <YAxis
            width={48}
            ticks={yTicks}
            domain={yDomain}
            tickFormatter={kwTickFormatter}
            {...AXIS_PROPS}
          />
          <Tooltip content={<FleetChartTooltip />} />
          {!hidden.has("limit") && <Line dataKey="limit" name="Limit" {...LIMIT_LINE_PROPS} />}
          {!hidden.has("metered") && (
            <Line dataKey="metered" name="Metered" {...PRIMARY_LINE_PROPS} connectNulls={false} />
          )}
          {!hidden.has("actual") && (
            <Line dataKey="actual" name="Actual" {...SECONDARY_LINE_PROPS} connectNulls={false} />
          )}
          {pinnedT != null && <ReferenceLine x={pinnedT} stroke="var(--text-3)" />}
        </ComposedChart>
      </ResponsiveContainer>
      {pinnedSample && (
        <div
          data-testid="pinned-readout"
          className="pointer-events-none absolute top-0 w-[230px] rounded-control border border-line-3 bg-surface-3 px-4 py-3.5 text-fs-label tabular-nums"
          style={pinnedIsRightAligned ? { right: 12 } : { left: 12 }}
        >
          <div className="text-fs-caption text-text-3">{formatClock(pinnedSample.t)}</div>
          <ReadoutRows sample={pinnedSample} />
        </div>
      )}
    </div>
  );
}

/** Keeps this chart from re-rendering when unrelated PowerSection state changes (F101). */
export const FleetLimitChart = React.memo(FleetLimitChartImpl);

export interface OverLimitLaneProps {
  samples: FleetSample[];
}

/** 56px bar strip under the fleet chart (`Run Detail v8.dc.html:100-106`), synced to the same x-axis. */
function OverLimitLaneImpl({ samples }: OverLimitLaneProps) {
  const maxOverKw = React.useMemo(() => {
    let max = 10;
    for (const s of samples) if (s.overKw > max) max = s.overKw;
    return max;
  }, [samples]);

  const firstT = samples.length > 0 ? samples[0].t : 0;
  const lastT = samples.length > 0 ? samples[samples.length - 1].t : 0;

  const ticks = React.useMemo(() => {
    if (samples.length === 0) return [];
    const spanSeconds = (lastT - firstT) / 1000;
    const stepMs = timeTickStep(spanSeconds) * 1000;
    const out: number[] = [];
    for (let t = firstT; t <= lastT; t += stepMs) out.push(t);
    if (out.length === 0 || out[out.length - 1] !== lastT) out.push(lastT);
    return out;
  }, [samples.length, firstT, lastT]);

  const tickFormatter = React.useCallback(
    (t: number) => `${Math.round((t - firstT) / 1000 / 60)} min`,
    [firstT],
  );

  return (
    <div className="mt-1 flex h-14 gap-2.5">
      <div className="flex w-12 flex-none flex-col items-end justify-center text-right text-fs-caption leading-[1.2] text-status-fail-text">
        <span>Over</span>
        <span>limit</span>
      </div>
      <div className="relative min-w-0 flex-1 rounded-control bg-surface-1">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={samples} syncId="runPower" margin={{ top: 4, right: 8, bottom: 4, left: 0 }}>
            <YAxis hide domain={[0, maxOverKw]} />
            <XAxis
              dataKey="t"
              type="number"
              domain={[firstT, lastT]}
              ticks={ticks}
              tickFormatter={tickFormatter}
              {...X_AXIS_PROPS}
            />
            <Bar dataKey="overKw" {...OVER_LIMIT_BAR_PROPS} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

export const OverLimitLane = React.memo(OverLimitLaneImpl);

export interface BreachTableProps {
  periods: BreachPeriod[];
  pinnedT: number | null;
  onPin: (t: number) => void;
}

/** The breach table (`Run Detail v8.dc.html:107`) — unconditionally rendered, even at 0 periods. */
function BreachTableImpl({ periods, pinnedT, onPin }: BreachTableProps) {
  const maxPeak = React.useMemo(
    () => periods.reduce((max, p) => Math.max(max, p.peakOverKw), 0),
    [periods],
  );
  const shown = periods.slice(0, BREACH_TABLE_ROWS);
  const gridCols = "grid-cols-[88px_56px_minmax(0,1fr)] sm:grid-cols-[160px_96px_minmax(0,1fr)]";

  return (
    <div className="mt-10 flex flex-col border-t border-line-2 pt-4">
      <div className="flex items-baseline gap-3 pb-2">
        <h3 className="m-0 text-fs-body font-normal">
          {periods.length === 1 ? "1 period over the limit" : `${periods.length} periods over the limit`}
        </h3>
        <span className="text-fs-label text-text-4">Largest first</span>
      </div>
      <div className={`grid ${gridCols} gap-4 px-2 py-1.5 text-fs-caption text-text-4`}>
        <span>Started</span>
        <span className="text-right">Lasted</span>
        <span>Over the limit by</span>
      </div>
      {shown.map((period) => {
        const pinned = pinnedT != null && pinnedT >= period.startT && pinnedT <= period.endT;
        const barWidth = Math.max(4, (period.peakOverKw / (maxPeak || 1)) * 240);
        const duration = formatDuration((period.lastedMs) / 1000);
        return (
          <button
            key={period.startT}
            type="button"
            onClick={() => onPin(period.peakT)}
            aria-pressed={pinned ? "true" : "false"}
            aria-label={`Over the limit by ${period.peakOverKw.toFixed(1)} kW from ${formatClock(period.startT)}, lasted ${duration}`}
            className={`grid ${gridCols} items-center gap-4 rounded-control p-2 text-left text-fs-label hover:bg-surface-3 ${pinned ? "bg-surface-3" : ""}`}
          >
            <span className="text-fs-caption">{formatClock(period.startT)}</span>
            <span className="text-right text-text-3">{duration}</span>
            <span className="flex items-center gap-3">
              <span
                className="h-2 rounded-[2px] bg-status-fail"
                style={{ width: `${barWidth}px` }}
              />
              <span className="text-status-fail-text">{`+${period.peakOverKw.toFixed(1)} kW`}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export const BreachTable = React.memo(BreachTableImpl);
