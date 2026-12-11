// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * DisaggregationChart - Overlay chart showing original aggregate (solid) vs
 * generated sum (dashed) curves, plus a fit quality badge.
 */
import React from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import type { AggregatePoint } from "../../../lib/disaggregate.js";
import { MISSING_DASH } from "@/lib/format";

interface DisaggregationChartProps {
  originalCurve: AggregatePoint[];
  generatedSum: AggregatePoint[];
  fitQuality: number;
}

interface ChartPoint {
  t: number;
  original: number | undefined;
  generated: number | undefined;
}

function mergeByTimestamp(
  original: AggregatePoint[],
  generated: AggregatePoint[]
): ChartPoint[] {
  // Build merged array: t from original curve, add generated values by index
  // Both arrays share the same timestamps (same CSV source), so merge by index
  const len = Math.max(original.length, generated.length);
  const result: ChartPoint[] = [];

  for (let i = 0; i < len; i++) {
    const orig = original[i];
    const gen = generated[i];
    result.push({
      t: orig?.t ?? gen?.t ?? i,
      original: orig?.kw,
      generated: gen?.kw,
    });
  }

  return result;
}

function formatSeconds(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${m}m` : `${m}m${rem}s`;
}

function fitQualityColor(quality: number): string {
  if (quality >= 95) return "text-green-600 bg-green-50 border-green-200";
  if (quality >= 80) return "text-amber-600 bg-amber-50 border-amber-200";
  return "text-red-600 bg-red-50 border-red-200";
}

export function DisaggregationChart({
  originalCurve,
  generatedSum,
  fitQuality,
}: DisaggregationChartProps) {
  const data = mergeByTimestamp(originalCurve, generatedSum);

  return (
    <div className="relative w-full">
      {/* Fit quality badge - top-right overlay */}
      <div className="absolute top-0 right-0 z-10 pr-2 pt-1">
        <span
          className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-semibold ${fitQualityColor(fitQuality)}`}
        >
          Fit: {fitQuality.toFixed(1)}%
        </span>
      </div>

      <ResponsiveContainer width="100%" height={250}>
        <LineChart data={data} margin={{ top: 8, right: 80, left: 0, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
          <XAxis
            dataKey="t"
            tickFormatter={formatSeconds}
            tick={{ fontSize: 10 }}
            interval="preserveStartEnd"
            type="number"
            domain={["dataMin", "dataMax"]}
          />
          <YAxis
            unit=" kW"
            tick={{ fontSize: 10 }}
            width={60}
            domain={[0, "auto"]}
          />
          <Tooltip
            formatter={(val: number, name: string) => [
              val == null ? MISSING_DASH : `${val.toFixed(1)} kW`,
              name,
            ]}
            labelFormatter={(t: number) => `t = ${formatSeconds(t)}`}
          />
          <Legend wrapperStyle={{ fontSize: 11 }} />
          <Line
            dataKey="original"
            name="Original Aggregate"
            stroke="#3b82f6"
            type="monotone"
            dot={false}
            strokeWidth={2}
            isAnimationActive={false}
            connectNulls
          />
          <Line
            dataKey="generated"
            name="Generated Sum"
            stroke="#22c55e"
            type="monotone"
            dot={false}
            strokeWidth={2}
            strokeDasharray="5 5"
            isAnimationActive={false}
            connectNulls
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
