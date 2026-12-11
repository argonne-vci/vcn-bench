// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FitQualityChart - Plan 15-10 Task 3.
 *
 * Overlay chart for the fleet-from-load-profile page: renders the uploaded
 * target curve as a line on top of the generated demand envelope (computed
 * by computeDemandEnvelope so the chart aligns with what the builder's
 * fleet-mode preview will show). Adds an RMSE / peak-error badge.
 *
 * Visual conventions mirror DemandEnvelopeChart for parity:
 *   - 200px height; ChartSkeleton is not used (data is always present when
 *     this component renders)
 *   - target line uses the muted primary stroke; generated envelope uses the
 *     same green palette as DemandEnvelopeChart
 *   - axis styling, tooltip palette, and margins copied verbatim
 */
import React from "react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { RECHARTS_TOOLTIP } from "@/lib/recharts-tooltip";
import { MISSING_DASH } from "@/lib/format";
import { computeDemandEnvelope } from "@shared/demandEnvelope";
import type { LoadProfileCurve } from "@/lib/csvProfile";
import type { GeneratorOutput } from "@/lib/fleetFromProfile";

export interface FitQualityChartProps {
  curve: LoadProfileCurve;
  output: GeneratorOutput;
  /** Per-VCN max kW used to render the generated envelope (matches generator). */
  maxPowerKwByVcn: number[];
}

function formatSeconds(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function estimateBucketMs(timestamps: number[]): number {
  if (timestamps.length < 2) return 60_000;
  const deltas: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const d = timestamps[i] - timestamps[i - 1];
    if (d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return 60_000;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)];
}

export function FitQualityChart({
  curve,
  output,
  maxPowerKwByVcn,
}: FitQualityChartProps) {
  const { samples } = curve;
  const bucketMs = Math.max(
    1,
    estimateBucketMs(samples.map((s) => s.t_ms)),
  );
  const horizonMs = samples.length > 0
    ? samples[samples.length - 1].t_ms + bucketMs
    : 0;
  const envBuckets = React.useMemo(
    () => computeDemandEnvelope(output.sessions, maxPowerKwByVcn, bucketMs, horizonMs),
    [output.sessions, maxPowerKwByVcn, bucketMs, horizonMs],
  );

  // Merge into a single data array keyed by t (ms). For the bucket grid we
  // assume same step as the target curve (computeDemandEnvelope uses
  // bucketMs derived from the sample spacing) so index parity holds.
  const data = React.useMemo(() => {
    const n = Math.max(samples.length, envBuckets.length);
    const out: Array<{ t: number; target: number | null; generated: number | null }> = [];
    for (let i = 0; i < n; i++) {
      const t = samples[i]?.t_ms ?? envBuckets[i]?.t ?? i * bucketMs;
      const target = samples[i]?.kw ?? null;
      const generated = envBuckets[i]?.kw ?? null;
      out.push({ t, target, generated });
    }
    return out;
  }, [samples, envBuckets, bucketMs]);

  return (
    <div
      className="w-full rounded-md border border-border bg-card"
      data-testid="fit-quality-chart"
    >
      {/* Header with RMSE / peak badge */}
      <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-border">
        <span className="text-sm font-medium">Fit Quality</span>
        <div className="flex items-center gap-3 text-xs">
          <span className="inline-flex items-center gap-1 rounded bg-green-500/15 text-green-700 dark:text-green-300 px-2 py-0.5">
            RMSE: {output.fitQuality.rmse.toFixed(1)} kW
          </span>
          <span className="text-muted-foreground">
            Peak target {output.fitQuality.targetPeakKw.toFixed(0)} kW, generated{" "}
            {output.fitQuality.generatedPeakKw.toFixed(0)} kW
          </span>
        </div>
      </div>

      <div className="h-[220px] w-full p-2">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={data}
            margin={{ top: 4, right: 16, left: 8, bottom: 4 }}
          >
            <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
            <XAxis
              dataKey="t"
              tickFormatter={formatSeconds}
              tick={{ fontSize: 10 }}
              type="number"
              domain={["dataMin", "dataMax"]}
              interval="preserveStartEnd"
            />
            <YAxis
              unit=" kW"
              tick={{ fontSize: 10 }}
              width={50}
              domain={[
                (min: number) => Math.min(0, min),
                "auto" as const,
              ]}
            />
            <Tooltip
              formatter={(val: number, name: string) => [
                val == null ? MISSING_DASH : `${val.toFixed(1)} kW`,
                name,
              ]}
              labelFormatter={(t: number) => `t = ${formatSeconds(t)}`}
              contentStyle={RECHARTS_TOOLTIP.contentStyle}
              labelStyle={RECHARTS_TOOLTIP.labelStyle}
              itemStyle={RECHARTS_TOOLTIP.itemStyle}
            />
            <Area
              type="stepAfter"
              dataKey="generated"
              name="Generated envelope"
              stroke="#22c55e"
              fill="#22c55e"
              fillOpacity={0.18}
              strokeWidth={2}
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="target"
              name="Target curve"
              stroke="#3b82f6"
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

void React; // tsc-help for the implicit JSX runtime
