// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { ChartDataResult, PerVcnChartResult } from "./chartAggregator.js";

// Always cache the full ceiling so any maxVcns ≤ 50 is served from one file.
export const PERVCN_CACHE_MAX_VCNS = 50;

function metricsDir(runId: string): string {
  return join(process.cwd(), "runs", runId, "metrics");
}

function fleetCachePath(runId: string, maxPoints: number): string {
  return join(metricsDir(runId), `chart_fleet_p${maxPoints}.json`);
}

// Keyed only by maxPoints — maxVcns is always PERVCN_CACHE_MAX_VCNS at write time.
function perVcnCachePath(runId: string, maxPoints: number): string {
  return join(metricsDir(runId), `chart_pervcn_p${maxPoints}.json`);
}

export function readFleetCache(runId: string, maxPoints: number): ChartDataResult | null {
  const path = fleetCachePath(runId, maxPoints);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as ChartDataResult;
    if (typeof (parsed as { rawEventCount?: unknown }).rawEventCount !== "number") return null; // stale pre-truncated-flag cache — force recompute
    return parsed;
  } catch {
    return null;
  }
}

export function writeFleetCache(runId: string, maxPoints: number, data: ChartDataResult): void {
  try {
    const dir = metricsDir(runId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(fleetCachePath(runId, maxPoints), JSON.stringify(data));
  } catch {
    // Cache write is best-effort — never fail a request due to cache write failure
  }
}

/**
 * Read the full-50 per-VCN cache and slice to the requested count.
 * Returns null on miss so the caller falls through to recompute.
 */
export function readPerVcnCache(runId: string, maxVcns: number, maxPoints: number): PerVcnChartResult | null {
  const path = perVcnCachePath(runId, maxPoints);
  if (!existsSync(path)) return null;
  try {
    const full = JSON.parse(readFileSync(path, "utf-8")) as PerVcnChartResult;
    if (maxVcns >= full.vcns.length) return full;
    const slicedVcns = full.vcns.slice(0, maxVcns);
    const slicedSeries: Record<string, PerVcnChartResult["series"][string]> = {};
    const slicedExpiries: Record<string, number[]> = {};
    for (const vcnId of slicedVcns) {
      slicedSeries[vcnId] = full.series[vcnId];
      if (full.scpExpiries?.[vcnId]) slicedExpiries[vcnId] = full.scpExpiries[vcnId];
    }
    return { vcns: slicedVcns, series: slicedSeries, totalVcns: full.totalVcns, scpExpiries: slicedExpiries };
  } catch {
    return null;
  }
}

/** Always writes at PERVCN_CACHE_MAX_VCNS — caller must pass the full-50 result. */
export function writePerVcnCache(runId: string, maxPoints: number, data: PerVcnChartResult): void {
  try {
    const dir = metricsDir(runId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(perVcnCachePath(runId, maxPoints), JSON.stringify(data));
  } catch {
    // Cache write is best-effort
  }
}
