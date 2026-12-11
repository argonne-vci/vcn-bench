// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * useDemandEnvelope — Plan 15-09 / ENV-02.
 *
 * Tests the debounced hook that derives FleetSession[] from BuilderState,
 * computes per-VCN max-kW, and produces the EnvelopeBucket[] payload that
 * DemandEnvelopeChart renders. Exercises:
 *   Test 1 — happy path: returns { buckets, isLoading, error } after debounce
 *   Test 2 — debounce: 5 rapid updates collapse to ONE compute call
 *   Test 3 — error path: computeDemandEnvelope throws → hook reports error
 *
 * Tests 4-5 live in DemandEnvelopeChart.test.tsx.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";
import { useDemandEnvelope, chooseBucketMs, computeEnvelopeForState } from "./useDemandEnvelope.js";
import * as demandEnvelopeModule from "@shared/demandEnvelope";
import { extractFleetSessionsFromBlocks, computeDemandEnvelope } from "@shared/demandEnvelope";
import { yamlToBuilderState } from "@/lib/scenarioBuilder";
import type { BuilderState } from "@/lib/scenarioBuilder";
import { makeDefaultEvModelConfig, type ModelEntry } from "@/lib/evModels";

void React;

function makeState(overrides: Partial<BuilderState> = {}): BuilderState {
  return {
    name: "Test",
    description: "",
    vcnCount: 2,
    startTime: 0,
    mode: "fleet",
    blocks: [
      {
        id: "a",
        action: "control.session.start",
        target: "vcn_0",
        rowId: "vcn_0",
        span: { start: 0, end: 60_000 },
        params: {},
        label: "Session Start",
      },
      {
        id: "b",
        action: "control.session.start",
        target: "vcn_1",
        rowId: "vcn_1",
        span: { start: 10_000, end: 40_000 },
        params: {},
        label: "Session Start",
      },
    ],
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: 240,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
    ...overrides,
  };
}

const modelsMap = new Map<string, ModelEntry>([
  [
    "Chevy_Bolt_2017",
    {
      name: "Chevy_Bolt_2017",
      displayName: "Chevy Bolt 2017",
      capacityKwh: 60,
      maxChargeA: 32,
      maxPowerKw: 7.7,
      rampRateUpAPerS: 5,
      rampRateDownAPerS: 5,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.5,
      latencyDownS: 0.5,
    },
  ],
]);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useDemandEnvelope", () => {
  it("Test 1: returns { buckets, isLoading, error } populated after debounce window", async () => {
    const cfg = makeDefaultEvModelConfig();
    const { result } = renderHook(() => useDemandEnvelope(makeState(), cfg, modelsMap));

    // First render: scheduled but not yet committed → isLoading
    expect(result.current.isLoading).toBe(true);
    expect(result.current.buckets).toEqual([]);
    expect(result.current.error).toBeNull();

    await waitFor(
      () => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.buckets.length).toBeGreaterThan(0);
      },
      { timeout: 1000 },
    );
    expect(result.current.error).toBeNull();
    // First bucket should be non-zero (vcn_0 is plugged from t=0)
    expect(result.current.buckets[0].kw).toBeGreaterThan(0);
  });

  it("Test 2: rapid successive state changes within debounce window collapse to ONE compute call", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(demandEnvelopeModule, "computeDemandEnvelope");
    const cfg = makeDefaultEvModelConfig();

    const { result, rerender } = renderHook(
      ({ state }: { state: BuilderState }) =>
        useDemandEnvelope(state, cfg, modelsMap),
      { initialProps: { state: makeState({ vcnCount: 2 }) } },
    );

    // Fire 5 sequential state updates within the debounce window
    for (let i = 0; i < 5; i++) {
      rerender({ state: makeState({ vcnCount: 2 + i }) });
      act(() => {
        vi.advanceTimersByTime(20); // < 200 ms debounce
      });
    }

    // Before the debounce closes, NO compute call should have landed
    expect(spy).not.toHaveBeenCalled();

    // Now let the debounce fire
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Exactly one compute call after debounce settles
    expect(spy).toHaveBeenCalledTimes(1);
    void result; // keep ref alive
  });

  it("Test 3: when computeDemandEnvelope throws, the hook reports error and does not crash", async () => {
    vi.spyOn(demandEnvelopeModule, "computeDemandEnvelope").mockImplementationOnce(
      () => {
        throw new Error("simulated envelope failure");
      },
    );
    const cfg = makeDefaultEvModelConfig();
    const { result } = renderHook(() =>
      useDemandEnvelope(makeState(), cfg, modelsMap),
    );

    await waitFor(
      () => {
        expect(result.current.error).not.toBeNull();
      },
      { timeout: 1000 },
    );
    expect(result.current.error).toMatch(/simulated envelope failure/);
    expect(result.current.buckets).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });
});

// ─── computeEnvelopeForState export (Phase 50 Plan 02 Task 1 — D-02) ─────────
//
// Guards that the extracted pure function produces the exact same buckets the
// hook itself produces for the same inputs — the single-envelope-path
// invariant every later Scenarios-family screen (summarizeScenario,
// ScenarioCard's peak, Scenario Detail's "Expected power" chart) depends on.

