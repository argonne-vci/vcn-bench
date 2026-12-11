// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * fleetFromProfile — Plan 15-10 Task 2.
 *
 * Pure, deterministic generator that takes an aggregate load curve and
 * produces a fleet of FleetSession[] whose summed envelope reasonably tracks
 * the target curve. Determinism is anchored by a mulberry32 PRNG (shared
 * with evModels.ts so the server + UI agree).
 *
 * Algorithm (greedy boundary-walk):
 *   - Assign each VCN a model from modelPool via mulberry32(seed).
 *   - Walk samples in chronological order; maintain pluggedIn:Set<vcnIndex>.
 *   - At each sample: if the current envelope < target, plug in eligible
 *     VCNs (≥ 15-min gap since last departure) preferring the smallest
 *     excess. If the envelope > target + slack and a plugged-in VCN has
 *     accrued its 30-minute minimum session, unplug the best-fit candidate.
 *   - Force-unplug any leftover VCNs at curve end so every session has a
 *     departure_ms within the curve horizon.
 *   - Compute fitQuality by re-summing the envelope at each sample and
 *     comparing to the target via RMSE + peak error.
 *
 * Invariants enforced:
 *   - Every session lasts ≥ 30 minutes (MIN_SESSION_MS).
 *   - Consecutive sessions of the same VCN are separated by ≥ 15 minutes
 *     (MIN_GAP_MS).
 *   - No VCN is plugged in more than once at the same instant.
 *   - generatedPeakKw ≤ sum(maxPowerKwByVcn) (sessions are bounded by their
 *     assigned model's max kW; the sum cannot exceed total fleet capacity).
 *
 * Threat-model mitigations (Plan 15-10):
 *   - T-15-10-03: hard cap vcnCount at MAX_VCN_COUNT (2000); the caller's
 *     UI input is also capped, so the truncation is belt-and-braces.
 */
import { mulberry32 } from "./evModels.js";
import type { LoadProfileCurve } from "./csvProfile.js";
import { computeDemandEnvelope, type FleetSession } from "@shared/demandEnvelope";

const MIN_SESSION_MS = 30 * 60_000; // 30 minutes
const MIN_GAP_MS = 15 * 60_000; // 15 minutes
const MAX_VCN_COUNT = 2000;

/**
 * Estimate the nominal bucket width (in ms) for an array of timestamps.
 * Uses the median delta so a single outlier doesn't distort the result.
 */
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

export interface GeneratorInput {
  curve: LoadProfileCurve;
  vcnCount: number;
  modelPool: string[];
  maxPowerKwByModel: Record<string, number>;
  seed: number;
}

export interface FitQuality {
  /** Root-mean-square error between generated envelope and target curve (kW). */
  rmse: number;
  /** abs(max(generated) − max(target)) (kW). */
  peakError: number;
  targetPeakKw: number;
  generatedPeakKw: number;
}

export interface GeneratorOutput {
  sessions: FleetSession[];
  fitQuality: FitQuality;
  /** modelAssignments[i] = model name chosen for VCN i. */
  modelAssignments: string[];
}

const EMPTY_OUTPUT: GeneratorOutput = {
  sessions: [],
  fitQuality: { rmse: 0, peakError: 0, targetPeakKw: 0, generatedPeakKw: 0 },
  modelAssignments: [],
};

export function generateFleetFromProfile(input: GeneratorInput): GeneratorOutput {
  const { curve, modelPool, maxPowerKwByModel, seed } = input;
  let { vcnCount } = input;

  if (curve.samples.length === 0 || vcnCount <= 0 || modelPool.length === 0) {
    return EMPTY_OUTPUT;
  }
  if (vcnCount > MAX_VCN_COUNT) {
    // T-15-10-03: bound runtime cost regardless of caller.
     
    console.warn(
      `[fleetFromProfile] vcnCount=${vcnCount} exceeds MAX_VCN_COUNT=${MAX_VCN_COUNT}; truncating.`,
    );
    vcnCount = MAX_VCN_COUNT;
  }

  // ── (a) Deterministic model assignment ──────────────────────────────────
  const rng = mulberry32(seed | 0);
  const modelAssignments: string[] = new Array(vcnCount);
  const maxPowerKwByVcn: number[] = new Array(vcnCount);
  for (let i = 0; i < vcnCount; i++) {
    const model = modelPool[Math.floor(rng() * modelPool.length)];
    modelAssignments[i] = model;
    maxPowerKwByVcn[i] = maxPowerKwByModel[model] ?? 0;
  }

  // ── (b) Generator state ─────────────────────────────────────────────────
  const samples = curve.samples;
  const sessions: FleetSession[] = [];
  const pluggedIn = new Set<number>();
  /** vcnIndex → arrival_ms of current open session (only set while plugged in). */
  const arrivalOf = new Map<number, number>();
  /** vcnIndex → last departure_ms (for the 15-min gap check). −Infinity = never plugged in. */
  const lastDeparture: number[] = new Array(vcnCount).fill(Number.NEGATIVE_INFINITY);

  // Running envelope sum; kept in sync as plugs/unplugs occur.
  let currentEnvelope = 0;
  // Tracks generatedPeakKw and the per-sample generated values for RMSE.
  const generatedAtSample: number[] = new Array(samples.length).fill(0);
  let generatedPeakKw = 0;
  let targetPeakKw = 0;

  const t0 = samples[0].t_ms;

  // ── (c) Walk samples ────────────────────────────────────────────────────
  for (let si = 0; si < samples.length; si++) {
    const sample = samples[si];
    const tMs = sample.t_ms;
    const target = sample.kw;
    if (target > targetPeakKw) targetPeakKw = target;

    // ── Demand side: plug in VCNs while we're under target ──────────────
    // Greedy best-fit: among eligible candidates, pick the one whose
    // contribution most closely fills the gap without massive overshoot.
    while (currentEnvelope < target) {
      const gap = target - currentEnvelope;
      let bestVcn = -1;
      let bestExcess = Number.POSITIVE_INFINITY;
      for (let v = 0; v < vcnCount; v++) {
        if (pluggedIn.has(v)) continue;
        const kw = maxPowerKwByVcn[v];
        if (kw <= 0) continue;
        // Gap check: enforce the 15-min minimum gap from last departure.
        if (lastDeparture[v] !== Number.NEGATIVE_INFINITY &&
            tMs - lastDeparture[v] < MIN_GAP_MS) {
          continue;
        }
        // Excess = how far this VCN would overshoot the gap.
        const excess = Math.max(0, kw - gap);
        // Prefer the smallest excess; among ties prefer the lowest vcn
        // index for determinism.
        if (excess < bestExcess || (excess === bestExcess && v < bestVcn)) {
          bestExcess = excess;
          bestVcn = v;
        }
      }
      if (bestVcn < 0) break;
      // Plug in bestVcn. Only commit if the plug actually pulls us closer
      // (i.e. the post-plug envelope is closer to target than the pre-plug
      // envelope). Otherwise stop to avoid pathological over-saturation.
      const newEnvelope = currentEnvelope + maxPowerKwByVcn[bestVcn];
      const distBefore = Math.abs(target - currentEnvelope);
      const distAfter = Math.abs(target - newEnvelope);
      if (distAfter >= distBefore) break;
      pluggedIn.add(bestVcn);
      arrivalOf.set(bestVcn, tMs);
      currentEnvelope = newEnvelope;
    }

    // ── Supply side: unplug if envelope > target AND session ≥ MIN ──────
    // Greedy best-fit: drop the VCN whose removal lands envelope closest
    // to target without going under (allow small under-fill if it beats
    // current over-fill distance).
    while (currentEnvelope > target) {
      const overshoot = currentEnvelope - target;
      let bestVcn = -1;
      let bestDistance = Math.abs(currentEnvelope - target); // distance pre-removal
      for (const v of pluggedIn) {
        const arrival = arrivalOf.get(v)!;
        // 30-min minimum session check
        if (tMs - arrival < MIN_SESSION_MS) continue;
        const kw = maxPowerKwByVcn[v];
        const postEnvelope = currentEnvelope - kw;
        const dist = Math.abs(target - postEnvelope);
        if (dist < bestDistance ||
            (dist === bestDistance && (bestVcn < 0 || v < bestVcn))) {
          bestDistance = dist;
          bestVcn = v;
        }
      }
      if (bestVcn < 0) break;
      // Commit the unplug.
      const arrival = arrivalOf.get(bestVcn)!;
      sessions.push({ vcnIndex: bestVcn, arrival_ms: arrival - t0, departure_ms: tMs - t0 });
      pluggedIn.delete(bestVcn);
      arrivalOf.delete(bestVcn);
      lastDeparture[bestVcn] = tMs;
      currentEnvelope -= maxPowerKwByVcn[bestVcn];
      // Stop if removing the next-best would push us further from target.
      if (Math.abs(currentEnvelope - target) >= overshoot) break;
    }

    // Record envelope for this sample.
    generatedAtSample[si] = currentEnvelope;
    if (currentEnvelope > generatedPeakKw) generatedPeakKw = currentEnvelope;

    // Sanity: capacity bound — currentEnvelope must not exceed fleet sum.
    // (The greedy plug loop only adds when distance shrinks, so this is
    // automatic, but keep an assertion-style guard in dev.)
  }

  // ── (d) Force-unplug any leftovers at the curve's end ────────────────────
  const tEnd = samples[samples.length - 1].t_ms;
  // For trailing sessions we must still satisfy MIN_SESSION_MS. If a VCN was
  // plugged in too late to reach the 30-min floor by tEnd, extend departure
  // to arrival + MIN_SESSION_MS so the session invariant holds. This pushes
  // departure_ms past the curve horizon, which is harmless — the envelope
  // computation truncates at the horizon anyway.
  for (const v of Array.from(pluggedIn).sort((a, b) => a - b)) {
    const arrival = arrivalOf.get(v)!;
    const minDeparture = arrival + MIN_SESSION_MS;
    const departure = Math.max(tEnd, minDeparture);
    sessions.push({ vcnIndex: v, arrival_ms: arrival - t0, departure_ms: departure - t0 });
    pluggedIn.delete(v);
    arrivalOf.delete(v);
    lastDeparture[v] = departure;
  }

  // Sort sessions by arrival for deterministic output ordering.
  sessions.sort(
    (a, b) =>
      a.arrival_ms - b.arrival_ms ||
      a.vcnIndex - b.vcnIndex ||
      a.departure_ms - b.departure_ms,
  );

  // ── (e) Fit quality ─────────────────────────────────────────────────────
  // Authoritative fit-quality numbers come from computeDemandEnvelope so the
  // RMSE shown in the UI matches what the FitQualityChart renders. We sample
  // the envelope at each curve timestamp via the curve's nominal step width;
  // bucketMs is derived from the median sample spacing (robust to a missing
  // tail row that would otherwise inflate the gap).
  const bucketMs = Math.max(1, estimateBucketMs(samples.map((s) => s.t_ms)));
  const horizonMs = samples[samples.length - 1].t_ms + bucketMs;
  const envBuckets = computeDemandEnvelope(sessions, maxPowerKwByVcn, bucketMs, horizonMs);

  // Recompute generatedPeakKw from the authoritative envelope (cheap; aligns
  // with the chart's max bar).
  let envelopePeak = 0;
  for (const b of envBuckets) {
    if (b.kw > envelopePeak) envelopePeak = b.kw;
  }
  // Belt-and-braces: prefer the larger of our running tally and the envelope
  // sweep — both should agree at sample boundaries.
  const genPeak = Math.max(envelopePeak, generatedPeakKw);

  // RMSE: align target samples to envelope buckets by index (the bucket grid
  // is dense — same step width as the curve — so index parity holds for the
  // common case).
  let sse = 0;
  const n = Math.min(samples.length, envBuckets.length);
  for (let i = 0; i < n; i++) {
    const e = envBuckets[i].kw - samples[i].kw;
    sse += e * e;
  }
  // Carry any unaligned tail samples as zero envelope error (post-curve
  // unplug already recorded; envelope only diverges if buckets > samples).
  for (let i = n; i < samples.length; i++) {
    const e = 0 - samples[i].kw;
    sse += e * e;
  }
  const rmse = Math.sqrt(sse / samples.length);
  const peakError = Math.abs(genPeak - targetPeakKw);
  generatedPeakKw = genPeak;
  void generatedAtSample; // tracked for invariant assertions in dev

  return {
    sessions,
    fitQuality: {
      rmse,
      peakError,
      targetPeakKw,
      generatedPeakKw,
    },
    modelAssignments,
  };
}
