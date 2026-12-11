// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Demand envelope — Plan 15-09 / ENV-01..04.
 *
 * The fleet-mode preview replaces the physics simulator with a pure stepped
 * sum: at each time bucket, accumulate the max kW of every VCN currently
 * plugged in. This scales to 1000+ VCNs because there is no per-VCN ODE on
 * the hot path — the algorithm is O((n + b) log n) for n sessions and b
 * buckets, dominated by the sort of 2n boundary events.
 *
 * Inputs (FleetSession[]) come from `control.session.start` blocks in the
 * scenario builder — `extractFleetSessionsFromBlocks` does the projection
 * and filters out defensive cases (degenerate spans, non-vcn_N targets) so
 * the pure computation stays simple.
 *
 * Threat-model mitigations (T-15-09-01..03):
 *   - extractFleetSessionsFromBlocks drops sessions with departure ≤ arrival
 *     (T-15-09-02) so the sweep never sees a negative-width interval.
 *   - computeDemandEnvelope skips sessions whose vcnIndex falls outside
 *     `maxPowerKwByVcn.length` (T-15-09-03) — a tampered YAML cannot read
 *     out-of-bounds.
 *   - Bucket count is bounded upstream by the hook (≤ 500 buckets) and the
 *     sort is O(n log n); Test 7 enforces the perf ceiling (T-15-09-01).
 */

// Minimal structural type — only the fields extractFleetSessionsFromBlocks reads.
// TypeScript structural typing ensures the full client ScenarioBlock satisfies
// this interface; existing client callers pass through unchanged.
export interface ScenarioBlock {
  action: string;
  target: string;
  span: { start: number; end: number };
}

export interface EnvelopeBucket {
  /** Bucket start time in ms (relative to scenario start). */
  t: number;
  /** Sum of maxPowerKw across all VCNs plugged in at time t. */
  kw: number;
}

export interface FleetSession {
  /** 0-based VCN slot index (parsed from `vcn_<N>` target). */
  vcnIndex: number;
  /** Plug-in time in ms (block span start). */
  arrival_ms: number;
  /** Plug-out time in ms (block span end). */
  departure_ms: number;
}

/**
 * Build a stepped-sum kW envelope.
 *
 * Algorithm: each session contributes two boundary events,
 *   (arrival_ms, +maxPowerKwByVcn[vcnIndex]) and
 *   (departure_ms, -maxPowerKwByVcn[vcnIndex]).
 * Sort events by time, then sweep emitting one bucket per `bucketMs` step
 * with the current running sum. The final bucket (>= max departure) records
 * the post-departure 0 baseline so the chart's stepAfter render visibly
 * drops back to zero rather than ending mid-step.
 *
 * @param sessions          Fleet sessions (typically from extractFleetSessionsFromBlocks).
 * @param maxPowerKwByVcn   Per-VCN max kW; index i = VCN slot i.
 * @param bucketMs          Width of each bucket in ms (must be > 0).
 * @param horizonMs         Optional time horizon; defaults to
 *                          max(departure_ms) + bucketMs so the trailing 0
 *                          bucket is included.
 */
export function computeDemandEnvelope(
  sessions: FleetSession[],
  maxPowerKwByVcn: number[],
  bucketMs: number,
  horizonMs?: number,
): EnvelopeBucket[] {
  if (sessions.length === 0) return [];
  if (bucketMs <= 0) return [];

  type Event = { t: number; delta: number };
  const events: Event[] = [];
  let maxDeparture = 0;

  for (const s of sessions) {
    // T-15-09-03: defensive bounds check on vcnIndex
    if (s.vcnIndex < 0 || s.vcnIndex >= maxPowerKwByVcn.length) continue;
    const kw = maxPowerKwByVcn[s.vcnIndex];
    if (!Number.isFinite(kw) || kw <= 0) continue;
    if (s.departure_ms <= s.arrival_ms) continue; // belt-and-braces (also dropped by extractor)
    events.push({ t: s.arrival_ms, delta: +kw });
    events.push({ t: s.departure_ms, delta: -kw });
    if (s.departure_ms > maxDeparture) maxDeparture = s.departure_ms;
  }

  if (events.length === 0) return [];

  // Sort by time; ties: process drops (-delta) BEFORE adds (+delta) so a
  // session ending and another starting at the same instant doesn't briefly
  // show their sum. (Order doesn't change bucket emission though, since
  // emitBucket reads the running sum AT bucket start.)
  events.sort((a, b) => (a.t - b.t) || (a.delta - b.delta));

  const horizon = horizonMs ?? (maxDeparture + bucketMs);
  if (horizon <= 0) return [];

  const bucketCount = Math.ceil(horizon / bucketMs);
  const out: EnvelopeBucket[] = new Array(bucketCount);

  let eventIdx = 0;
  let running = 0;
  for (let i = 0; i < bucketCount; i++) {
    const tBucket = i * bucketMs;
    // Advance the event pointer through every event whose time is ≤ tBucket.
    // The bucket records the running sum AT its start (stepAfter semantics).
    while (eventIdx < events.length && events[eventIdx].t <= tBucket) {
      running += events[eventIdx].delta;
      eventIdx++;
    }
    // Floating-point noise guard — sums of equal-and-opposite floats can
    // leave a sub-ULP residual; clamp.
    out[i] = { t: tBucket, kw: Math.abs(running) < 1e-9 ? 0 : running };
  }
  return out;
}

/**
 * Project a builder timeline down to fleet sessions for envelope computation.
 *
 * Only `control.session.start` blocks whose target matches `^vcn_(\d+)$` and
 * whose span is strictly positive (departure > arrival) are included.
 * Malformed/degenerate blocks never reach the envelope sweep (T-15-09-02).
 */
const VCN_TARGET_RE = /^vcn_(\d+)$/;

export function extractFleetSessionsFromBlocks(
  blocks: ScenarioBlock[],
): FleetSession[] {
  const out: FleetSession[] = [];

  for (const b of blocks) {
    if (b.action !== "control.session.start") continue;
    const m = VCN_TARGET_RE.exec(b.target);
    if (!m) continue;
    const vcnIndex = parseInt(m[1], 10);
    if (!Number.isFinite(vcnIndex) || vcnIndex < 0) continue;
    const arrival_ms = b.span.start;
    const departure_ms = b.span.end;
    if (!Number.isFinite(arrival_ms) || !Number.isFinite(departure_ms)) continue;
    if (departure_ms <= arrival_ms) continue; // T-15-09-02
    out.push({ vcnIndex, arrival_ms, departure_ms });
  }

  return out;
}
