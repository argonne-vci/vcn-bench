// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * fleetFromProfile.test.ts — Plan 15-10 Task 2.
 *
 * Pure generator generateFleetFromProfile + fit-quality scoring.
 */
import { describe, it, expect } from "vitest";
import { generateFleetFromProfile } from "./fleetFromProfile.js";
import type { LoadProfileCurve } from "./csvProfile.js";

function makeCurve(samples: Array<{ t_ms: number; kw: number }>): LoadProfileCurve {
  return {
    samples,
    detectedColumns: { time: "t", kw: "kw" },
    warnings: [],
  };
}

const BOLT = "Chevy_Bolt_2017";
const BOLT_KW = 7.7;

describe("generateFleetFromProfile", () => {
  it("Test 1: is deterministic — identical inputs produce identical outputs", () => {
    const samples = Array.from({ length: 60 }, (_, i) => ({
      t_ms: i * 60_000,
      kw: 30 + (i % 10) * 5,
    }));
    const curve = makeCurve(samples);
    const input = {
      curve,
      vcnCount: 10,
      modelPool: [BOLT],
      maxPowerKwByModel: { [BOLT]: BOLT_KW },
      seed: 42,
    };

    const a = generateFleetFromProfile(input);
    const b = generateFleetFromProfile(input);
    expect(JSON.stringify(a)).toEqual(JSON.stringify(b));
  });

  it("Test 2: holds the pluggedIn invariant — no double-start, >= 30min sessions, >= 15min gaps", () => {
    const samples = Array.from({ length: 24 * 60 }, (_, i) => ({
      t_ms: i * 60_000,
      // Sinusoidal load 100 ± 80 kW over the day
      kw: 100 + 80 * Math.sin((i / (24 * 60)) * 2 * Math.PI),
    }));
    const curve = makeCurve(samples);
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 50,
      modelPool: [BOLT, "Tesla_Model_3_2024"],
      maxPowerKwByModel: { [BOLT]: BOLT_KW, "Tesla_Model_3_2024": 11.5 },
      seed: 7,
    });

    // Group sessions per VCN
    const byVcn = new Map<number, Array<{ arrival_ms: number; departure_ms: number }>>();
    for (const s of result.sessions) {
      if (!byVcn.has(s.vcnIndex)) byVcn.set(s.vcnIndex, []);
      byVcn.get(s.vcnIndex)!.push({ arrival_ms: s.arrival_ms, departure_ms: s.departure_ms });
    }

    for (const [vcn, sessions] of byVcn) {
      sessions.sort((a, b) => a.arrival_ms - b.arrival_ms);
      for (let i = 0; i < sessions.length; i++) {
        const s = sessions[i];
        // ≥ 30 minutes
        expect(s.departure_ms - s.arrival_ms, `vcn ${vcn} session ${i} length`).toBeGreaterThanOrEqual(30 * 60_000);
        if (i > 0) {
          const prev = sessions[i - 1];
          // No overlap
          expect(s.arrival_ms, `vcn ${vcn} session ${i} no overlap with prev`).toBeGreaterThan(prev.departure_ms);
          // ≥ 15-minute gap
          expect(s.arrival_ms - prev.departure_ms, `vcn ${vcn} gap ${i}`).toBeGreaterThanOrEqual(15 * 60_000);
        }
      }
    }
  });

  it("Test 3: tracks a step curve to within reasonable RMSE", () => {
    // 0 kW for first 30 min, 100 kW for next 60 min, 0 kW after — 180 min total
    const samples: Array<{ t_ms: number; kw: number }> = [];
    for (let i = 0; i < 180; i++) {
      const t_ms = i * 60_000;
      let kw = 0;
      if (i >= 30 && i < 90) kw = 100;
      samples.push({ t_ms, kw });
    }
    const curve = makeCurve(samples);
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 20,
      modelPool: [BOLT],
      maxPowerKwByModel: { [BOLT]: BOLT_KW },
      seed: 1,
    });

    // RMSE should be a reasonable fraction of the peak. The exact tracking
    // bound depends on VCN granularity (each VCN contributes 7.7 kW chunks
    // → 100 kW peak ≈ 13 VCNs); we just require the algorithm produced
    // some sessions and rmse is bounded.
    expect(result.sessions.length).toBeGreaterThan(0);
    expect(result.fitQuality.rmse).toBeLessThan(50); // < 50% of peak
    expect(result.fitQuality.targetPeakKw).toBeGreaterThanOrEqual(99);
  });

  it("Test 4: output shape includes sessions, fitQuality, modelAssignments", () => {
    const curve = makeCurve([
      { t_ms: 0, kw: 10 },
      { t_ms: 60_000, kw: 20 },
      { t_ms: 120_000, kw: 0 },
    ]);
    const pool = [BOLT, "Tesla_Model_Y_2024"];
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 5,
      modelPool: pool,
      maxPowerKwByModel: { [BOLT]: BOLT_KW, "Tesla_Model_Y_2024": 11.5 },
      seed: 42,
    });

    expect(Array.isArray(result.sessions)).toBe(true);
    expect(result.fitQuality).toMatchObject({
      rmse: expect.any(Number),
      peakError: expect.any(Number),
      targetPeakKw: expect.any(Number),
      generatedPeakKw: expect.any(Number),
    });
    expect(result.modelAssignments).toHaveLength(5);
    for (const m of result.modelAssignments) {
      expect(pool).toContain(m);
    }
  });

  it("Test 5: empty curve → empty shape", () => {
    const curve = makeCurve([]);
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 10,
      modelPool: [BOLT],
      maxPowerKwByModel: { [BOLT]: BOLT_KW },
      seed: 1,
    });
    expect(result.sessions).toEqual([]);
    expect(result.modelAssignments).toEqual([]);
    expect(result.fitQuality).toEqual({
      rmse: 0,
      peakError: 0,
      targetPeakKw: 0,
      generatedPeakKw: 0,
    });
  });

  it("Test 6: vcnCount = 0 → empty shape", () => {
    const curve = makeCurve([
      { t_ms: 0, kw: 10 },
      { t_ms: 60_000, kw: 20 },
    ]);
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 0,
      modelPool: [BOLT],
      maxPowerKwByModel: { [BOLT]: BOLT_KW },
      seed: 1,
    });
    expect(result.sessions).toEqual([]);
    expect(result.modelAssignments).toEqual([]);
    expect(result.fitQuality).toEqual({
      rmse: 0,
      peakError: 0,
      targetPeakKw: 0,
      generatedPeakKw: 0,
    });
  });

  it("Test 7: curve peak exceeding fleet capacity → peakError reflects gap, capacities never violated", () => {
    // 5 VCNs * 7.7 kW = 38.5 kW total fleet capacity
    const samples: Array<{ t_ms: number; kw: number }> = [];
    for (let i = 0; i < 120; i++) {
      samples.push({ t_ms: i * 60_000, kw: 200 }); // 200 kW demand >> 38.5 kW capacity
    }
    const curve = makeCurve(samples);
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 5,
      modelPool: [BOLT],
      maxPowerKwByModel: { [BOLT]: BOLT_KW },
      seed: 1,
    });

    // No generated bucket should exceed the total fleet capacity.
    const totalCapacity = 5 * BOLT_KW;
    expect(result.fitQuality.generatedPeakKw).toBeLessThanOrEqual(totalCapacity + 1e-6);
    expect(result.fitQuality.targetPeakKw).toBe(200);
    // peakError reflects the gap (>0).
    expect(result.fitQuality.peakError).toBeGreaterThan(100);
  });

  it("Test 8: vcnCount=1000 × 1440 samples runs in < 500ms", () => {
    const samples = Array.from({ length: 1440 }, (_, i) => ({
      t_ms: i * 60_000,
      kw: 500 + 400 * Math.sin((i / 1440) * 2 * Math.PI),
    }));
    const curve = makeCurve(samples);

    const t0 = performance.now();
    const result = generateFleetFromProfile({
      curve,
      vcnCount: 1000,
      modelPool: [BOLT, "Tesla_Model_3_2024"],
      maxPowerKwByModel: { [BOLT]: BOLT_KW, "Tesla_Model_3_2024": 11.5 },
      seed: 99,
    });
    const elapsed = performance.now() - t0;

    expect(result.sessions.length).toBeGreaterThan(0);
    expect(result.modelAssignments).toHaveLength(1000);
    expect(elapsed, `generator took ${elapsed.toFixed(1)}ms`).toBeLessThan(500);
  }, 5000);
});
