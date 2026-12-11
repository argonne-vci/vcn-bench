// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * compare-builders.test.ts — Plan 14-03
 *
 * Covers every behavior listed in VALIDATION.md for COMP-02 / COMP-03 / COMP-04 / COMP-05,
 * plus the threat-register mitigations:
 *   - T-14-05: normalizePowerSeries divides per-run, never with a shared denominator
 *   - T-14-06: detectScenarioMismatch returns false on the all-null legacy case (Pitfall #3)
 */

import { describe, it, expect } from "vitest";
import {
  buildRunSeries,
  unifyRunSeries,
  normalizePowerSeries,
  detectScenarioMismatch,
  normalizeMetric,
  computeDelta,
  METRIC_METADATA,
} from "./compare-builders.js";
import type { RunSeries } from "./compare-builders.js";
import type { TelemetryEvent } from "./chart-builders.js";

// ---------------------------------------------------------------------------
// Fixture helpers — mirror the shape used by chart-builders.test.ts so tests
// exercise the actual buildMeterChart code path rather than mocking it.
// ---------------------------------------------------------------------------

function envelopeEv(sec: number, vcnId: string, maxKw: number, minKw = 0): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "control.envelope_received",
    payload: { min_kw: minKw, max_kw: maxKw },
  };
}

function setpointEv(sec: number, vcnId: string, setpointKw: number): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "control.setpoint_received",
    payload: { setpoint_kw: setpointKw },
  };
}

function meterEv(sec: number, vcnId: string, powerKw: number): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "model.meter_sample",
    payload: { power_kw: powerKw },
  };
}

interface MinimalRun {
  id: string;
  scenarioId: string | null;
  scenarioName: string;
  vcnCount: number;
}

function run(over: Partial<MinimalRun> = {}): MinimalRun {
  return {
    id: over.id ?? "run-x",
    scenarioId: over.scenarioId ?? null,
    scenarioName: over.scenarioName ?? "Scenario X",
    vcnCount: over.vcnCount ?? 5,
  };
}

// ---------------------------------------------------------------------------
// buildRunSeries
// ---------------------------------------------------------------------------

