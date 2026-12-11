// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Pure functions that transform telemetry event streams into chart data points.
 * Used by run-detail.tsx to build Physics Model and MeterValues charts.
 *
 * Both builders implement per-VCN carry-forward: once a VCN reports a value,
 * that value is carried into all subsequent time buckets until updated.
 * This ensures fleet totals always reflect ALL VCNs, not just those
 * that reported in the current bucket.
 */

export interface TelemetryEvent {
  ts?: { iso?: string };
  vcn_id?: string;
  event_type?: string;
  payload?: {
    power_kw?: number;
    setpoint_kw?: number;
    target_kw?: number;
    energy_kwh?: number;
    min_kw?: number;
    max_kw?: number;
    from_state?: string;
    to_state?: string;
    reason?: string;
  };
}

export interface PowerChartPoint {
  t: number;
  actual: number;
  setpoint: number;
}

const DEFAULT_MAX_POINTS = 10000;

/**
 * LTTB (Largest Triangle Three Buckets) downsampling.
 * Reduces a time-series to maxPoints while preserving visual shape —
 * peaks, valleys, and transitions are retained.
 *
 * Uses the "actual" field as the primary Y value for triangle area
 * calculation, with setpoint carried along.
 */
export function downsampleLTTB(data: PowerChartPoint[], maxPoints: number): PowerChartPoint[] {
  if (data.length <= maxPoints) return data;

  const result: PowerChartPoint[] = [];
  // Always keep first and last points
  result.push(data[0]);

  const bucketSize = (data.length - 2) / (maxPoints - 2);

  let prevIndex = 0;

  for (let i = 1; i < maxPoints - 1; i++) {
    const bucketStart = Math.floor((i - 1) * bucketSize) + 1;
    const bucketEnd = Math.min(Math.floor(i * bucketSize) + 1, data.length - 1);
    const nextBucketStart = Math.min(Math.floor(i * bucketSize) + 1, data.length - 1);
    const nextBucketEnd = Math.min(Math.floor((i + 1) * bucketSize) + 1, data.length - 1);

    // Average of next bucket (for triangle area calc)
    let avgT = 0, avgActual = 0;
    let nextCount = 0;
    for (let j = nextBucketStart; j <= nextBucketEnd && j < data.length; j++) {
      avgT += data[j].t;
      avgActual += data[j].actual;
      nextCount++;
    }
    if (nextCount > 0) { avgT /= nextCount; avgActual /= nextCount; }

    // Find point in current bucket with largest triangle area
    const prevPoint = data[prevIndex];
    let maxArea = -1;
    let bestIndex = bucketStart;

    for (let j = bucketStart; j <= bucketEnd && j < data.length; j++) {
      const area = Math.abs(
        (prevPoint.t - avgT) * (data[j].actual - prevPoint.actual) -
        (prevPoint.t - data[j].t) * (avgActual - prevPoint.actual)
      );
      if (area > maxArea) {
        maxArea = area;
        bestIndex = j;
      }
    }

    result.push(data[bestIndex]);
    prevIndex = bestIndex;
  }

  result.push(data[data.length - 1]);
  return result;
}

interface BuildUpdate {
  ts: number;
  vcnId: string;
  kind: "env" | "sp" | "meter" | "leave";
  value?: number;
  min?: number;
  max?: number;
}

function aggregateEffectiveTarget(
  updates: BuildUpdate[],
  maxPoints: number,
): PowerChartPoint[] {
  const buckets = new Map<number, BuildUpdate[]>();
  for (const u of updates) {
    if (!buckets.has(u.ts)) buckets.set(u.ts, []);
    buckets.get(u.ts)!.push(u);
  }

  const sorted = Array.from(buckets.entries()).sort(([a], [b]) => a - b);
  const envState = new Map<string, { min: number; max: number }>();
  const spState = new Map<string, number | undefined>(); // undefined = not assigned
  const lastMeter = new Map<string, number>();
  const active = new Set<string>();

  function effectiveTarget(vcnId: string): number {
    const env = envState.get(vcnId);
    const sp = spState.get(vcnId);
    if (sp !== undefined) {
      if (env) return Math.max(env.min, Math.min(env.max, sp));
      return sp;
    }
    if (env) return env.max;
    return 0;
  }

  const points = sorted.map(([t, ups]) => {
    for (const u of ups) {
      if (u.kind === "env") {
        envState.set(u.vcnId, { min: u.min ?? 0, max: u.max ?? 0 });
        active.add(u.vcnId);
      } else if (u.kind === "sp") {
        spState.set(u.vcnId, u.value);
        active.add(u.vcnId);
      } else if (u.kind === "meter") {
        lastMeter.set(u.vcnId, u.value ?? 0);
        if ((u.value ?? 0) > 0) active.add(u.vcnId);
      } else if (u.kind === "leave") {
        active.delete(u.vcnId);
        envState.delete(u.vcnId);
        spState.delete(u.vcnId);
      }
    }
    let setpoint = 0, actual = 0;
    for (const vcnId of active) {
      setpoint += effectiveTarget(vcnId);
    }
    for (const v of lastMeter.values()) actual += v;
    return { t, actual, setpoint };
  });
  return downsampleLTTB(points, maxPoints);
}

/**
 * Build the MeterValues chart from event streams:
 *  - envelopeEvents (control.envelope_received) → per-VCN envelope (min/max)
 *  - meterEvents (model.meter_sample) → metered power line
 *  - stateEvents (vcn.state_transition) → zero out VCNs leaving "active" state
 *  - setpointEvents (control.setpoint_received) → commanded setpoint per VCN
 *
 * Setpoint = effective commanded target per VCN (mirrors VCN.getEffectiveTarget()):
 *   commanded setpoint clamped to envelope when assigned, otherwise envelope max.
 * Metered = aggregate MeterValues power across all active VCNs.
 */
export function buildMeterChart(
  envelopeEvents: TelemetryEvent[],
  meterEvents: TelemetryEvent[],
  stateEvents: TelemetryEvent[],
  setpointEvents: TelemetryEvent[] = [],
  maxPoints = DEFAULT_MAX_POINTS,
): PowerChartPoint[] {
  const updates: BuildUpdate[] = [];

  for (const ev of envelopeEvents) {
    const ts = Math.floor(new Date(ev.ts?.iso ?? 0).getTime() / 100) * 100;
    updates.push({
      ts,
      vcnId: ev.vcn_id ?? "",
      kind: "env",
      min: ev.payload?.min_kw ?? 0,
      max: ev.payload?.max_kw ?? 0,
    });
  }
  for (const ev of setpointEvents) {
    const ts = Math.floor(new Date(ev.ts?.iso ?? 0).getTime() / 100) * 100;
    updates.push({ ts, vcnId: ev.vcn_id ?? "", kind: "sp", value: ev.payload?.setpoint_kw ?? 0 });
  }
  for (const ev of meterEvents) {
    const ts = Math.floor(new Date(ev.ts?.iso ?? 0).getTime() / 100) * 100;
    updates.push({ ts, vcnId: ev.vcn_id ?? "", kind: "meter", value: ev.payload?.power_kw ?? 0 });
  }
  for (const ev of stateEvents) {
    const to = ev.payload?.to_state ?? "";
    if (to !== "active") {
      const ts = Math.floor(new Date(ev.ts?.iso ?? 0).getTime() / 100) * 100;
      updates.push({ ts, vcnId: ev.vcn_id ?? "", kind: "leave" });
      updates.push({ ts, vcnId: ev.vcn_id ?? "", kind: "meter", value: 0 });
    }
  }

  return aggregateEffectiveTarget(updates, maxPoints);
}
