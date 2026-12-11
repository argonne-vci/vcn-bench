// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CompareOverlayChart - v3 Compare "Power" section: a multi-run Recharts
 * LineChart drawn entirely through `@/lib/chart-theme.ts` (DSYS-03) — no
 * Recharts grid, no Area, no gradient defs, strokes only.
 *
 * Colour comes from `runColor(selectionOrder.indexOf(run.id) % 4)` when the
 * optional `selectionOrder` prop is supplied (PD-50-18), falling back to the
 * run's position in `runs` otherwise. This keeps a run's colour stable across
 * a baseline change, which reorders `runs` but not `selectionOrder`.
 *
 * Limit line: one shared dashed chalk line (SHARED_LIMIT_LABEL) when every
 * rendered run shares the same `scenarioId`; otherwise one dashed line per run
 * in that run's own colour at reduced opacity, labelled `{id8} limit`
 * (PD-50-19 — the reference does not model mixed-scenario comparisons).
 *
 * Soft-cap banner appears when runs.length > 5 (D-12, carried over unchanged
 * from Plan 14-06). Empty-state rendered when all runs have no chart-relevant
 * telemetry.
 *
 * Hovering the plot shows a custom crosshair tooltip (`formatElapsed` +
 * per-run kW + Limit). A zero-power run (see `drewNoPower`) gets an in-chart
 * caption rather than an unexplained empty line; the caption continues with
 * an errored-before-charging-started sentence when that run's status is
 * "failed".
 *
 * Plan 50-05 (Phase 50 / Table-Heavy Screens & Scenario Detail). Supersedes
 * the Plan 14-06 Okabe-Ito-palette version.
 */
import React from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import type { TooltipProps } from "recharts";
import {
  buildRunSeries,
  unifyRunSeries,
  normalizePowerSeries,
  type RunSeries,
  type UnifiedRow,
} from "@/lib/compare-builders";
import {
  runColor,
  LIMIT_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
  timeTickStep,
} from "@/lib/chart-theme";
import { MISSING_DASH } from "@/lib/format";
import type { TelemetryEvent } from "@/lib/chart-builders";
import type { Run } from "@shared/schema";

// ── Props ──────────────────────────────────────────────────────────────────────

export interface CompareOverlayChartProps {
  runs: Run[];
  telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }>;
  normalized: boolean;
  /**
   * Run id order from the page's selection flow. When present, a run's colour
   * is `runColor(selectionOrder.indexOf(run.id) % 4)` — never its position in
   * `runs`, which reorders on every baseline change (PD-50-18). Optional so
   * existing callers that have not been updated yet keep working.
   */
  selectionOrder?: string[];
}

/** Legend text + Line name for the single shared limit line (PD-50-19). Defined
 *  once so the acceptance-grep for this exact string matches a single source. */
const SHARED_LIMIT_LABEL = "Limit (same scenario)";

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Colour-ramp index for a run: selectionOrder position, else its runs-array position. */
function colorIndexForRun(runId: string, runs: Run[], selectionOrder?: string[]): number {
  if (selectionOrder) {
    const idx = selectionOrder.indexOf(runId);
    if (idx >= 0) return idx % 4;
  }
  const fallback = runs.findIndex((r) => r.id === runId);
  return (fallback >= 0 ? fallback : 0) % 4;
}

/**
 * "+M:SS from start" crosshair-readout label for a millisecond offset.
 * formatElapsed(0) -> "+0:00 from start"; formatElapsed(125000) -> "+2:05 from start".
 */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `+${minutes}:${String(seconds).padStart(2, "0")} from start`;
}

/** True when a run's metered series never rose above zero (no power drawn). */
function drewNoPower(s: RunSeries): boolean {
  return s.points.every((p) => !(p.actual > 0));
}

// ── Component ─────────────────────────────────────────────────────────────────