describe("computeEnvelopeForState (Phase 50 Plan 02 Task 1)", () => {
  it("Test 1: is importable as a named export and returns a non-empty array for a populated state", () => {
    expect(typeof computeEnvelopeForState).toBe("function");
    const cfg = makeDefaultEvModelConfig();
    const buckets = computeEnvelopeForState(makeState(), cfg, modelsMap);
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets[0].kw).toBeGreaterThan(0);
  });

  it("Test 2: matches the hook's own output for identical inputs (no second computation path)", async () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState();
    const direct = computeEnvelopeForState(state, cfg, modelsMap);

    const { result } = renderHook(() => useDemandEnvelope(state, cfg, modelsMap));
    await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 1000 });

    expect(result.current.buckets).toEqual(direct);
  });
});

// ─── chooseBucketMs export (Pitfall 3) ───────────────────────────────────────

describe("chooseBucketMs export (Pitfall 3)", () => {
  it("Test 1: chooseBucketMs is importable as a named export", () => {
    expect(typeof chooseBucketMs).toBe("function");
  });

  it("Test 2: chooseBucketMs(60_000) returns a number in [100, 60000]", () => {
    const result = chooseBucketMs(60_000);
    expect(result).toBeGreaterThanOrEqual(100);
    expect(result).toBeLessThanOrEqual(60_000);
  });

  it("Test 3: chooseBucketMs(500_000_000) returns MAX_BUCKET_MS (60000) — upper clamp", () => {
    expect(chooseBucketMs(500_000_000)).toBe(60_000);
  });

  it("Test 4: chooseBucketMs(1000) returns MIN_BUCKET_MS (100) — lower clamp", () => {
    expect(chooseBucketMs(1000)).toBe(100);
  });
});

// ─── enabled flag (Plan 51-01 / PD-51-03 refinement, review finding 51-01 MEDIUM) ──
//
// Guards that the lifted Fleet-mode envelope computes only while `enabled`
// is true, and that disabling it never surfaces a stale committed result
// from a prior Fleet-mode session (so CSMS Injection mode renders an em
// dash / no polyline instead of leftover Fleet data).

describe("useDemandEnvelope enabled flag (Plan 51-01)", () => {
  it("enabled=false: computeDemandEnvelope is never called and the result is the disabled constant", () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(demandEnvelopeModule, "computeDemandEnvelope");
    const cfg = makeDefaultEvModelConfig();

    const { result } = renderHook(() =>
      useDemandEnvelope(makeState(), cfg, modelsMap, false),
    );

    act(() => {
      vi.advanceTimersByTime(300); // past the 200 ms debounce
    });

    expect(spy).not.toHaveBeenCalled();
    expect(result.current).toEqual({ buckets: [], isLoading: false, error: null });
  });

  it("disabling after an enabled Fleet compute drops the earlier result immediately; re-enabling recomputes", async () => {
    const cfg = makeDefaultEvModelConfig();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useDemandEnvelope(makeState(), cfg, modelsMap, enabled),
      { initialProps: { enabled: true } },
    );

    await waitFor(
      () => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.buckets.length).toBeGreaterThan(0);
      },
      { timeout: 1000 },
    );

    rerender({ enabled: false });
    // The earlier Fleet-mode result is not surfaced once disabled.
    expect(result.current).toEqual({ buckets: [], isLoading: false, error: null });

    rerender({ enabled: true });
    await waitFor(
      () => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.buckets.length).toBeGreaterThan(0);
      },
      { timeout: 1000 },
    );
  });

  it("useDemandEnvelope called with three arguments behaves exactly as today (enabled defaults to true)", async () => {
    const cfg = makeDefaultEvModelConfig();
    const { result } = renderHook(() => useDemandEnvelope(makeState(), cfg, modelsMap));

    expect(result.current.isLoading).toBe(true);
    await waitFor(
      () => {
        expect(result.current.isLoading).toBe(false);
        expect(result.current.buckets.length).toBeGreaterThan(0);
      },
      { timeout: 1000 },
    );
    expect(result.current.error).toBeNull();
  });
});

// ─── FLEET-09 fleet round-trip → chart populates (Phase 26) ──────────────────
//
// Guards that a fleet YAML with block_kind: duration round-trips through
// yamlToBuilderState → extractFleetSessionsFromBlocks → computeDemandEnvelope
// and produces non-empty, non-zero chart data (i.e., the demand envelope
// chart does NOT go blank after a YAML save/reload).

describe("FLEET-09 fleet round-trip -> chart populates", () => {
  const fleetYaml = `
name: Fleet Round-trip Test
version: "1.0"
builder_mode: fleet
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    duration_ms: 3600000
    action: control.session.start
    target: vcn_0
    block_kind: duration
`;

  it("Test 1: extractFleetSessionsFromBlocks returns non-empty sessions after YAML round-trip", () => {
    const state = yamlToBuilderState(fleetYaml);
    const sessions = extractFleetSessionsFromBlocks(state.blocks);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(sessions[0].vcnIndex).toBe(0);
    expect(sessions[0].arrival_ms).toBe(0);
    expect(sessions[0].departure_ms).toBe(3_600_000);
  });

  it("Test 2: computeDemandEnvelope produces at least one bucket with totalKw > 0 inside the session window", () => {
    const state = yamlToBuilderState(fleetYaml);
    const sessions = extractFleetSessionsFromBlocks(state.blocks);
    // vcn_0 → index 0 → 7.7 kW max (Chevy Bolt level-2 rate)
    const maxPowerKwByVcn = [7.7];
    const bucketMs = 60_000; // 1-minute buckets
    const buckets = computeDemandEnvelope(sessions, maxPowerKwByVcn, bucketMs);
    expect(buckets.length).toBeGreaterThan(0);
    const positive = buckets.filter((b) => b.kw > 0);
    expect(positive.length).toBeGreaterThan(0);
  });
});

