// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { createReadStream, existsSync } from "fs";
import { createInterface } from "readline";
import { MAX_TELEMETRY_EVENTS } from "./telemetryStream.js";

export interface ChartPoint {
  t: number;    // wall-clock ms (for Recharts XAxis dataKey)
  actual: number;
  setpoint: number;
}

export interface ChartDataResult {
  physics: ChartPoint[];
  meter: ChartPoint[];
  physicsSampleCount: number;
  meterSampleCount: number;
  // Total telemetry events in the file; truncated mirrors the MAX_TELEMETRY_EVENTS cap
  // applied by /api/runs/:id/telemetry — true when the file hit the 50,000-event limit.
  rawEventCount: number;
  truncated: boolean;
}

/**
 * Returns true when the event count has reached the telemetry cap.
 * Exported for unit testing without a 50,000-line fixture.
 */
export function isTruncated(rawEventCount: number, cap = MAX_TELEMETRY_EVENTS): boolean {
  return rawEventCount >= cap;
}

/**
 * Stream the full telemetry JSONL in a single pass and produce pre-bucketed
 * chart arrays for the run-detail power curves.
 *
 * Algorithm:
 *  - Track per-VCN state: last known power (physics), last envelope max,
 *    last setpoint (from control.setpoint_received). Carry forward on every
 *    bucket boundary.
 *  - Bucket boundaries are aligned to BUCKET_S-second intervals of logical_s.
 *  - At each bucket boundary, sum across all active VCNs to get fleet totals.
 *  - Control.envelope_received drives the setpoint line when no explicit
 *    setpoint event exists for a VCN (mirrors client-side chart-builders logic).
 *
 * The result is ≤maxPoints points per chart covering the entire run span.
 * No event-count cap — reads every line in the file.
 */