export function CompareOverlayChart({
  runs,
  telemetry,
  normalized,
  selectionOrder,
}: CompareOverlayChartProps) {
  // Build per-run series using buildRunSeries + optional normalization
  let series: RunSeries[] = runs
    .map((r) =>
      buildRunSeries(
        {
          id: r.id,
          scenarioName: r.scenarioName ?? "",
          vcnCount: r.vcnCount,
          scenarioId: r.scenarioId ?? null,
        },
        telemetry[r.id]?.events ?? [],
      ),
    )
    .filter((s): s is RunSeries => s !== null);

  // Apply per-VCN normalization BEFORE unifying (each run uses its own vcnCount)
  if (normalized) {
    series = series.map((s) => {
      const run = runs.find((r) => r.id === s.runId);
      if (!run || run.vcnCount <= 0) return s;
      return normalizePowerSeries(s, run.vcnCount);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="m-0 text-fs-section font-normal">Power</h2>
        <span className="text-fs-label text-text-4">Metered power from each run&apos;s start</span>
      </div>

      {/* Soft-cap banner (D-12) */}
      {runs.length > 5 && (
        <div className="rounded-control border border-line-2 bg-surface-2 px-3.5 py-2.5 text-fs-label text-status-warn">
          Power overlay legible up to 5 runs - scorecard above remains comparable for all selected.
        </div>
      )}

      <div className="flex flex-col gap-3.5 rounded-panel border border-line-2 bg-chart-well px-[clamp(12px,1.7vw,24px)] pb-10 pt-5">
        {series.length === 0 ? (
          <p className="text-fs-label text-text-4">
            No power output data available for the selected runs.
          </p>
        ) : (
          <PowerChartBody runs={runs} series={series} selectionOrder={selectionOrder} />
        )}
      </div>
    </div>
  );
}

// ── Chart body (non-empty state) ─────────────────────────────────────────────

interface PowerChartBodyProps {
  runs: Run[];
  series: RunSeries[];
  selectionOrder?: string[];
}

function PowerChartBody({ runs, series, selectionOrder }: PowerChartBodyProps) {
  // Unify onto a shared 1-second grid (carry-forward per run)
  const unifiedData = unifyRunSeries(series, 1);

  // Custom crosshair tooltip content (Run Detail v8.dc.html / fleet-limit-chart.tsx
  // precedent) — per-run kW in the run's own colour, then "Limit".
  function renderTooltip({ active, payload, label }: TooltipProps<number, string>) {
    if (!active || !payload?.length) return null;
    const row = payload[0]?.payload as UnifiedRow | undefined;
    if (!row) return null;
    const t = typeof label === "number" ? label : row.t;
    const limitValue = series.length > 0 ? row[`${series[0].runId}__setpoint`] : undefined;

    return (
      <div className="flex w-[230px] flex-col gap-1.5 rounded-control border border-line-3 bg-surface-3 px-3.5 py-3 text-fs-label tabular-nums">
        <span className="text-fs-caption text-text-3">{formatElapsed(t * 1000)}</span>
        {series.map((s) => {
          const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
          const value = row[`${s.runId}__metered`];
          return (
            <span key={s.runId} className="flex justify-between" style={{ color }}>
              <span className="font-mono">{s.runId.slice(0, 8)}</span>
              <span>{typeof value === "number" ? `${value.toFixed(1)} kW` : MISSING_DASH}</span>
            </span>
          );
        })}
        <span className="flex justify-between text-chalk">
          <span>Limit</span>
          <span>{typeof limitValue === "number" ? `${limitValue.toFixed(1)} kW` : MISSING_DASH}</span>
        </span>
      </div>
    );
  }

  // X-axis max = longest run's end time.
  // WR-05: use reduce over Math.max(...arr) to defend against argument-spread
  // stack overflow if MAX_COMPARE_RUNS ever grows large.
  const maxT = series.reduce(
    (m, s) => Math.max(m, s.points[s.points.length - 1]?.t ?? 0),
    0,
  );

  // PD-50-19: one shared limit line only when every rendered run has the same
  // (possibly null) scenarioId; otherwise one dashed per-run line.
  const allSameScenario = series.every((s) => s.scenarioId === series[0].scenarioId);

  // Y-axis ticks from the max value across every metered + limit column.
  let yMax = 0;
  for (const row of unifiedData) {
    for (const key of Object.keys(row)) {
      if (key === "t") continue;
      const v = row[key];
      if (typeof v === "number" && v > yMax) yMax = v;
    }
  }
  const yTicks = niceTicks(yMax);
  const yDomain: [number, number] = [0, yTicks.length > 0 ? yTicks[yTicks.length - 1] : 1];
  const lastYTick = yTicks.length > 0 ? yTicks[yTicks.length - 1] : undefined;
  const formatYTick = (value: number) => (value === lastYTick ? `${value} kW` : `${value}`);

  // X-axis ticks: elapsed minutes at an even step chosen by timeTickStep.
  const xStep = timeTickStep(maxT);
  const xTicks: number[] = [];
  for (let t = 0; t <= maxT + 1e-9; t += xStep) xTicks.push(Math.round(t));
  if (xTicks.length === 0) xTicks.push(0);
  const formatXTick = (t: number) => `${Math.round(t / 60)} min`;

  return (
    <>
      {/* Legend row — custom markup, not Recharts Legend */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-fs-label text-text-3">
        {series.map((s) => {
          const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
          return (
            <span key={s.runId} className="flex items-center gap-2">
              <span className="inline-block h-[3px] w-[18px] rounded-sm" style={{ background: color }} />
              <span className="font-mono text-fs-caption">{s.runId.slice(0, 8)}</span>
              metered
            </span>
          );
        })}
        {allSameScenario ? (
          <span className="flex items-center gap-2">
            <span
              className="inline-block w-[18px] border-t-2 border-dashed"
              style={{ borderColor: "var(--data-limit)" }}
            />
            {SHARED_LIMIT_LABEL}
          </span>
        ) : (
          series.map((s) => {
            const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
            return (
              <span key={`${s.runId}-limit-legend`} className="flex items-center gap-2">
                <span
                  className="inline-block w-[18px] border-t-2 border-dashed opacity-60"
                  style={{ borderColor: color }}
                />
                <span className="font-mono text-fs-caption">{s.runId.slice(0, 8)}</span>
                limit
              </span>
            );
          })
        )}
      </div>

      <div className="relative h-[clamp(220px,24vw,300px)]" role="img" aria-label={`Power curve overlay for ${runs.length} runs`}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={unifiedData} margin={{ top: 4, right: 16, bottom: 4, left: 0 }}>
            <XAxis
              dataKey="t"
              type="number"
              domain={[0, maxT]}
              ticks={xTicks}
              tickFormatter={formatXTick}
              {...X_AXIS_PROPS}
            />
            <YAxis
              ticks={yTicks}
              domain={yDomain}
              tickFormatter={formatYTick}
              width={48}
              {...AXIS_PROPS}
            />
            <Tooltip
              cursor={{ stroke: "var(--text-3)", strokeWidth: 1 }}
              isAnimationActive={false}
              content={renderTooltip}
            />

            {allSameScenario ? (
              <Line
                dataKey={`${series[0].runId}__setpoint`}
                name={SHARED_LIMIT_LABEL}
                {...LIMIT_LINE_PROPS}
                connectNulls={false}
              />
            ) : (
              series.map((s) => {
                const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
                return (
                  <Line
                    key={`${s.runId}-limit`}
                    dataKey={`${s.runId}__setpoint`}
                    name={`${s.runId.slice(0, 8)} limit`}
                    stroke={color}
                    strokeWidth={1.5}
                    strokeDasharray="6 4"
                    strokeOpacity={0.6}
                    fill="none"
                    dot={false}
                    isAnimationActive={false}
                    connectNulls={false}
                  />
                );
              })
            )}

            {series.map((s) => {
              const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
              return (
                <Line
                  key={`${s.runId}-metered`}
                  dataKey={`${s.runId}__metered`}
                  name={`${s.runId.slice(0, 8)} metered`}
                  stroke={color}
                  strokeWidth={2.5}
                  dot={false}
                  isAnimationActive={false}
                  connectNulls={false}
                />
              );
            })}
          </LineChart>
        </ResponsiveContainer>

        {series.filter(drewNoPower).map((s) => {
          const run = runs.find((r) => r.id === s.runId);
          const color = runColor(colorIndexForRun(s.runId, runs, selectionOrder));
          const errored = run?.status === "failed" ? " The run errored before charging started." : "";
          return (
            <span
              key={`${s.runId}-nopower`}
              className="pointer-events-none absolute bottom-2 left-3 bg-chart-well px-1 text-fs-caption"
              style={{ color }}
            >
              {`${s.runId.slice(0, 8)} drew no power.`}{errored}
            </span>
          );
        })}
      </div>
    </>
  );
}
