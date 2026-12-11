// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for usePhysicsPreview — builder state → scenario conversion + debounce.
 * Covers: builderStateToScenario (pure), debounce timing, query enablement.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { builderStateToScenario, usePhysicsPreview } from "./usePhysicsPreview.js";
import type { BuilderState } from "../../../lib/scenarioBuilder.js";

// ─── builderStateToScenario (pure function) ──────────────────────────────────

describe("builderStateToScenario", () => {
  it("converts empty builder state", () => {
    const state: BuilderState = {
      name: "empty",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [],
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
    };
    const scenario = builderStateToScenario(state);
    expect(scenario.vcn_cohort.count).toBe(1);
    expect(scenario.timeline).toEqual([]);
  });

  it("converts blocks sorted by start time", () => {
    const state: BuilderState = {
      name: "test",
      description: "",
      vcnCount: 3,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "b2",
          action: "control.setpoint",
          target: "all",
          rowId: "all",
          span: { start: 10000, end: 15000 },
          params: { kw: 22 },
          label: "Setpoint",
        },
        {
          id: "b1",
          action: "control.session.start",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 5000 },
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
    };

    const scenario = builderStateToScenario(state);
    expect(scenario.vcn_cohort.count).toBe(3);
    expect(scenario.timeline).toHaveLength(2);
    // Should be sorted: session.start (0ms) before setpoint (10000ms)
    expect(scenario.timeline[0].action).toBe("control.session.start");
    expect(scenario.timeline[0].offset_ms).toBe(0);
    expect(scenario.timeline[1].action).toBe("control.setpoint");
    expect(scenario.timeline[1].offset_ms).toBe(10000);
    expect(scenario.timeline[1].params).toEqual({ kw: 22 });
  });

  it("omits params when block has no params", () => {
    const state: BuilderState = {
      name: "test",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "b1",
          action: "control.session.start",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 5000 },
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
    };

    const scenario = builderStateToScenario(state);
    expect(scenario.timeline[0].params).toBeUndefined();
  });
});

// ─── usePhysicsPreview hook ──────────────────────────────────────────────────

describe("usePhysicsPreview", () => {
  let qc: QueryClient;

  function wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  }

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
      },
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    qc.clear();
  });

  it("does not fire query when no blocks (timeline empty)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const emptyState: BuilderState = {
      name: "empty",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [],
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
    };

    renderHook(() => usePhysicsPreview(emptyState, null), { wrapper });

    // Advance past debounce
    await act(async () => {
      vi.advanceTimersByTime(600);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("fires query when blocks exist", async () => {
    vi.useRealTimers(); // React Query + debounce needs real timers

    const mockResponse = { points: [{ t: 0, kw: 10 }] };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const stateWithBlocks: BuilderState = {
      name: "test",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "b1",
          action: "control.session.start",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 5000 },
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
    };

    renderHook(
      () => usePhysicsPreview(stateWithBlocks, null),
      { wrapper }
    );

    // After debounce (500ms) + React Query, fetch should fire
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalled();
    }, { timeout: 2000 });

    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/preview");

    fetchSpy.mockRestore();
  });
});
