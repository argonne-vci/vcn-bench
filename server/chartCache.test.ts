// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, afterAll } from "vitest";
import { writeFileSync, mkdirSync, existsSync, rmSync } from "fs";
import { join } from "path";

import * as cache from "./chartCache.js";
import type { ChartDataResult, PerVcnChartResult } from "./chartAggregator.js";

const TEST_RUN_ID = `__test_cache_${Date.now()}`;

// This suite writes a real directory under runs/. It had NO cleanup, so every
// `npm test` left one behind — 216 of them had accumulated by 2026-09-02
// (TECH_DEBT_AUDIT F134). Registered before the describe blocks so it runs even
// if a test throws.
afterAll(() => {
  rmSync(join(process.cwd(), "runs", TEST_RUN_ID), { recursive: true, force: true });
});

const sampleFleet: ChartDataResult = {
  physics: [{ t: 1000, actual: 50, setpoint: 60 }],
  meter: [{ t: 1000, actual: 48, setpoint: 60 }],
  physicsSampleCount: 10,
  meterSampleCount: 10,
  rawEventCount: 10,
  truncated: false,
};

// Simulate a full-50 per-VCN result (the ceiling stored in cache)
const full50: PerVcnChartResult = {
  scpExpiries: {},
  vcns: ["vcn-1", "vcn-2", "vcn-3"],
  series: {
    "vcn-1": [{ t: 1000, actual: 25, setpoint: 0 }],
    "vcn-2": [{ t: 1000, actual: 23, setpoint: 0 }],
    "vcn-3": [{ t: 1000, actual: 20, setpoint: 0 }],
  },
  totalVcns: 100,
};

describe("chartCache — fleet", () => {
  it("returns null when cache file does not exist", () => {
    expect(cache.readFleetCache(TEST_RUN_ID, 99991)).toBeNull();
  });

  it("writes and reads back fleet cache correctly", () => {
    cache.writeFleetCache(TEST_RUN_ID, 99992, sampleFleet);
    const result = cache.readFleetCache(TEST_RUN_ID, 99992);
    expect(result).not.toBeNull();
    expect(result!.physics).toEqual(sampleFleet.physics);
    expect(result!.meter).toEqual(sampleFleet.meter);
    expect(result!.physicsSampleCount).toBe(10);
  });

  it("different maxPoints produce separate cache files", () => {
    const a: ChartDataResult = { ...sampleFleet, physicsSampleCount: 111 };
    const b: ChartDataResult = { ...sampleFleet, physicsSampleCount: 222 };
    cache.writeFleetCache(TEST_RUN_ID, 99993, a);
    cache.writeFleetCache(TEST_RUN_ID, 99994, b);
    expect(cache.readFleetCache(TEST_RUN_ID, 99993)!.physicsSampleCount).toBe(111);
    expect(cache.readFleetCache(TEST_RUN_ID, 99994)!.physicsSampleCount).toBe(222);
  });

  it("returns null for a different runId", () => {
    cache.writeFleetCache(TEST_RUN_ID, 99995, sampleFleet);
    expect(cache.readFleetCache("completely-different-run-id", 99995)).toBeNull();
  });

  it("silently returns null for corrupted cache file", () => {
    const dir = join(process.cwd(), "runs", TEST_RUN_ID, "metrics");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "chart_fleet_p99996.json"), "NOT_JSON{{{");
    expect(cache.readFleetCache(TEST_RUN_ID, 99996)).toBeNull();
  });

  it("returns null (recompute) for pre-Phase-36 cache files missing rawEventCount", () => {
    const dir = join(process.cwd(), "runs", TEST_RUN_ID, "metrics");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // Simulate a stale cache written before the truncated-flag was added
    const staleCache = { physics: [], meter: [], physicsSampleCount: 5, meterSampleCount: 5 };
    writeFileSync(join(dir, "chart_fleet_p99997.json"), JSON.stringify(staleCache));
    expect(cache.readFleetCache(TEST_RUN_ID, 99997)).toBeNull();
  });
});

describe("chartCache — per-VCN", () => {
  it("returns null when cache file does not exist", () => {
    expect(cache.readPerVcnCache(TEST_RUN_ID, 10, 88881)).toBeNull();
  });

  it("writes full-50 and reads back at full count", () => {
    cache.writePerVcnCache(TEST_RUN_ID, 88882, full50);
    const result = cache.readPerVcnCache(TEST_RUN_ID, 3, 88882);
    expect(result).not.toBeNull();
    expect(result!.vcns).toEqual(["vcn-1", "vcn-2", "vcn-3"]);
    expect(result!.totalVcns).toBe(100);
  });

  it("slices to maxVcns when requested count < cached count", () => {
    cache.writePerVcnCache(TEST_RUN_ID, 88883, full50);
    const result = cache.readPerVcnCache(TEST_RUN_ID, 2, 88883);
    expect(result).not.toBeNull();
    expect(result!.vcns).toEqual(["vcn-1", "vcn-2"]);
    expect(Object.keys(result!.series)).toEqual(["vcn-1", "vcn-2"]);
    expect(result!.totalVcns).toBe(100);  // totalVcns is the full run count, not the slice
  });

  it("returns full result when maxVcns >= cached count", () => {
    cache.writePerVcnCache(TEST_RUN_ID, 88884, full50);
    const result = cache.readPerVcnCache(TEST_RUN_ID, 50, 88884);
    expect(result!.vcns).toHaveLength(3);
    expect(result!.vcns).toEqual(full50.vcns);
  });

  it("different maxPoints produce separate cache files", () => {
    const a: PerVcnChartResult = { ...full50, totalVcns: 10 };
    const b: PerVcnChartResult = { ...full50, totalVcns: 50 };
    cache.writePerVcnCache(TEST_RUN_ID, 88885, a);
    cache.writePerVcnCache(TEST_RUN_ID, 88886, b);
    expect(cache.readPerVcnCache(TEST_RUN_ID, 3, 88885)!.totalVcns).toBe(10);
    expect(cache.readPerVcnCache(TEST_RUN_ID, 3, 88886)!.totalVcns).toBe(50);
  });

  it("returns null for a different runId", () => {
    cache.writePerVcnCache(TEST_RUN_ID, 88887, full50);
    expect(cache.readPerVcnCache("other-run", 3, 88887)).toBeNull();
  });

  it("silently returns null for corrupted per-VCN cache", () => {
    const dir = join(process.cwd(), "runs", TEST_RUN_ID, "metrics");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "chart_pervcn_p88888.json"), "{bad json");
    expect(cache.readPerVcnCache(TEST_RUN_ID, 3, 88888)).toBeNull();
  });

  it("PERVCN_CACHE_MAX_VCNS is 50", () => {
    expect(cache.PERVCN_CACHE_MAX_VCNS).toBe(50);
  });
});
