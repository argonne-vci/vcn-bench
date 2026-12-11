// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  disaggregate,
  computeFitQuality,
  parseTimestamp,
  disaggregationToBlocks,
} from "./disaggregate.js";

// ─── parseTimestamp ───────────────────────────────────────────────────────────

describe("parseTimestamp", () => {
  it("treats numeric < 1e9 as seconds offset → multiply by 1000", () => {
    expect(parseTimestamp(60)).toBe(60000);
    expect(parseTimestamp(0)).toBe(0);
    expect(parseTimestamp(3600)).toBe(3600000);
  });

  it("treats numeric >= 1e9 as epoch ms → returns as-is", () => {
    const epochMs = 1_700_000_000_000;
    expect(parseTimestamp(epochMs)).toBe(epochMs);
  });

  it("treats ISO string via new Date().getTime()", () => {
    const iso = "2024-01-01T00:00:00.000Z";
    expect(parseTimestamp(iso)).toBe(new Date(iso).getTime());
  });
});

// ─── disaggregate ─────────────────────────────────────────────────────────────

describe("disaggregate", () => {
  it("distributes flat 30kW equally among 3 VCNs → 10kW each", () => {
    const aggregate = [
      { t: 0, kw: 30 },
      { t: 60000, kw: 30 },
      { t: 120000, kw: 30 },
    ];
    const maxPower = [50, 50, 50];
    const result = disaggregate(aggregate, 3, maxPower);

    expect(result).toHaveLength(3);
    for (const vcn of result) {
      for (const sp of vcn.setpoints) {
        expect(sp.kw).toBeCloseTo(10, 3);
      }
    }
  });

  it("caps output at maxPowerKw and redistributes surplus", () => {
    // 3 VCNs, aggregate=30, maxPower=[8, 15, 15]
    // VCN 0 gets 8 (capped), remaining 22 split between VCN 1 and 2 → 11 each
    const aggregate = [{ t: 0, kw: 30 }];
    const maxPower = [8, 15, 15];
    const result = disaggregate(aggregate, 3, maxPower);

    expect(result[0].setpoints[0].kw).toBeCloseTo(8, 3);
    expect(result[1].setpoints[0].kw).toBeCloseTo(11, 3);
    expect(result[2].setpoints[0].kw).toBeCloseTo(11, 3);
  });

  it("output sums match original aggregate within 0.1 kW (no caps)", () => {
    const aggregate = [
      { t: 0, kw: 30 },
      { t: 60000, kw: 45 },
      { t: 120000, kw: 15 },
    ];
    const maxPower = [100, 100, 100];
    const result = disaggregate(aggregate, 3, maxPower);

    for (let i = 0; i < aggregate.length; i++) {
      const sum = result.reduce((acc, vcn) => acc + vcn.setpoints[i].kw, 0);
      expect(Math.abs(sum - aggregate[i].kw)).toBeLessThan(0.1);
    }
  });

  it("produces proportional per-VCN ramps for varying aggregate", () => {
    // Aggregate ramps from 30 → 60 → 90 with 3 VCNs and no caps
    const aggregate = [
      { t: 0, kw: 30 },
      { t: 60000, kw: 60 },
      { t: 120000, kw: 90 },
    ];
    const maxPower = [100, 100, 100];
    const result = disaggregate(aggregate, 3, maxPower);

    // Each VCN should get 10 → 20 → 30
    for (const vcn of result) {
      expect(vcn.setpoints[0].kw).toBeCloseTo(10, 3);
      expect(vcn.setpoints[1].kw).toBeCloseTo(20, 3);
      expect(vcn.setpoints[2].kw).toBeCloseTo(30, 3);
    }
  });

  it("handles aggregate with zero power gracefully", () => {
    const aggregate = [{ t: 0, kw: 0 }];
    const maxPower = [50, 50];
    const result = disaggregate(aggregate, 2, maxPower);
    for (const vcn of result) {
      expect(vcn.setpoints[0].kw).toBe(0);
    }
  });

  it("all VCNs capped: aggregate exceeds all caps, each VCN gets its cap", () => {
    // 3 VCNs, aggregate=90, maxPower=[20, 20, 20] → each gets 20, sum=60 not 90
    const aggregate = [{ t: 0, kw: 90 }];
    const maxPower = [20, 20, 20];
    const result = disaggregate(aggregate, 3, maxPower);
    for (const vcn of result) {
      expect(vcn.setpoints[0].kw).toBeCloseTo(20, 3);
    }
  });
});

