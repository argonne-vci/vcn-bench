// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * computeDemandEnvelope — Plan 15-09 / ENV-01.
 *
 * Pure module: builds a stepped-sum kW envelope from fleet sessions and a
 * per-VCN maxPowerKw[] vector. The envelope is the fleet-mode preview data
 * source — it scales to 1000+ VCNs because there is no per-VCN physics
 * simulator on the hot path (Test 7 enforces the perf budget).
 *
 * Moved to shared/ in Plan 27-01 so metrics/energy.ts can import without
 * crossing the client/ boundary (D-01).
 */
import { describe, it, expect } from "vitest";
import {
  computeDemandEnvelope,
  extractFleetSessionsFromBlocks,
  type FleetSession,
  type EnvelopeBucket,
  type ScenarioBlock,  // now exported from the shared module itself
} from "./demandEnvelope.js";

describe("computeDemandEnvelope", () => {
  it("Test 1: empty sessions returns []", () => {
    expect(computeDemandEnvelope([], [], 1000)).toEqual([]);
  });

  it("Test 2: single session 0–60000ms at 11 kW, bucketMs=10000 returns 7 buckets ending at kw=0", () => {
    const sessions: FleetSession[] = [
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 60_000 },
    ];
    const buckets = computeDemandEnvelope(sessions, [11], 10_000);
    expect(buckets.length).toBe(7);
    // Buckets 0..5 are inside the session (departure exclusive, stepAfter shape)
    for (let i = 0; i < 6; i++) {
      expect(buckets[i]).toEqual({ t: i * 10_000, kw: 11 });
    }
    // Bucket 6 (t=60000) records the post-departure drop to 0 — this is what
    // makes the stepAfter chart visually fall back to baseline.
    expect(buckets[6]).toEqual({ t: 60_000, kw: 0 });
  });

  it("Test 3: overlapping sessions sum correctly per bucket", () => {
    const sessions: FleetSession[] = [
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 30_000 },
      { vcnIndex: 1, arrival_ms: 10_000, departure_ms: 40_000 },
    ];
    const buckets = computeDemandEnvelope(sessions, [11, 22], 10_000);
    // Buckets at t=0,10000,20000,30000,40000 — last bucket records the
    // post-final-departure drop to 0.
    expect(buckets[0]).toEqual({ t: 0, kw: 11 }); // only VCN 0 plugged
    expect(buckets[1]).toEqual({ t: 10_000, kw: 33 }); // both plugged → 11+22
    expect(buckets[2]).toEqual({ t: 20_000, kw: 33 }); // both still plugged
    expect(buckets[3]).toEqual({ t: 30_000, kw: 22 }); // VCN 0 departed, VCN 1 stays
    expect(buckets[4]).toEqual({ t: 40_000, kw: 0 }); // both gone
  });

  it("Test 4: a multi-session VCN drops to zero between its windows", () => {
    const sessions: FleetSession[] = [
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 10_000 },
      { vcnIndex: 0, arrival_ms: 20_000, departure_ms: 30_000 },
    ];
    const buckets = computeDemandEnvelope(sessions, [11], 10_000);
    expect(buckets[0]).toEqual({ t: 0, kw: 11 });
    expect(buckets[1]).toEqual({ t: 10_000, kw: 0 });
    expect(buckets[2]).toEqual({ t: 20_000, kw: 11 });
    expect(buckets[3]).toEqual({ t: 30_000, kw: 0 });
  });

  it("Test 5: zero-power stretches emit explicit 0 buckets (not skipped)", () => {
    // A session that ends well before the horizon — the buckets between the
    // departure and the horizon must record kw=0 explicitly so the chart
    // renders the dip rather than interpolating across the gap.
    const sessions: FleetSession[] = [
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 10_000 },
    ];
    // horizonMs = 50_000 → buckets at t=0,10000,20000,30000,40000
    const buckets = computeDemandEnvelope(sessions, [11], 10_000, 50_000);
    expect(buckets.length).toBe(5);
    expect(buckets[0]).toEqual({ t: 0, kw: 11 });
    expect(buckets[1]).toEqual({ t: 10_000, kw: 0 });
    expect(buckets[2]).toEqual({ t: 20_000, kw: 0 });
    expect(buckets[3]).toEqual({ t: 30_000, kw: 0 });
    expect(buckets[4]).toEqual({ t: 40_000, kw: 0 });
  });

  it("Test 6: sum is never larger than the literal sum of participating VCNs' maxPowerKw (5-VCN sanity)", () => {
    const sessions: FleetSession[] = [
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 50_000 },
      { vcnIndex: 1, arrival_ms: 5_000, departure_ms: 45_000 },
      { vcnIndex: 2, arrival_ms: 10_000, departure_ms: 40_000 },
      { vcnIndex: 3, arrival_ms: 15_000, departure_ms: 35_000 },
      { vcnIndex: 4, arrival_ms: 20_000, departure_ms: 30_000 },
    ];
    const maxPowerKwByVcn = [11, 22, 50, 7.7, 250];
    const ceiling = maxPowerKwByVcn.reduce((a, b) => a + b, 0); // 340.7
    const buckets = computeDemandEnvelope(sessions, maxPowerKwByVcn, 1_000);
    for (const b of buckets) {
      expect(b.kw).toBeLessThanOrEqual(ceiling + 1e-9);
      expect(b.kw).toBeGreaterThanOrEqual(0);
    }
    // Sanity: at t in [20_000, 30_000) ALL five VCNs are plugged → kw === ceiling
    const peak = buckets.find((b) => b.t === 20_000);
    expect(peak).toBeDefined();
    expect(peak!.kw).toBeCloseTo(ceiling, 6);
  });

  it("Test 7: perf budget — 1000 VCNs × 500 buckets in < 200ms", () => {
    const VCNS = 1000;
    const HORIZON_MS = 50_000;
    const BUCKET_MS = 100; // → 500 buckets
    const maxPowerKwByVcn = new Array(VCNS).fill(11);
    const sessions: FleetSession[] = [];
    // Deterministic pseudo-random window per VCN (no Math.random in tests for repeatability)
    let s = 12345 | 0;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    for (let i = 0; i < VCNS; i++) {
      const start = Math.floor(rnd() * (HORIZON_MS - 5_000));
      const dur = 1_000 + Math.floor(rnd() * 10_000);
      sessions.push({
        vcnIndex: i,
        arrival_ms: start,
        departure_ms: start + dur,
      });
    }

    const t0 = performance.now();
    const buckets: EnvelopeBucket[] = computeDemandEnvelope(
      sessions,
      maxPowerKwByVcn,
      BUCKET_MS,
      HORIZON_MS,
    );
    const elapsed = performance.now() - t0;

    expect(buckets.length).toBe(500);
    // Generous ceiling — algorithm is O((n+b) log n); we want ample headroom
    // even on slower CI hosts.
    expect(elapsed).toBeLessThan(200);
  });

  it("still drops degenerate spans and out-of-bounds vcnIndex after the shared move", () => {
    // Regression: T-15-09-02 (degenerate span drop) and T-15-09-03 (out-of-bounds vcnIndex drop)
    // must be preserved after moving the module from client/src/lib/ to shared/.
    const sessions: FleetSession[] = [
      // Valid session — should appear in result
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 10_000 },
      // Degenerate span (arrival_ms === departure_ms) — T-15-09-02: must be dropped
      { vcnIndex: 0, arrival_ms: 5_000, departure_ms: 5_000 },
      // Out-of-bounds vcnIndex (>= maxPowerKwByVcn.length) — T-15-09-03: must be dropped
      { vcnIndex: 5, arrival_ms: 0, departure_ms: 10_000 },
    ];
    // Only 1 VCN in the power array, so vcnIndex=5 is out-of-bounds
    const buckets = computeDemandEnvelope(sessions, [11], 10_000);
    // Only the valid session (vcnIndex=0) should contribute — same as Test 2 shape
    expect(buckets.length).toBe(2);
    expect(buckets[0]).toEqual({ t: 0, kw: 11 }); // valid session active
    expect(buckets[1]).toEqual({ t: 10_000, kw: 0 }); // post-departure drop
  });
});

