// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Login headline-panel scope (LOGIN-01): an animated limit-vs-actual power
 * chart proving the chart-theme module (DSYS-03) on a real production chart.
 * Markup/geometry ports `Login v3.dc.html` lines 77-98; all styling comes
 * from Tailwind v3 keys (Plan 47-01) plus the opt-in exports in
 * `client/src/lib/chart-theme.ts` (Plan 47-03 Task 1). Mounted on the Login
 * page by a later plan.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Bar, BarChart, Line, LineChart, ReferenceDot, ResponsiveContainer, XAxis, YAxis } from "recharts";
import {
  AXIS_PROPS,
  CHART_COLORS,
  LIMIT_LINE_PROPS,
  OVER_LIMIT_BAR_PROPS,
  PRIMARY_LINE_PROPS,
  niceTicks,
} from "@/lib/chart-theme";
import { createScopeSim, type MessageTone, type ScopeSnapshot } from "@/lib/login-scope-sim";

const Y_AXIS_DOMAIN: [number, number] = [0, 150];
const Y_TICKS = niceTicks(Y_AXIS_DOMAIN[1]);
/** Commit a fresh React snapshot at most this often, to bound Recharts re-render cost. */
const COMMIT_INTERVAL_S = 0.1;
/** Clamp a stalled tab's first post-resume frame so the spring doesn't jump. */
const MAX_FRAME_DT_S = 0.05;
const SIM_STEP_S = 1 / 30;
/** Reduced-motion settle: ~16s of simulated activity, past the first schedule change. */
const REDUCED_MOTION_SETTLE_STEPS = 480;
/** Over-limit threshold: bars only render once actual exceeds limit by more than 1 kW. */
const OVER_LIMIT_THRESHOLD_KW = 1;
/** Over-bar height scale: a 20 kW overage fills the strip. */
const OVER_LIMIT_SCALE_KW = 20;
/** Ticker row count — fixed so the card doesn't grow as messages accumulate on mount. */
const LOG_ROW_COUNT = 4;
/** The reference's literal background for the "Over" strip — DESIGN.md has no token for it. */
const OVER_STRIP_BACKGROUND = "#141110";