export async function buildChartData(
  telemetryPath: string,
  maxPoints: number,
  signal?: AbortSignal,
): Promise<ChartDataResult> {
  if (!telemetryPath || !existsSync(telemetryPath)) {
    return { physics: [], meter: [], physicsSampleCount: 0, meterSampleCount: 0, rawEventCount: 0, truncated: false };
  }
  if (signal?.aborted) throw new Error("AbortError");

  // --- per-VCN state ---
  const vcnPhysicsPower = new Map<string, number>();    // last model.power_output kW
  const vcnMeterPower = new Map<string, number>();       // last model.meter_sample kW
  const vcnEnvelopeMax = new Map<string, number>();      // last control.envelope_received max_kw
  const vcnSetpoint = new Map<string, number>();         // last control.setpoint_received setpoint_kw
  const vcnActive = new Set<string>();                   // currently in active state

  // --- run boundaries (logical_s) ---
  let runStartS: number | null = null;
  let runEndS: number | null = null;

  // Total well-formed telemetry event count; truncated mirrors the /telemetry cap.
  let rawEventCount = 0;

  // --- first-pass: determine run span and count events ---
  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Record<string, unknown>;
          rawEventCount++;
          const et = e["event_type"] as string;
          if (et === "runtime.run_started" || et === "runtime.run_completed") {
            const ts = e["ts"] as { logical_s: number } | undefined;
            if (ts) {
              if (et === "runtime.run_started") runStartS = ts.logical_s;
              else runEndS = ts.logical_s;
            }
          }
        } catch { /**/ }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  if (runStartS === null || runEndS === null || runEndS <= runStartS) {
    return { physics: [], meter: [], physicsSampleCount: 0, meterSampleCount: 0, rawEventCount, truncated: isTruncated(rawEventCount) };
  }

  const spanS = runEndS - runStartS;
  // Fractional, not floored to whole seconds: a run shorter than maxPoints
  // seconds (e.g. a 30s smoke test at the 720-point default) would otherwise
  // always land on a hard 1s grid, discarding the ~50ms-cadence physics
  // signal (model.power_output) down to 2% of its real resolution.
  const BUCKET_S = spanS / maxPoints;

  // Buckets indexed by bucket index = Math.floor((logical_s - runStartS) / BUCKET_S)
  const numBuckets = Math.ceil(spanS / BUCKET_S) + 1;

  // For each bucket: summed physics power, summed meter power, summed setpoint
  // We store the last snapshot per bucket (last-write wins within a bucket).
  const physicsBuckets = new Float64Array(numBuckets);
  const physicsSetpointBuckets = new Float64Array(numBuckets);
  const meterBuckets = new Float64Array(numBuckets);
  const meterSetpointBuckets = new Float64Array(numBuckets);
  const physicsBucketSet = new Uint8Array(numBuckets);
  const meterBucketSet = new Uint8Array(numBuckets);

  let physicsSampleCount = 0;
  let meterSampleCount = 0;

  // --- second-pass: accumulate per-bucket fleet totals ---
  const fleetTotal = () => {
    let physPow = 0, physSp = 0, meterPow = 0, meterSp = 0;
    for (const vcnId of vcnActive) {
      // Physics power: prefer model.power_output; fall back to model.meter_sample
      // when the scheduler sample loop lags behind real-time enrollment events.
      // MeterValues reads vcn.currentPowerKw (the physics sim output) so it is
      // an accurate proxy for the physics model during enrollment catch-up.
      const rawPhys = vcnPhysicsPower.get(vcnId) ?? 0;
      physPow += rawPhys > 0 ? rawPhys : (vcnMeterPower.get(vcnId) ?? 0);
      meterPow += vcnMeterPower.get(vcnId) ?? 0;
      // setpoint: mirrors VCN.getEffectiveTarget() — when no explicit setpoint
      // has been assigned, use envelope max; otherwise clamp commanded setpoint
      // to the envelope so curtailment is visible (matches realtime dashboard).
      const envMax = vcnEnvelopeMax.get(vcnId) ?? 0;
      const rawSp = vcnSetpoint.has(vcnId) ? vcnSetpoint.get(vcnId)! : envMax;
      const sp = vcnEnvelopeMax.has(vcnId) ? Math.min(envMax, rawSp) : rawSp;
      physSp += sp;
      meterSp += sp;
    }
    return { physPow, physSp, meterPow, meterSp };
  };

  let lastBucket = -1;

  const writeBucket = (b: number) => {
    if (b < 0 || b >= numBuckets) return;
    const { physPow, physSp, meterPow, meterSp } = fleetTotal();
    physicsBuckets[b] = physPow;
    physicsSetpointBuckets[b] = physSp;
    meterBuckets[b] = meterPow;
    meterSetpointBuckets[b] = meterSp;
    physicsBucketSet[b] = 1;
    meterBucketSet[b] = 1;
  };

  // Flush the completed bucket and advance the cursor.
  // MUST be called before updating per-VCN Maps so the snapshot
  // captures all events that fell within the completed bucket period.
  const flushBucket = (b: number) => {
    if (b !== lastBucket) {
      if (lastBucket >= 0) writeBucket(lastBucket);
      lastBucket = b;
    }
  };

  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        let e: Record<string, unknown>;
        try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

        const et = e["event_type"] as string | undefined;
        if (!et) continue;

        const tsObj = e["ts"] as { logical_s: number } | undefined;
        if (!tsObj) continue;
        const logS = tsObj.logical_s;
        const vcnId = (e["vcn_id"] as string | undefined) ?? "";
        const payload = (e["payload"] ?? {}) as Record<string, unknown>;

        const bucket = Math.floor((logS - runStartS) / BUCKET_S);

        if (et === "model.power_output") {
          flushBucket(bucket);
          vcnPhysicsPower.set(vcnId, (payload["power_kw"] as number) ?? 0);
          physicsSampleCount++;
        } else if (et === "model.meter_sample") {
          flushBucket(bucket);
          vcnMeterPower.set(vcnId, (payload["power_kw"] as number) ?? 0);
          meterSampleCount++;
        } else if (et === "control.envelope_received") {
          flushBucket(bucket);
          vcnEnvelopeMax.set(vcnId, (payload["max_kw"] as number) ?? 0);
        } else if (et === "control.setpoint_received") {
          flushBucket(bucket);
          vcnSetpoint.set(vcnId, (payload["setpoint_kw"] as number) ?? 0);
        } else if (et === "vcn.state_transition") {
          flushBucket(bucket);
          const toState = payload["to_state"] as string | undefined;
          if (toState === "active") {
            vcnActive.add(vcnId);
          } else {
            vcnActive.delete(vcnId);
            vcnPhysicsPower.set(vcnId, 0);
            vcnMeterPower.set(vcnId, 0);
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  // Flush the final bucket — no subsequent boundary crossing writes it.
  if (lastBucket >= 0) writeBucket(lastBucket);

  // Write a final bucket at run end to ensure the chart domain reaches the end
  const endBucket = Math.min(Math.floor(spanS / BUCKET_S), numBuckets - 1);
  if (!physicsBucketSet[endBucket]) writeBucket(endBucket);

  // Convert bucket arrays to ChartPoint arrays
  const physics: ChartPoint[] = [];
  const meter: ChartPoint[] = [];

  // Forward-fill: carry last non-zero setpoint so setpoint line is continuous
  let lastPhysSp = 0;
  let lastMeterSp = 0;

  for (let b = 0; b < numBuckets; b++) {
    const tMs = Math.round((runStartS + b * BUCKET_S) * 1000);
    if (physicsBucketSet[b]) {
      if (physicsSetpointBuckets[b] > 0) lastPhysSp = physicsSetpointBuckets[b];
      physics.push({ t: tMs, actual: Math.round(physicsBuckets[b] * 100) / 100, setpoint: Math.round((physicsSetpointBuckets[b] || lastPhysSp) * 100) / 100 });
    }
    if (meterBucketSet[b]) {
      if (meterSetpointBuckets[b] > 0) lastMeterSp = meterSetpointBuckets[b];
      meter.push({ t: tMs, actual: Math.round(meterBuckets[b] * 100) / 100, setpoint: Math.round((meterSetpointBuckets[b] || lastMeterSp) * 100) / 100 });
    }
  }

  return { physics, meter, physicsSampleCount, meterSampleCount, rawEventCount, truncated: isTruncated(rawEventCount) };
}

export interface PerVcnChartResult {
  vcns: string[];        // ordered VCN IDs included in result (up to maxVcns)
  series: Record<string, ChartPoint[]>;  // vcnId → bucketed power_output points
  totalVcns: number;     // total distinct VCNs seen (may exceed maxVcns)
  scpExpiries: Record<string, number[]>; // vcnId → sorted wall-clock ms of SCP expiry events
}

/**
 * Build per-VCN power curves from telemetry, bucketed to maxPoints per VCN.
 * Only includes model.power_output (physics sim). Caps to maxVcns VCNs,
 * selecting the ones with the highest total energy to keep the chart useful.
 */
export async function buildPerVcnChartData(
  telemetryPath: string,
  maxPoints: number,
  maxVcns: number,
  signal?: AbortSignal,
): Promise<PerVcnChartResult> {
  if (!telemetryPath || !existsSync(telemetryPath)) {
    return { vcns: [], series: {}, totalVcns: 0, scpExpiries: {} };
  }
  if (signal?.aborted) throw new Error("AbortError");

  // --- pass 1: determine run span ---
  let runStartS: number | null = null;
  let runEndS: number | null = null;
  // Fallback span end when `runtime.run_completed` was never written (a
  // failed/cancelled run killed before scheduler completion telemetry) —
  // the route only gates on run.status (completed|failed), not on this
  // event's presence, so this function must not blankly return empty.
  let lastEventS: number | null = null;
  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Record<string, unknown>;
          const et = e["event_type"] as string;
          const ts = e["ts"] as { logical_s: number } | undefined;
          if (ts && typeof ts.logical_s === "number") {
            if (lastEventS === null || ts.logical_s > lastEventS) lastEventS = ts.logical_s;
          }
          if (et === "runtime.run_started" || et === "runtime.run_completed") {
            if (ts) {
              if (et === "runtime.run_started") runStartS = ts.logical_s;
              else runEndS = ts.logical_s;
            }
          }
        } catch { /**/ }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  if (runEndS === null) runEndS = lastEventS;

  if (runStartS === null || runEndS === null || runEndS <= runStartS) {
    return { vcns: [], series: {}, totalVcns: 0, scpExpiries: {} };
  }

  const spanS = runEndS - runStartS;
  // Fractional — see the matching comment in buildChartData above.
  const BUCKET_S = spanS / maxPoints;
  const numBuckets = Math.ceil(spanS / BUCKET_S) + 1;

  // Per-VCN bucket storage: vcnId → Float64Array of power sums, Uint32Array of sample counts
  const vcnBuckets = new Map<string, Float64Array>();
  const vcnBucketCount = new Map<string, Uint32Array>();
  const vcnBucketSet = new Map<string, Uint8Array>();
  const vcnEnergy = new Map<string, number>();  // total energy for VCN selection
  // SCP expiry tracking: vcnId → list of { acceptedMs, expiryMs } in arrival order.
  // After the pass we filter to only true expiries: those where no renewal arrived before expiryMs.
  const vcnScpAccepts = new Map<string, { acceptedMs: number; expiryMs: number }[]>();

  // --- pass 2: accumulate per-VCN buckets ---
  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        let e: Record<string, unknown>;
        try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

        const et = e["event_type"] as string | undefined;

        if (et === "adapter.msg_received") {
          const payload = (e["payload"] ?? {}) as Record<string, unknown>;
          if (payload["action"] === "SetChargingProfile" && payload["message_type"] === "CALL") {
            const vcnId = (e["vcn_id"] as string | undefined) ?? "";
            if (vcnId) {
              const payloadFull = (payload["payload_full"] ?? {}) as Record<string, unknown>;
              const profile = (payloadFull["csChargingProfiles"] ?? {}) as Record<string, unknown>;
              const sched = (profile["chargingSchedule"] ?? {}) as Record<string, unknown>;
              const durationS = typeof sched["duration"] === "number" ? sched["duration"] : null;
              if (durationS !== null && durationS > 0) {
                const tsObj = e["ts"] as { logical_s: number } | undefined;
                if (tsObj) {
                  const acceptedMs = Math.round(tsObj.logical_s * 1000);
                  const expiryMs = Math.round((tsObj.logical_s + durationS) * 1000);
                  if (!vcnScpAccepts.has(vcnId)) vcnScpAccepts.set(vcnId, []);
                  vcnScpAccepts.get(vcnId)!.push({ acceptedMs, expiryMs });
                }
              }
            }
          }
          continue;
        }

        // model.power_output is only written while a VCN is drawing nonzero
        // power (vcn_runtime/scheduler.js skips the zero/zero/no-envelope
        // case to keep idle VCNs quiet in the log). That means a session's
        // true return to 0 kW never gets its own sample here — without this
        // branch, this VCN's last real reading would be the last point in
        // its series, and the client's step-carry chart holds that stale
        // nonzero value for the rest of the run (looks like it never
        // stopped). Mirrors the same fix already applied to the Fleet total
        // in buildChartData's fleetTotal()/writeBucket just above: any
        // transition to a non-"active" state forces this VCN's current
        // bucket to a hard 0, which the client then carries forward
        // correctly until a real new reading (if any) overrides it.
        if (et === "vcn.state_transition") {
          const tsObj = e["ts"] as { logical_s: number } | undefined;
          const vcnId = (e["vcn_id"] as string | undefined) ?? "";
          if (!tsObj || !vcnId) continue;
          const payload = (e["payload"] ?? {}) as Record<string, unknown>;
          const toState = payload["to_state"] as string | undefined;
          if (toState === "active") continue;

          const bucket = Math.floor((tsObj.logical_s - runStartS) / BUCKET_S);
          if (bucket < 0 || bucket >= numBuckets) continue;
          if (!vcnBuckets.has(vcnId)) {
            vcnBuckets.set(vcnId, new Float64Array(numBuckets));
            vcnBucketCount.set(vcnId, new Uint32Array(numBuckets));
            vcnBucketSet.set(vcnId, new Uint8Array(numBuckets));
            vcnEnergy.set(vcnId, 0);
          }
          vcnBuckets.get(vcnId)![bucket] = 0;
          vcnBucketCount.get(vcnId)![bucket] = 1;
          vcnBucketSet.get(vcnId)![bucket] = 1;
          continue;
        }

        if (et !== "model.power_output") continue;

        const tsObj = e["ts"] as { logical_s: number } | undefined;
        if (!tsObj) continue;
        const logS = tsObj.logical_s;
        const vcnId = (e["vcn_id"] as string | undefined) ?? "";
        if (!vcnId) continue;
        const payload = (e["payload"] ?? {}) as Record<string, unknown>;
        const powerKw = (payload["power_kw"] as number) ?? 0;

        const bucket = Math.floor((logS - runStartS) / BUCKET_S);
        if (bucket < 0 || bucket >= numBuckets) continue;

        if (!vcnBuckets.has(vcnId)) {
          vcnBuckets.set(vcnId, new Float64Array(numBuckets));
          vcnBucketCount.set(vcnId, new Uint32Array(numBuckets));
          vcnBucketSet.set(vcnId, new Uint8Array(numBuckets));
          vcnEnergy.set(vcnId, 0);
        }
        vcnBuckets.get(vcnId)![bucket] += powerKw;
        vcnBucketCount.get(vcnId)![bucket]++;
        vcnBucketSet.get(vcnId)![bucket] = 1;
        vcnEnergy.set(vcnId, (vcnEnergy.get(vcnId) ?? 0) + powerKw * BUCKET_S);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  const totalVcns = vcnBuckets.size;

  // Select top N VCNs by total energy
  const selectedVcns = [...vcnEnergy.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxVcns)
    .map(([vcnId]) => vcnId);

  // Convert to ChartPoint arrays
  const series: Record<string, ChartPoint[]> = {};
  for (const vcnId of selectedVcns) {
    const buckets = vcnBuckets.get(vcnId)!;
    const counts = vcnBucketCount.get(vcnId)!;
    const bucketSet = vcnBucketSet.get(vcnId)!;
    const points: ChartPoint[] = [];
    for (let b = 0; b < numBuckets; b++) {
      if (bucketSet[b]) {
        const avg = counts[b] > 0 ? buckets[b] / counts[b] : 0;
        points.push({
          t: Math.round((runStartS + b * BUCKET_S) * 1000),
          actual: Math.round(avg * 100) / 100,
          setpoint: 0,  // not shown per-VCN (fleet setpoint shown in fleet chart)
        });
      }
    }
    series[vcnId] = points;
  }

  // Build scpExpiries map: only true expiries — those where no renewal arrived before expiryMs.
  // SCPs are collected in arrival order. For each SCP[i], the renewal would be SCP[i+1].
  // If SCP[i+1].acceptedMs < SCP[i].expiryMs, the SCP was renewed before expiry (no marker).
  // The last SCP for a VCN always expires (no renewal follows it), but only emit if it falls
  // within the run window to avoid markers after the session ends.
  const scpExpiries: Record<string, number[]> = {};
  const runEndMs = runEndS * 1000;
  for (const vcnId of selectedVcns) {
    const accepts = vcnScpAccepts.get(vcnId);
    if (!accepts || accepts.length === 0) continue;
    // Sort by accept time (telemetry should already be ordered, but guard against reordering)
    accepts.sort((a, b) => a.acceptedMs - b.acceptedMs);
    const trueExpiries: number[] = [];
    for (let i = 0; i < accepts.length; i++) {
      const { expiryMs } = accepts[i];
      const nextAcceptMs = i + 1 < accepts.length ? accepts[i + 1].acceptedMs : Infinity;
      // True expiry: next SCP arrives after (or at) this one's expiry time, AND expiry is within run
      if (nextAcceptMs >= expiryMs && expiryMs <= runEndMs) {
        trueExpiries.push(expiryMs);
      }
    }
    if (trueExpiries.length > 0) scpExpiries[vcnId] = trueExpiries;
  }

  return { vcns: selectedVcns, series, totalVcns, scpExpiries };
}