describe("buildRunSeries", () => {
  it("returns null when events array is empty", () => {
    expect(buildRunSeries(run(), [])).toBeNull();
  });

  it("returns null when no chart-relevant events are present", () => {
    const events: TelemetryEvent[] = [
      // event_type that the meter chart does NOT consume
      {
        ts: { iso: new Date(1000).toISOString() },
        vcn_id: "v1",
        event_type: "adapter.sent",
        payload: {},
      },
    ];
    expect(buildRunSeries(run(), events)).toBeNull();
  });

  it("relativizes timestamps so points[0].t === 0", () => {
    // Run starts at absolute t=1000s
    const events: TelemetryEvent[] = [
      envelopeEv(1000, "v1", 50),
      setpointEv(1000, "v1", 25),
      meterEv(1000, "v1", 20),
      meterEv(1001, "v1", 22),
      meterEv(1002, "v1", 24),
    ];
    const series = buildRunSeries(run(), events);
    expect(series).not.toBeNull();
    expect(series!.points.length).toBeGreaterThan(0);
    expect(series!.points[0].t).toBe(0);
    // Last sample roughly 2s later
    const last = series!.points[series!.points.length - 1];
    expect(last.t).toBeCloseTo(2, 1);
  });

  it("preserves fractional seconds (Pitfall #7)", () => {
    // Samples 100ms apart land in distinct 100ms buckets → relativized to 0, 0.1, 0.2 …
    const events: TelemetryEvent[] = [
      envelopeEv(10, "v1", 50),
      meterEv(10.0, "v1", 10),
      meterEv(10.1, "v1", 11),
      meterEv(10.4, "v1", 12),
    ];
    const series = buildRunSeries(run(), events);
    expect(series).not.toBeNull();
    const ts = series!.points.map((p) => p.t);
    // Times must be fractional, not floor-rounded to integer seconds
    expect(ts[0]).toBe(0);
    expect(ts.some((t) => t > 0 && t < 1)).toBe(true);
  });

  it("carries run metadata onto the series envelope", () => {
    const r = run({
      id: "abc",
      scenarioId: "sc-uuid",
      scenarioName: "Heat Wave",
      vcnCount: 42,
    });
    const events: TelemetryEvent[] = [
      envelopeEv(0, "v1", 50),
      meterEv(0, "v1", 20),
      meterEv(1, "v1", 21),
    ];
    const series = buildRunSeries(r, events);
    expect(series).not.toBeNull();
    expect(series!.runId).toBe("abc");
    expect(series!.scenarioId).toBe("sc-uuid");
    expect(series!.scenarioName).toBe("Heat Wave");
    expect(series!.vcnCount).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// unifyRunSeries
// ---------------------------------------------------------------------------

function syntheticSeries(
  runId: string,
  samples: Array<{ t: number; actual: number; setpoint: number }>,
  meta: Partial<MinimalRun> = {},
): RunSeries {
  return {
    runId,
    scenarioId: meta.scenarioId ?? null,
    scenarioName: meta.scenarioName ?? "S",
    vcnCount: meta.vcnCount ?? 1,
    points: samples,
  };
}

describe("unifyRunSeries", () => {
  it("returns [] for empty input", () => {
    expect(unifyRunSeries([])).toEqual([]);
  });

  it("produces a grid spanning 0..max(endT) across runs", () => {
    const a = syntheticSeries("A", [
      { t: 0, actual: 10, setpoint: 12 },
      { t: 5, actual: 11, setpoint: 12 },
      { t: 10, actual: 12, setpoint: 12 },
    ]);
    const b = syntheticSeries("B", [
      { t: 0, actual: 20, setpoint: 25 },
      { t: 4, actual: 21, setpoint: 25 },
    ]);
    const grid = unifyRunSeries([a, b], 1);
    expect(grid[0].t).toBe(0);
    expect(grid[grid.length - 1].t).toBeCloseTo(10, 5);
  });

  it("breaks the line for shorter runs (key absent for t > run.endT)", () => {
    const a = syntheticSeries("A", [
      { t: 0, actual: 10, setpoint: 12 },
      { t: 10, actual: 11, setpoint: 12 },
    ]);
    const b = syntheticSeries("B", [
      { t: 0, actual: 20, setpoint: 25 },
      { t: 4, actual: 21, setpoint: 25 },
    ]);
    const grid = unifyRunSeries([a, b], 1);
    // Some row at t > 4 must have NO B__metered key (Recharts connectNulls=false break)
    const tail = grid.find((row) => row.t > 4 + 1e-9);
    expect(tail).toBeDefined();
    expect("B__metered" in tail!).toBe(false);
    expect("B__setpoint" in tail!).toBe(false);
    // …but A__metered must still be present
    expect("A__metered" in tail!).toBe(true);
  });

  it("carries-forward within a run (last-sample-at-or-before)", () => {
    // Samples at t=0,5,10. Grid step 1 → at t=3 the value at t=0 must be carried.
    const a = syntheticSeries("A", [
      { t: 0, actual: 7, setpoint: 9 },
      { t: 5, actual: 17, setpoint: 19 },
      { t: 10, actual: 27, setpoint: 29 },
    ]);
    const grid = unifyRunSeries([a], 1);
    const row3 = grid.find((row) => Math.abs(row.t - 3) < 1e-6);
    expect(row3).toBeDefined();
    expect(row3!["A__metered"]).toBe(7);
    expect(row3!["A__setpoint"]).toBe(9);
  });

  it("caps grid to 3600 points even when maxT is much larger than gridStep allows", () => {
    // 1-hour run sampled at endpoints only, gridStep=1s → would request 3600 steps
    // 2-hour run would request 7200 → must clamp to 3600
    const a = syntheticSeries("A", [
      { t: 0, actual: 10, setpoint: 12 },
      { t: 7200, actual: 11, setpoint: 12 },
    ]);
    const grid = unifyRunSeries([a], 1);
    expect(grid.length).toBeLessThanOrEqual(3601); // 3600 steps → 3601 boundary points
    // And first/last bracket the full range
    expect(grid[0].t).toBe(0);
    expect(grid[grid.length - 1].t).toBeCloseTo(7200, 5);
  });

  it("never adds keys for an empty-points run", () => {
    const empty = syntheticSeries("E", []);
    const a = syntheticSeries("A", [
      { t: 0, actual: 10, setpoint: 12 },
      { t: 3, actual: 11, setpoint: 12 },
    ]);
    const grid = unifyRunSeries([a, empty], 1);
    // No row should ever mention E__*
    for (const row of grid) {
      expect("E__metered" in row).toBe(false);
      expect("E__setpoint" in row).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// normalizePowerSeries
// ---------------------------------------------------------------------------

describe("normalizePowerSeries", () => {
  it("divides actual and setpoint by vcnCount", () => {
    const s = syntheticSeries("A", [
      { t: 0, actual: 100, setpoint: 50 },
      { t: 1, actual: 200, setpoint: 100 },
    ]);
    const out = normalizePowerSeries(s, 5);
    expect(out.points[0]).toEqual({ t: 0, actual: 20, setpoint: 10 });
    expect(out.points[1]).toEqual({ t: 1, actual: 40, setpoint: 20 });
  });

  it("returns series unchanged when vcnCount <= 0 (avoid NaN/Infinity)", () => {
    const s = syntheticSeries("A", [{ t: 0, actual: 100, setpoint: 50 }]);
    expect(normalizePowerSeries(s, 0)).toBe(s);
    expect(normalizePowerSeries(s, -1)).toBe(s);
  });

  it("does not mutate the input series (immutable transform)", () => {
    const s = syntheticSeries("A", [{ t: 0, actual: 100, setpoint: 50 }]);
    const before = JSON.stringify(s.points);
    normalizePowerSeries(s, 5);
    expect(JSON.stringify(s.points)).toBe(before);
  });

  it("uses each run's OWN vcnCount when called per-run (T-14-05)", () => {
    // Threat T-14-05: a single shared denominator would corrupt comparisons.
    // Caller pattern: normalize each run with its own vcnCount.
    const a = syntheticSeries("A", [{ t: 0, actual: 100, setpoint: 50 }], { vcnCount: 5 });
    const b = syntheticSeries("B", [{ t: 0, actual: 100, setpoint: 50 }], { vcnCount: 10 });

    const aN = normalizePowerSeries(a, a.vcnCount);
    const bN = normalizePowerSeries(b, b.vcnCount);

    expect(aN.points[0]).toEqual({ t: 0, actual: 20, setpoint: 10 });
    expect(bN.points[0]).toEqual({ t: 0, actual: 10, setpoint: 5 });
    // Cross-contamination check: A's result must not depend on B's count.
    const aAlone = normalizePowerSeries(a, 5);
    expect(aAlone.points).toEqual(aN.points);
  });
});

// ---------------------------------------------------------------------------
// normalizeMetric (re-export — sanity check on D-16 surface)
// ---------------------------------------------------------------------------

describe("normalizeMetric (re-exported)", () => {
  it("divides normalizable kWh by vcnCount", () => {
    const meta = METRIC_METADATA["session_energy_throughput_kwh"];
    expect(normalizeMetric(100, 5, meta)).toBe(20);
  });

  it("returns rates unchanged (normalizable=false)", () => {
    const meta = METRIC_METADATA["uptime_pct"];
    expect(normalizeMetric(95.5, 5, meta)).toBe(95.5);
  });

  it("returns latencies unchanged (normalizable=false)", () => {
    const meta = METRIC_METADATA["curtailment_response_time_p95_s"];
    expect(normalizeMetric(1.2, 10, meta)).toBe(1.2);
  });

  it("returns memory unchanged (normalizable=false)", () => {
    const meta = METRIC_METADATA["rss_peak_mb"];
    expect(normalizeMetric(512, 100, meta)).toBe(512);
  });
});

// ---------------------------------------------------------------------------
// detectScenarioMismatch — Pitfall #3 / D-18 / T-14-06
// ---------------------------------------------------------------------------

describe("detectScenarioMismatch", () => {
  it("returns false when all scenarioIds are null (legacy runs — T-14-06)", () => {
    expect(
      detectScenarioMismatch([{ scenarioId: null }, { scenarioId: null }]),
    ).toBe(false);
  });

  it("returns false when all runs share the same scenarioId", () => {
    expect(
      detectScenarioMismatch([
        { scenarioId: "uuid-A" },
        { scenarioId: "uuid-A" },
        { scenarioId: "uuid-A" },
      ]),
    ).toBe(false);
  });

  it("returns true when ≥2 non-null distinct scenarioIds are present", () => {
    expect(
      detectScenarioMismatch([{ scenarioId: "uuid-A" }, { scenarioId: "uuid-B" }]),
    ).toBe(true);
  });

  it("returns false when only one run has a non-null scenarioId (mixed null + single)", () => {
    // Only one non-null value cannot constitute a "mismatch" — there is nothing to mismatch against.
    expect(
      detectScenarioMismatch([{ scenarioId: null }, { scenarioId: "uuid-A" }]),
    ).toBe(false);
  });

  it("returns true with ≥2 non-null AND ≥2 distinct, even when nulls are mixed in", () => {
    expect(
      detectScenarioMismatch([
        { scenarioId: null },
        { scenarioId: "uuid-A" },
        { scenarioId: "uuid-B" },
      ]),
    ).toBe(true);
  });

  it("returns false on empty input", () => {
    expect(detectScenarioMismatch([])).toBe(false);
  });

  it("returns false on a single run (cannot mismatch alone)", () => {
    expect(detectScenarioMismatch([{ scenarioId: "uuid-A" }])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// computeDelta (re-export — single import-surface check)
// ---------------------------------------------------------------------------

describe("computeDelta (re-exported)", () => {
  it("reports improvement when direction_of_good='higher' and candidate > baseline", () => {
    const meta = METRIC_METADATA["uptime_pct"];
    const r = computeDelta(95.0, 99.5, meta);
    expect(r.verdict).toBe("improvement");
    expect(r.delta).toBeCloseTo(4.5, 5);
  });

  it("reports improvement when direction_of_good='lower' and candidate < baseline", () => {
    const meta = METRIC_METADATA["curtailment_response_time_p95_s"];
    const r = computeDelta(2.0, 1.5, meta);
    expect(r.verdict).toBe("improvement");
  });
});
