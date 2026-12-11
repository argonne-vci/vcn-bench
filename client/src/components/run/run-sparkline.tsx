// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * RunSparkline — "Power vs limit" per-row sparkline (Phase 50 Plan 09 Task 2,
 * PD-50-26). Reuses the existing per-run chart-data endpoint at the default
 * maxPoints (shares Run Detail's on-disk cache entry), fetched only when the
 * caller renders this component (callers gate on viewport width) and the run
 * is completed or failed — chart-data itself refuses active runs with a 409.
 */
import React from "react";
import { useQuery } from "@tanstack/react-query";
import type { PowerChartPoint } from "@/lib/chart-builders";

interface ChartDataResponse {
  physics: PowerChartPoint[];
  meter: PowerChartPoint[];
}

export interface SparklinePoint {
  x: number;
  y: number;
}

export interface SparklineResult {
  metered: SparklinePoint[];
  limit: SparklinePoint[];
  end: SparklinePoint | null;
}

/**
 * Pure x/y mapping for the sparkline SVG's 100x36 viewBox: x spans the run's
 * own time range 0..100, y spans 0..36 with higher kW mapping to a SMALLER y
 * (closer to the top of the well, matching an upright power chart).
 */
export function sparklinePoints(points: PowerChartPoint[]): SparklineResult {
  if (points.length === 0) return { metered: [], limit: [], end: null };
  const t0 = points[0]!.t;
  const tSpan = points[points.length - 1]!.t - t0 || 1;
  const maxKw = points.reduce((m, p) => Math.max(m, p.actual, p.setpoint), 0) || 1;
  const toXY = (t: number, kw: number): SparklinePoint => ({
    x: ((t - t0) / tSpan) * 100,
    y: 36 - (Math.max(0, kw) / maxKw) * 36,
  });
  const metered = points.map(p => toXY(p.t, p.actual));
  const limit = points.map(p => toXY(p.t, p.setpoint));
  return { metered, limit, end: metered[metered.length - 1] ?? null };
}

function toPolylinePoints(points: SparklinePoint[]): string {
  return points.map(p => `${p.x},${p.y}`).join(" ");
}

function Caption({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex h-9 items-center justify-center rounded-control bg-chart-well text-fs-caption text-text-4">
      {children}
    </div>
  );
}

export function RunSparkline({ runId, status }: { runId: string; status: string }) {
  const isActive = status === "running" || status === "pending" || status === "enrolling";
  const enabled = status === "completed" || status === "failed";

  const query = useQuery<ChartDataResponse>({
    queryKey: ["/api/runs", runId, "chart-data"],
    queryFn: async () => {
      const res = await fetch(`/api/runs/${runId}/chart-data`, { credentials: "include" });
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
    enabled,
    staleTime: Infinity,
    retry: false,
  });

  if (isActive) return <Caption>In progress</Caption>;
  if (enabled && query.isLoading) return <div className="relative h-9 rounded-control bg-chart-well" />;

  const data = query.data;
  const series = data ? (data.meter.length > 0 ? data.meter : data.physics) : [];
  if (!enabled || query.isError || series.length === 0) {
    return <Caption>No power recorded</Caption>;
  }

  const { metered, limit, end } = sparklinePoints(series);
  // `enabled` already narrows this branch to "completed" | "failed" (the
  // chart-data endpoint 409s for any other status, including "cancelled") —
  // the end dot only ever draws for a failed run in practice.
  const showEndDot = status === "failed";

  return (
    <div className="relative h-9 rounded-control bg-chart-well">
      <svg
        viewBox="0 0 100 36"
        preserveAspectRatio="none"
        className="absolute inset-0 h-full w-full overflow-visible"
        role="img"
        aria-label={`Power versus limit for run ${runId.slice(0, 8)}`}
      >
        <polyline
          points={toPolylinePoints(limit)}
          fill="none"
          stroke="var(--data-limit)"
          strokeOpacity={0.7}
          strokeWidth={1}
          strokeDasharray="3 2"
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          points={toPolylinePoints(metered)}
          fill="none"
          stroke="var(--data-primary)"
          strokeWidth={1.6}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {showEndDot && end && (
        <span
          data-testid="sparkline-end-dot"
          className="absolute h-[7px] w-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-text-3"
          style={{ left: `${end.x}%`, top: `${(end.y / 36) * 100}%` }}
        />
      )}
    </div>
  );
}
