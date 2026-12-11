// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  mergeFleetSeries,
  overLimitKw,
  breachPeriods,
  trackingDeviation,
  type FleetSample,
} from "./power-analysis";

describe("overLimitKw", () => {
  it("is 0 when within the 1kW-floor/2%-fraction tolerance", () => {
    // max(1, 100*.02)=2; 101.9-100=1.9 <= 2
    expect(overLimitKw(101.9, 100)).toBe(0);
  });

  it("returns the full overage once past the 2% threshold", () => {
    // 102.5-100=2.5 > max(1,2)=2
    expect(overLimitKw(102.5, 100)).toBe(2.5);
  });

  it("is 0 when there is no limit in effect", () => {
    expect(overLimitKw(1.5, 0)).toBe(0);
  });

  it("the 1kW floor beats a smaller 2% fraction", () => {
    // max(1, 10*.02)=1; 11.2-10=1.2 > 1
    expect(overLimitKw(11.2, 10)).toBeCloseTo(1.2, 10);
  });
});

describe("mergeFleetSeries", () => {
  it("carries the latest meter sample forward onto the physics timeline", () => {
    const physics = [
      { t: 0, actual: 10, setpoint: 10 },
      { t: 1000, actual: 12, setpoint: 10 },
    ];
    const meter = [{ t: 500, actual: 9, setpoint: 10 }];

    const result = mergeFleetSeries(physics, meter);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ t: 0, limit: 10, metered: null, actual: 10 });
    expect(result[1]).toMatchObject({ t: 1000, limit: 10, metered: 9, actual: 12 });
  });

  it("falls back to the meter timeline with actual null when physics is empty", () => {
    const meter = [
      { t: 0, actual: 5, setpoint: 10 },
      { t: 1000, actual: 6, setpoint: 10 },
    ];

    const result = mergeFleetSeries([], meter);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ t: 0, limit: 10, metered: 5, actual: null, overKw: 0 });
    expect(result[1]).toMatchObject({ t: 1000, limit: 10, metered: 6, actual: null, overKw: 0 });
  });
});

describe("breachPeriods", () => {
  function sample(t: number, overKw: number): FleetSample {
    return { t, limit: 100, metered: null, actual: 100 + overKw, overKw };
  }

  it("merges over-limit samples within the merge gap into one period, drops short lone ones", () => {
    const samples: FleetSample[] = [];
    // Uniform 1s (1000ms) cadence across the whole series.
    for (let s = 0; s <= 45; s++) {
      const t = s * 1000;
      let overKw = 0;
      if (s >= 10 && s <= 14) overKw = 2 + (s - 10); // peak at s=14
      if (s >= 16 && s <= 18) overKw = 1.5;
      if (s === 40) overKw = 9; // lone sample, lasted 1s < 2s minimum
      samples.push(sample(t, overKw));
    }

    const periods = breachPeriods(samples);

    // The lone sample at t=40s never produces a kept period.
    expect(periods.some((p) => p.startT === 40_000)).toBe(false);

    // The two over-limit runs (10-14s, 16-18s) merge: gap is 16000-14000=2000ms <= 3000ms.
    expect(periods).toHaveLength(1);
    const [merged] = periods;
    expect(merged.startT).toBe(10_000);
    expect(merged.endT).toBe(18_000);
    expect(merged.peakT).toBe(14_000);
    expect(merged.peakOverKw).toBe(6); // 2 + (14-10) = 6
    expect(merged.lastedMs).toBeGreaterThanOrEqual(2000);
  });

  it("sorts periods by peakOverKw descending", () => {
    const samples: FleetSample[] = [];
    for (let s = 0; s <= 30; s++) {
      const t = s * 1000;
      let overKw = 0;
      if (s >= 0 && s <= 2) overKw = 3; // small period, peak 3
      if (s >= 10 && s <= 12) overKw = 8; // big period, peak 8
      samples.push(sample(t, overKw));
    }

    const periods = breachPeriods(samples);

    expect(periods).toHaveLength(2);
    expect(periods[0].peakOverKw).toBe(8);
    expect(periods[1].peakOverKw).toBe(3);
  });

  it("returns an empty array when there are no samples", () => {
    expect(breachPeriods([])).toEqual([]);
  });
});

describe("trackingDeviation", () => {
  function s(partial: Partial<FleetSample> & { t: number }): FleetSample {
    return { limit: 100, metered: null, actual: 100, overKw: 0, ...partial };
  }

  it("skips samples with no limit in effect or no physics reading", () => {
    const samples: FleetSample[] = [
      s({ t: 0, limit: 0, actual: 50 }),
      s({ t: 1000, limit: 100, actual: null }),
      s({ t: 2000, limit: 100, actual: 105 }),
    ];

    const result = trackingDeviation(samples);

    expect(result).toEqual([{ t: 2000, deviationKw: 5 }]);
  });

  it("reports actual - limit for the kept samples", () => {
    const samples: FleetSample[] = [
      s({ t: 0, limit: 100, actual: 95 }),
      s({ t: 1000, limit: 100, actual: 110 }),
    ];

    const result = trackingDeviation(samples);

    expect(result).toEqual([
      { t: 0, deviationKw: -5 },
      { t: 1000, deviationKw: 10 },
    ]);
  });

  it("zeroes out a deviation smaller than the 0.3kW noise floor", () => {
    const samples: FleetSample[] = [s({ t: 0, limit: 100, actual: 100.2 })];

    const result = trackingDeviation(samples);

    expect(result).toEqual([{ t: 0, deviationKw: 0 }]);
  });
});