// ─── computeFitQuality ────────────────────────────────────────────────────────

describe("computeFitQuality", () => {
  it("returns 100 for identical arrays", () => {
    expect(computeFitQuality([10, 20, 30], [10, 20, 30])).toBe(100);
  });

  it("returns 100 when both arrays are zero (no error, no mean)", () => {
    expect(computeFitQuality([0, 0, 0], [0, 0, 0])).toBe(100);
  });

  it("returns 0 for completely mismatched data (all zeros vs nonzero)", () => {
    const quality = computeFitQuality([10, 20, 30], [0, 0, 0]);
    expect(quality).toBe(0);
  });

  it("returns < 100 when cap causes shortfall", () => {
    // original: [30, 30, 30], generated (capped): [20, 20, 20]
    const quality = computeFitQuality([30, 30, 30], [20, 20, 20]);
    expect(quality).toBeLessThan(100);
    expect(quality).toBeGreaterThanOrEqual(0);
  });

  it("clamps result to [0, 100]", () => {
    // Wildly different data should not produce negative
    const quality = computeFitQuality([1, 2, 3], [100, 200, 300]);
    expect(quality).toBeGreaterThanOrEqual(0);
    expect(quality).toBeLessThanOrEqual(100);
  });
});

// ─── disaggregationToBlocks ───────────────────────────────────────────────────

describe("disaggregationToBlocks", () => {
  it("converts disaggregation output to ScenarioBlock array with session bookends", () => {
    const result = [
      {
        vcnId: 0,
        setpoints: [
          { offset_ms: 0, kw: 10 },
          { offset_ms: 60000, kw: 20 },
        ],
      },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    // 1 session.start + 2 setpoints + 1 session.stop
    expect(blocks).toHaveLength(4);
  });

  it("wraps each VCN's setpoints with control.session.start and control.session.stop", () => {
    const result = [
      { vcnId: 0, setpoints: [{ offset_ms: 0, kw: 10 }] },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    expect(blocks[0].action).toBe("control.session.start");
    expect(blocks[1].action).toBe("control.setpoint");
    expect(blocks[2].action).toBe("control.session.stop");
  });

  it("sets target and rowId to VCN id string for all emitted blocks", () => {
    const result = [
      { vcnId: 2, setpoints: [{ offset_ms: 0, kw: 15 }] },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    for (const b of blocks) {
      expect(b.target).toBe("vcn_2");
      expect(b.rowId).toBe("vcn_2");
    }
  });

  it("spans each setpoint from its offset to the next offset (or +5000 for last)", () => {
    const result = [
      {
        vcnId: 0,
        setpoints: [
          { offset_ms: 1000, kw: 10 },
          { offset_ms: 61000, kw: 20 },
        ],
      },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    const setpoints = blocks.filter((b) => b.action === "control.setpoint");
    expect(setpoints[0].span.start).toBe(1000);
    expect(setpoints[0].span.end).toBe(61000);
    expect(setpoints[1].span.start).toBe(61000);
    expect(setpoints[1].span.end).toBe(66000);
  });

  it("applies startOffsetMs to setpoint spans and session bookends", () => {
    const result = [
      { vcnId: 0, setpoints: [{ offset_ms: 0, kw: 10 }] },
    ];
    const blocks = disaggregationToBlocks(result, 10000);
    const sessionStart = blocks.find((b) => b.action === "control.session.start")!;
    const setpoint = blocks.find((b) => b.action === "control.setpoint")!;
    const sessionStop = blocks.find((b) => b.action === "control.session.stop")!;
    expect(sessionStart.span.start).toBe(10000);
    expect(setpoint.span.start).toBe(10000);
    expect(sessionStop.span.start).toBe(15000); // last setpoint + 5000 (+ startOffsetMs)
  });

  it("stores kw in setpoint block params", () => {
    const result = [
      { vcnId: 0, setpoints: [{ offset_ms: 0, kw: 42 }] },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    const setpoint = blocks.find((b) => b.action === "control.setpoint")!;
    expect(setpoint.params.kw).toBe(42);
  });

  it("skips VCNs with no setpoints", () => {
    const result = [
      { vcnId: 0, setpoints: [] },
      { vcnId: 1, setpoints: [{ offset_ms: 0, kw: 10 }] },
    ];
    const blocks = disaggregationToBlocks(result, 0);
    for (const b of blocks) expect(b.target).toBe("vcn_1");
  });
});
