// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * live-panels.tsx — Plan 49-09 Task 1. The side-panel power readouts that
 * accompany `PowerChart`: a live Metered/Limit/Deviation readout (and its
 * done-state Peak-deviation/Time-above-limit/Energy-delivered variant) plus
 * the compact three-readout strip shown above the small power chart. Built
 * from `Live Dashboard v5.dc.html` lines 145-154, 175-176.
 */
import React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MissingValue } from "@/components/missing-value";
import { formatDuration } from "@/lib/format";
import { ABOVE_LIMIT_FRACTION, computeSettledDeviation, formatMmSs } from "@/lib/live-dashboard-model";
import { PowerChart, type PowerChartPoint } from "@/components/dashboard/power-chart";
import type { LimitChange } from "@/hooks/use-run-history";

interface DeviationInfo {
  deviationKw: number;
  overLimit: boolean;
  note: string;
}

function deviationInfo(
  limitKw: number,
  meteredKw: number,
  nowS: number,
  limitChanges: LimitChange[],
): DeviationInfo {
  const deviationKw = meteredKw - limitKw;
  const overLimit = limitKw > 0 && meteredKw > limitKw * (1 + ABOVE_LIMIT_FRACTION);
  if (!overLimit) {
    return { deviationKw, overLimit, note: "within 2% of limit" };
  }
  const pct = limitKw > 0 ? Math.abs((deviationKw / limitKw) * 100) : 0;
  let note = `${pct.toFixed(1)}% above limit`;
  const lastChange = limitChanges.length > 0 ? limitChanges[limitChanges.length - 1] : null;
  if (lastChange) {
    const sinceChangeS = Math.max(0, Math.round(nowS - lastChange.tS));
    note += `, ${sinceChangeS} s after the limit change`;
  }
  return { deviationKw, overLimit, note };
}

function DeviationTrigger({ overLimit }: { overLimit: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={`self-start text-fs-caption underline decoration-dotted underline-offset-[3px] ${
            overLimit ? "text-status-warn" : "text-text-4"
          }`}
        >
          Deviation
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        <span className="font-medium text-text-1">Deviation</span>
        <br />
        Metered minus limit. Amber = more than 2% over. Shrinking after a limit change = settling.
      </TooltipContent>
    </Tooltip>
  );
}

export interface PowerReadoutPanelProps {
  mode: "live" | "done";
  points: PowerChartPoint[];
  limitChanges: LimitChange[];
  nowS: number;
  label?: string;
}

export function PowerReadoutPanel({ mode, points, limitChanges, nowS, label }: PowerReadoutPanelProps) {
  if (mode === "done") {
    const result = computeSettledDeviation(points);
    return (
      <div className="flex flex-col">
        <div className="flex flex-col gap-1 border-b border-line-2 p-5">
          <span className="text-fs-caption text-text-4">Peak deviation (after 30 s settling)</span>
          <span className="text-fs-verdict font-medium tabular-nums text-status-warn">
            {result.peakDeviationKw !== null ? (
              <>
                {result.peakDeviationKw >= 0 ? "+" : ""}
                {result.peakDeviationKw.toFixed(1)}
                <span className="text-fs-panel text-text-4"> kW</span>
              </>
            ) : (
              <MissingValue className="text-status-warn" />
            )}
          </span>
          <span className="text-fs-caption text-text-3">
            {result.peakAtS !== null ? `at ${formatMmSs(result.peakAtS)}` : null}
          </span>
        </div>
        <div className="flex flex-col gap-1 border-b border-line-2 p-5">
          <span className="text-fs-caption text-text-4">Time above limit (&gt;2%, after settling)</span>
          <span className="text-fs-value tabular-nums">{formatDuration(result.timeAboveS)}</span>
        </div>
        <div className="flex flex-col gap-1 p-5">
          <span className="text-fs-caption text-text-4">Energy delivered</span>
          <span className="text-fs-value tabular-nums">
            {result.energyKwh.toFixed(1)}
            <span className="text-fs-panel text-text-4"> kWh</span>
          </span>
        </div>
      </div>
    );
  }

  const last = points.length > 0 ? points[points.length - 1] : null;
  const info = last !== null ? deviationInfo(last.limitKw, last.meteredKw ?? NaN, nowS, limitChanges) : null;
  const hasMetered = last !== null && last.meteredKw !== null;

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-1 border-b border-line-2 p-5">
        <span className="text-fs-caption text-text-4">{label ?? "Metered"}</span>
        <span className="text-fs-verdict font-medium tabular-nums text-data-primary">
          {hasMetered && last ? (
            <>
              {last.meteredKw!.toFixed(2)}
              <span className="text-fs-panel text-text-4"> kW</span>
            </>
          ) : (
            <MissingValue className="text-data-primary" />
          )}
        </span>
      </div>
      <div className="flex flex-col gap-1 border-b border-line-2 p-5">
        <span className="text-fs-caption text-text-4">Limit</span>
        <span className="text-fs-value tabular-nums">
          {last ? (
            <>
              {last.limitKw.toFixed(2)}
              <span className="text-fs-panel text-text-4"> kW</span>
            </>
          ) : (
            <MissingValue />
          )}
        </span>
      </div>
      <div className="flex flex-col gap-1 p-5">
        <DeviationTrigger overLimit={info?.overLimit ?? false} />
        <span
          className={`text-fs-value tabular-nums ${info?.overLimit ? "text-status-warn" : "text-text-1"}`}
        >
          {info && hasMetered ? (
            `${info.deviationKw >= 0 ? "+" : ""}${info.deviationKw.toFixed(2)} kW`
          ) : (
            <MissingValue />
          )}
        </span>
        <span className="text-fs-caption text-text-3">{info && hasMetered ? info.note : null}</span>
      </div>
    </div>
  );
}

export interface SmallPowerPanelProps {
  points: PowerChartPoint[];
  limitChanges: LimitChange[];
  spanS: number;
  nowS: number;
  live: boolean;
}

export function SmallPowerPanel({ points, limitChanges, spanS, nowS, live }: SmallPowerPanelProps) {
  const last = points.length > 0 ? points[points.length - 1] : null;
  const info = last !== null ? deviationInfo(last.limitKw, last.meteredKw ?? NaN, nowS, limitChanges) : null;
  const hasMetered = last !== null && last.meteredKw !== null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-[18px] tabular-nums">
        <div className="flex flex-col gap-0.5">
          <span className="text-fs-caption text-text-4">Metered</span>
          <span className="text-fs-section font-medium text-data-primary">
            {hasMetered && last ? last.meteredKw!.toFixed(2) : <MissingValue className="text-data-primary" />}
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-fs-caption text-text-4">Limit</span>
          <span className="text-fs-section font-medium">{last ? last.limitKw.toFixed(2) : <MissingValue />}</span>
        </div>
        <div className="flex flex-col gap-0.5">
          <DeviationTrigger overLimit={info?.overLimit ?? false} />
          <span
            className={`text-fs-section font-medium ${info?.overLimit ? "text-status-warn" : "text-text-1"}`}
          >
            {info && hasMetered ? (
              `${info.deviationKw >= 0 ? "+" : ""}${info.deviationKw.toFixed(2)}`
            ) : (
              <MissingValue />
            )}
          </span>
        </div>
      </div>
      <PowerChart points={points} limitChanges={limitChanges} spanS={spanS} nowS={nowS} live={live} variant="compact" />
    </div>
  );
}