function formatClock(): string {
  const now = new Date();
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function formatKw(value: number): string {
  return `${value.toFixed(1)} kW`;
}

function formatDeviationKw(value: number): string {
  const sign = value < 0 ? "−" : "+";
  return `${sign}${Math.abs(value).toFixed(1)} kW`;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function yTickFormatter(value: number): string {
  return value === 0 ? "0 kW" : String(value);
}

export function LoginScope() {
  const simRef = useRef(createScopeSim({ clock: formatClock }));
  const [snapshot, setSnapshot] = useState<ScopeSnapshot>(() => simRef.current.snapshot());

  useEffect(() => {
    const sim = simRef.current;

    if (prefersReducedMotion()) {
      sim.settle(REDUCED_MOTION_SETTLE_STEPS);
      setSnapshot(sim.snapshot());
      return undefined;
    }

    let frameId: number;
    let lastFrameTime: number | null = null;
    let simAccumulatorS = 0;
    let sinceCommitS = 0;

    const loop = (now: number) => {
      if (lastFrameTime === null) lastFrameTime = now;
      const frameDtS = Math.min(MAX_FRAME_DT_S, (now - lastFrameTime) / 1000);
      lastFrameTime = now;

      simAccumulatorS += frameDtS;
      sinceCommitS += frameDtS;
      while (simAccumulatorS >= SIM_STEP_S) {
        sim.step(SIM_STEP_S);
        simAccumulatorS -= SIM_STEP_S;
      }

      if (sinceCommitS >= COMMIT_INTERVAL_S) {
        setSnapshot(sim.snapshot());
        sinceCommitS = 0;
      }

      frameId = requestAnimationFrame(loop);
    };

    frameId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frameId);
  }, []);

  const { history, readout, messages } = snapshot;
  const lastIndex = history.length - 1;
  const lastActual = history[lastIndex]?.actual ?? 0;

  const chartData = useMemo(
    () => history.map((point, index) => ({ index, actual: point.actual, limit: point.limit })),
    [history],
  );

  const overData = useMemo(
    () =>
      history.map((point, index) => {
        const over = point.actual - point.limit;
        return {
          index,
          over:
            over > OVER_LIMIT_THRESHOLD_KW
              ? Math.min(100, (over / OVER_LIMIT_SCALE_KW) * 100)
              : 0,
        };
      }),
    [history],
  );

  const deviationClassName =
    readout.deviation > OVER_LIMIT_THRESHOLD_KW ? "text-status-fail-text" : "text-text-1";

  return (
    <div className="flex flex-1 min-w-0 flex-col gap-3.5 rounded-panel border border-line-2 bg-chart-well px-6 py-5">
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <ScopeReadout label="Limit" value={formatKw(readout.limit)} valueClassName="text-chalk" />
        <ScopeReadout label="Actual" value={formatKw(readout.actual)} valueClassName="text-data-primary" />
        <ScopeReadout
          label="Deviation"
          value={formatDeviationKw(readout.deviation)}
          valueClassName={deviationClassName}
        />
        <div className="flex basis-full flex-wrap gap-x-[18px] gap-y-1.5 text-fs-caption text-text-3">
          <ScopeLegendItem label="Limit">
            <span className="inline-block h-0 w-4 border-t-2 border-dashed border-chalk" aria-hidden="true" />
          </ScopeLegendItem>
          <ScopeLegendItem label="Actual">
            <span className="inline-block h-[3px] w-4 rounded-sm bg-data-primary" aria-hidden="true" />
          </ScopeLegendItem>
          <ScopeLegendItem label="Over limit">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-status-fail" aria-hidden="true" />
          </ScopeLegendItem>
        </div>
      </div>

      <div className="flex flex-1 min-w-0 gap-2.5 min-h-[200px]">
        <div className="w-11 flex-none" aria-hidden="true" />
        <div className="relative flex-1 min-w-0">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartData}>
              <YAxis
                domain={Y_AXIS_DOMAIN}
                ticks={Y_TICKS}
                tickFormatter={yTickFormatter}
                width={44}
                orientation="left"
                {...AXIS_PROPS}
              />
              <XAxis dataKey="index" tick={false} tickLine={false} axisLine={AXIS_PROPS.axisLine} />
              <Line dataKey="actual" {...PRIMARY_LINE_PROPS} strokeWidth={2.5} />
              <Line dataKey="limit" {...LIMIT_LINE_PROPS} />
              <ReferenceDot x={lastIndex} y={lastActual} r={1.6} fill={CHART_COLORS.primary} stroke="none" />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="flex gap-2.5 h-9">
        <span className="w-11 flex-none text-right text-fs-caption text-status-fail-text leading-9">Over</span>
        <div className="relative flex-1 rounded-control" style={{ background: OVER_STRIP_BACKGROUND }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={overData} barCategoryGap={0}>
              <YAxis hide domain={[0, 100]} />
              <Bar dataKey="over" {...OVER_LIMIT_BAR_PROPS} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div
        className="grid min-h-24 gap-3 border-t border-line-1 pt-2.5 text-fs-caption"
        style={{ gridTemplateColumns: "76px minmax(0, 1fr)" }}
      >
        {Array.from({ length: LOG_ROW_COUNT }, (_, index) => messages[index]).map((message, index) =>
          message ? (
            <ScopeTickerRow key={`${message.time}-${message.text}-${index}`} message={message} index={index} />
          ) : (
            <ScopeTickerRowPlaceholder key={`placeholder-${index}`} />
          ),
        )}
      </div>
    </div>
  );
}

function ScopeReadout({
  label,
  value,
  valueClassName,
}: {
  label: string;
  value: string;
  valueClassName: string;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-fs-caption text-text-4">{label}</span>
      <span className={`text-fs-value tabular-nums ${valueClassName}`}>{value}</span>
    </div>
  );
}

function ScopeLegendItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      {children}
      {label}
    </span>
  );
}

function ScopeTickerRow({
  message,
  index,
}: {
  message: { time: string; text: string; tone: MessageTone };
  index: number;
}) {
  const opacity = 1 - index * 0.22;
  return (
    <>
      <span className="text-text-4" style={{ opacity }}>
        {message.time}
      </span>
      <span className="truncate text-text-3" style={{ opacity }}>
        {message.text}
      </span>
    </>
  );
}

/** Blank row holding the grid's height so the card doesn't resize as real rows fill in. */
function ScopeTickerRowPlaceholder() {
  return (
    <>
      <span aria-hidden="true">&nbsp;</span>
      <span aria-hidden="true">&nbsp;</span>
    </>
  );
}
