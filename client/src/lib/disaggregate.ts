// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Disaggregation algorithm for load profile disaggregation.
 * Pure functions: CSV timestamp parsing, proportional disaggregation with cap
 * redistribution, fit quality metric, and bridge to ScenarioBlock.
 */
import type { ScenarioBlock } from "./scenarioBuilder.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AggregatePoint {
  t: number; // offset_ms
  kw: number;
}

export interface VcnSetpoint {
  offset_ms: number;
  kw: number;
}

export interface DisaggregationResult {
  vcnId: number;
  setpoints: VcnSetpoint[];
}

// ─── parseTimestamp ───────────────────────────────────────────────────────────

/**
 * Normalize a raw timestamp value to millisecond offset.
 *
 * - Numeric < 1e9 → seconds offset → multiply by 1000
 * - Numeric >= 1e9 → epoch ms → returned as-is
 * - String → parsed with new Date() → getTime()
 */
export function parseTimestamp(value: string | number): number {
  if (typeof value === "number") {
    if (value < 1e9) {
      // seconds offset
      return value * 1000;
    }
    // epoch ms
    return value;
  }
  return new Date(value).getTime();
}

// ─── disaggregate ─────────────────────────────────────────────────────────────

/**
 * Proportionally disaggregate an aggregate power curve among VCNs, with
 * iterative cap redistribution.
 *
 * @param aggregateCurve - Time-series of total fleet power
 * @param vcnCount - Number of VCNs to distribute to
 * @param maxPowerKwPerVcn - Per-VCN power caps
 */
export function disaggregate(
  aggregateCurve: AggregatePoint[],
  vcnCount: number,
  maxPowerKwPerVcn: number[]
): DisaggregationResult[] {
  // Initialize result arrays
  const results: DisaggregationResult[] = Array.from({ length: vcnCount }, (_, i) => ({
    vcnId: i,
    setpoints: [],
  }));

  for (const point of aggregateCurve) {
    const allocations = distributeWithCaps(point.kw, vcnCount, maxPowerKwPerVcn);
    for (let v = 0; v < vcnCount; v++) {
      results[v].setpoints.push({ offset_ms: point.t, kw: allocations[v] });
    }
  }

  return results;
}

/**
 * Distribute `total` kW among `vcnCount` VCNs with cap redistribution.
 * Returns per-VCN allocations.
 */
function distributeWithCaps(
  total: number,
  vcnCount: number,
  maxPowerKwPerVcn: number[]
): number[] {
  if (total <= 0) {
    return Array(vcnCount).fill(0);
  }

  const allocations = Array(vcnCount).fill(0);
  const capped = Array(vcnCount).fill(false);

  let remaining = total;
  let uncappedCount = vcnCount;

  // Iterative redistribution loop
  for (let iteration = 0; iteration < vcnCount + 1; iteration++) {
    if (uncappedCount === 0 || remaining <= 0) break;

    const equalShare = remaining / uncappedCount;
    let newlyCapped = false;

    for (let v = 0; v < vcnCount; v++) {
      if (capped[v]) continue;
      const cap = maxPowerKwPerVcn[v] ?? Infinity;
      if (equalShare > cap) {
        allocations[v] = cap;
        capped[v] = true;
        uncappedCount--;
        newlyCapped = true;
      }
    }

    if (!newlyCapped) {
      // No more VCNs to cap — distribute remaining equally
      for (let v = 0; v < vcnCount; v++) {
        if (!capped[v]) {
          allocations[v] = equalShare;
        }
      }
      break;
    }

    // Recompute remaining after assigning caps
    const cappedSum = allocations.reduce((acc, a, v) => (capped[v] ? acc + a : acc), 0);
    remaining = total - cappedSum;
  }

  return allocations;
}

// ─── computeFitQuality ────────────────────────────────────────────────────────

/**
 * Compute fit quality between original and generated power series.
 * RMSE-based: (1 - RMSE/mean) * 100, clamped to [0, 100].
 * Returns 100 if both arrays are all zeros.
 */
export function computeFitQuality(
  original: number[],
  generated: number[]
): number {
  if (original.length === 0) return 100;

  const n = original.length;
  const mean = original.reduce((a, b) => a + b, 0) / n;

  if (mean === 0) {
    // Check if generated is also all zeros
    const genMean = generated.reduce((a, b) => a + b, 0) / generated.length;
    return genMean === 0 ? 100 : 0;
  }

  const mse =
    original.reduce((acc, val, i) => {
      const diff = val - (generated[i] ?? 0);
      return acc + diff * diff;
    }, 0) / n;

  const rmse = Math.sqrt(mse);
  const quality = (1 - rmse / mean) * 100;

  // Clamp to [0, 100]
  return Math.max(0, Math.min(100, quality));
}

// ─── disaggregationToBlocks ───────────────────────────────────────────────────

/**
 * Convert disaggregation output to ScenarioBlock array.
 * Each setpoint becomes a control.setpoint block spanning from its offset
 * to the next setpoint (or +5000ms for the last one).
 *
 * @param result - Output from disaggregate()
 * @param startOffsetMs - Added to all block start times
 */
export function disaggregationToBlocks(
  result: DisaggregationResult[],
  startOffsetMs: number
): Omit<ScenarioBlock, "id">[] {
  const blocks: Omit<ScenarioBlock, "id">[] = [];
  const SESSION_MARKER_WIDTH_MS = 2000;

  for (const vcn of result) {
    const target = `vcn_${vcn.vcnId}`;
    const setpoints = vcn.setpoints;
    if (setpoints.length === 0) continue;

    const firstOffset = setpoints[0].offset_ms + startOffsetMs;
    const lastOffset = setpoints[setpoints.length - 1].offset_ms + startOffsetMs;

    // Open a session before the first setpoint so the VCN's power output is
    // counted by downstream consumers (preview, scheduler) that gate on an
    // active session.
    blocks.push({
      action: "control.session.start",
      target,
      rowId: target,
      span: { start: firstOffset, end: firstOffset + SESSION_MARKER_WIDTH_MS },
      params: {},
      label: "Session Start",
    });

    for (let i = 0; i < setpoints.length; i++) {
      const sp = setpoints[i];
      const spanStart = sp.offset_ms + startOffsetMs;
      const nextOffset =
        i < setpoints.length - 1
          ? setpoints[i + 1].offset_ms + startOffsetMs
          : spanStart + 5000;

      blocks.push({
        action: "control.setpoint",
        target,
        rowId: target,
        span: { start: spanStart, end: nextOffset },
        params: { kw: sp.kw },
        label: `Setpoint ${sp.kw.toFixed(1)}kW`,
      });
    }

    const sessionStop = lastOffset + 5000;
    blocks.push({
      action: "control.session.stop",
      target,
      rowId: target,
      span: { start: sessionStop, end: sessionStop + SESSION_MARKER_WIDTH_MS },
      params: {},
      label: "Session Stop",
    });
  }

  return blocks;
}
