// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ExpectedPowerChart.test.tsx — Phase 50 Plan 07 Task 2 (D-02).
 *
 * Mocks `useDemandEnvelope` directly so loading/error/empty/populated states
 * are deterministic (no waiting on the hook's real 200ms debounce), and mocks
 * recharts to capture the rendered Line/axis props without needing real SVG
 * layout in jsdom (same pattern as compare-overlay-chart.test.tsx).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

const capturedLines: Record<string, unknown>[] = [];

vi.mock("recharts", () => {
  const ReactLocal = require("react");
  return {
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) =>
      ReactLocal.createElement("div", { "data-testid": "responsive-container" }, children),
    LineChart: ({ children }: { children: React.ReactNode }) =>
      ReactLocal.createElement("div", { "data-testid": "line-chart" }, children),
    Line: (props: Record<string, unknown>) => {
      capturedLines.push(props);
      return ReactLocal.createElement("div", { "data-testid": `line-${props.dataKey}` });
    },
    XAxis: () => ReactLocal.createElement("div", { "data-testid": "xaxis" }),
    YAxis: () => ReactLocal.createElement("div", { "data-testid": "yaxis" }),
  };
});

const mockUseDemandEnvelope = vi.fn();
vi.mock("./preview/useDemandEnvelope", () => ({
  useDemandEnvelope: (...args: unknown[]) => mockUseDemandEnvelope(...args),
}));

import { ExpectedPowerChart } from "./ExpectedPowerChart";
import type { BuilderState } from "@/lib/scenarioBuilder";

const STATE = {} as BuilderState;

afterEach(() => {
  cleanup();
  capturedLines.length = 0;
  mockUseDemandEnvelope.mockReset();
});

describe("ExpectedPowerChart", () => {
  it("with buckets: renders the 'Uncurtailed demand' legend and exactly one Line", () => {
    mockUseDemandEnvelope.mockReturnValue({
      buckets: [
        { t: 0, kw: 0 },
        { t: 60_000, kw: 50 },
        { t: 120_000, kw: 100 },
      ],
      isLoading: false,
      error: null,
    });

    render(<ExpectedPowerChart state={STATE} evModelConfig={null} modelsMap={new Map()} />);

    expect(screen.getByText("Uncurtailed demand")).toBeInTheDocument();
    expect(capturedLines).toHaveLength(1);
    expect(capturedLines[0].dataKey).toBe("kw");
    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
  });

  it("with isLoading: renders the chart skeleton, no chart", () => {
    mockUseDemandEnvelope.mockReturnValue({ buckets: [], isLoading: true, error: null });

    render(<ExpectedPowerChart state={STATE} evModelConfig={null} modelsMap={new Map()} />);

    expect(screen.getByRole("status", { name: "Loading chart" })).toBeInTheDocument();
    expect(screen.queryByTestId("line-chart")).toBeNull();
  });

  it("with zero sessions (empty buckets): renders the no-sessions caption, no chart", () => {
    mockUseDemandEnvelope.mockReturnValue({ buckets: [], isLoading: false, error: null });

    render(<ExpectedPowerChart state={STATE} evModelConfig={null} modelsMap={new Map()} />);

    expect(
      screen.getByText("This scenario has no charging sessions to chart."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("line-chart")).toBeNull();
  });

  it("with an error from the hook: renders the no-sessions caption, no chart", () => {
    mockUseDemandEnvelope.mockReturnValue({ buckets: [], isLoading: false, error: "boom" });

    render(<ExpectedPowerChart state={STATE} evModelConfig={null} modelsMap={new Map()} />);

    expect(
      screen.getByText("This scenario has no charging sessions to chart."),
    ).toBeInTheDocument();
  });

  it("renders for a scenario whose runs query would return total 0 (D-02: no run data needed)", () => {
    // The chart takes no run-derived prop at all — buckets come solely from
    // the hook over (state, evModelConfig, modelsMap). Passing a state that
    // represents a never-run scenario still renders real data.
    mockUseDemandEnvelope.mockReturnValue({
      buckets: [
        { t: 0, kw: 10 },
        { t: 60_000, kw: 20 },
      ],
      isLoading: false,
      error: null,
    });

    render(<ExpectedPowerChart state={STATE} evModelConfig={null} modelsMap={new Map()} />);

    expect(screen.getByTestId("line-chart")).toBeInTheDocument();
    expect(mockUseDemandEnvelope).toHaveBeenCalledWith(STATE, null, expect.any(Map));
  });
});