describe("extractFleetSessionsFromBlocks", () => {
  it("filters blocks down to control.session.start with vcn_<N> targets", () => {
    const blocks: ScenarioBlock[] = [
      {
        action: "control.session.start",
        target: "vcn_0",
        span: { start: 0, end: 60_000 },
      },
      {
        action: "control.session.start",
        target: "vcn_5",
        span: { start: 10_000, end: 30_000 },
      },
      // Should be skipped — wrong action
      {
        action: "control.setpoint",
        target: "all",
        span: { start: 0, end: 5_000 },
      },
      // Should be skipped — target not vcn_N
      {
        action: "control.session.start",
        target: "all",
        span: { start: 0, end: 5_000 },
      },
      // Should be skipped — degenerate span (departure <= arrival) — T-15-09-02
      {
        action: "control.session.start",
        target: "vcn_2",
        span: { start: 1_000, end: 1_000 },
      },
    ];
    const sessions = extractFleetSessionsFromBlocks(blocks);
    expect(sessions).toEqual([
      { vcnIndex: 0, arrival_ms: 0, departure_ms: 60_000 },
      { vcnIndex: 5, arrival_ms: 10_000, departure_ms: 30_000 },
    ]);
  });

  it("returns [] for empty input", () => {
    expect(extractFleetSessionsFromBlocks([])).toEqual([]);
  });
});
