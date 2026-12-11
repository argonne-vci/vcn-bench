// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * power-section.test.tsx — Plan 49-03 Task 1.
 *
 * Covers: eager fetch on mount (and its absence for an active run), the tab
 * row rendering both labels, the fleet legend, and the F101 memoization
 * guarantee (an unrelated re-render must not recompute mergeFleetSeries).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";

void React;

vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "chart" }, children),
  ComposedChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  BarChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  AreaChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  Bar: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  Area: () => React.createElement("div"),
  Cell: () => React.createElement("div"),
  Line: () => React.createElement("div"),
  XAxis: () => React.createElement("div"),
  YAxis: () => React.createElement("div"),
  Tooltip: () => React.createElement("div"),
  ReferenceLine: () => React.createElement("div"),
}));

vi.mock("@/lib/power-analysis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/power-analysis")>();
  return { ...actual, mergeFleetSeries: vi.fn(actual.mergeFleetSeries) };
});

import { mergeFleetSeries } from "@/lib/power-analysis";
import { PowerSection } from "./power-section";

function wrap(node: React.ReactNode) {
  return <TooltipProvider>{node}</TooltipProvider>;
}

function stubFetch(body: unknown, ok = true) {
  const fetchMock = vi.fn(async (_url: string) => ({
    ok,
    statusText: ok ? "OK" : "Error",
    json: async () => body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const CHART_DATA = {
  physics: [
    { t: 0, actual: 5, setpoint: 10 },
    { t: 1000, actual: 6, setpoint: 10 },
  ],
  meter: [{ t: 0, actual: 4, setpoint: 10 }],
  physicsSampleCount: 2,
  meterSampleCount: 1,
  rawEventCount: 3,
  truncated: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const BASE_PROPS = {
  runId: "run-1",
  isActiveRun: false,
  peakPowerKw: 12.3,
  trackingErrorKw: 1.5,
  trackingLabel: "Avg" as const,
};

/** One-second-cadence physics series at a fixed limit, with configurable over-limit clusters. */
function buildPhysicsWithClusters(
  clusters: { startS: number; lengthS: number; overKw: number }[],
  totalSeconds: number,
  limit = 100,
) {
  const physics = [];
  for (let s = 0; s <= totalSeconds; s++) {
    const cluster = clusters.find((c) => s >= c.startS && s < c.startS + c.lengthS);
    const actual = cluster ? limit + cluster.overKw : limit;
    physics.push({ t: s * 1000, actual, setpoint: limit });
  }
  return physics;
}

function chartDataFor(physics: { t: number; actual: number; setpoint: number }[]) {
  return {
    physics,
    meter: [],
    physicsSampleCount: physics.length,
    meterSampleCount: 0,
    rawEventCount: physics.length,
    truncated: false,
  };
}

describe("PowerSection", () => {
  it("fetches chart-data exactly once and renders both tab labels plus the fleet legend", async () => {
    const fetchMock = stubFetch(CHART_DATA);

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => {
      const chartDataCalls = fetchMock.mock.calls.filter(
        ([url]) => url === "/api/runs/run-1/chart-data",
      );
      expect(chartDataCalls).toHaveLength(1);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run-1/chart-data", { credentials: "include" });

    expect(screen.getByText("Fleet power vs limit")).toBeTruthy();
    expect(screen.getByText("Tracking error")).toBeTruthy();

    await waitFor(() => expect(screen.getByText("Limit")).toBeTruthy());
    expect(screen.getByText("Metered (OCPP, what the CSMS saw)")).toBeTruthy();
    expect(screen.getByText("Actual (physics model, what vehicles drew)")).toBeTruthy();
    expect(screen.getByText("Over limit")).toBeTruthy();
  });

  it("renders the active-run message and makes no fetch when isActiveRun", () => {
    const fetchMock = stubFetch(CHART_DATA);

    render(wrap(<PowerSection {...BASE_PROPS} isActiveRun={true} peakPowerKw={null} trackingErrorKw={null} />));

    expect(screen.getByText("Available after the run completes.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not recompute mergeFleetSeries on an unrelated re-render (F101)", async () => {
    stubFetch(CHART_DATA);

    const { rerender } = render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("Limit")).toBeTruthy());
    const callsAfterLoad = vi.mocked(mergeFleetSeries).mock.calls.length;
    expect(callsAfterLoad).toBeGreaterThan(0);

    rerender(wrap(<PowerSection {...BASE_PROPS} />));

    expect(vi.mocked(mergeFleetSeries).mock.calls.length).toBe(callsAfterLoad);
  });

  it("shows the empty-samples message when the fetch resolves with no data", async () => {
    stubFetch({ ...CHART_DATA, physics: [], meter: [], truncated: false });

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() =>
      expect(screen.getByText("No power samples were recorded for this run.")).toBeTruthy(),
    );
  });

  it("surfaces the error envelope message on a failed fetch", async () => {
    stubFetch({ error: { code: "INTERNAL_ERROR", message: "boom" } }, false);

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("boom")).toBeTruthy());
  });

  it("renders two breach rows, largest first, when there are two over-limit periods", async () => {
    const physics = buildPhysicsWithClusters(
      [
        { startS: 5, lengthS: 3, overKw: 10 },
        { startS: 20, lengthS: 3, overKw: 30 },
      ],
      30,
    );
    stubFetch(chartDataFor(physics));

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("2 periods over the limit")).toBeTruthy());
    expect(screen.getByText("Largest first")).toBeTruthy();

    const rows = screen.getAllByRole("button", { name: /Over the limit by/ });
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("aria-label")).toMatch(/Over the limit by 30\.0 kW/);
    expect(rows[1].getAttribute("aria-label")).toMatch(/Over the limit by 10\.0 kW/);
  });

  it("still renders the breach header and column headers at zero periods, with no rows", async () => {
    const physics = buildPhysicsWithClusters([], 10);
    stubFetch(chartDataFor(physics));

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("0 periods over the limit")).toBeTruthy());
    expect(screen.getByText("Largest first")).toBeTruthy();
    expect(screen.getByText("Started")).toBeTruthy();
    expect(screen.getByText("Lasted")).toBeTruthy();
    expect(screen.getByText("Over the limit by")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /Over the limit by \d/ })).toHaveLength(0);
  });

  it("caps the breach table at 6 rows even with more periods", async () => {
    const clusters = Array.from({ length: 8 }, (_, i) => ({
      startS: 5 + i * 10,
      lengthS: 3,
      overKw: 5 + i * 5,
    }));
    const physics = buildPhysicsWithClusters(clusters, 90);
    stubFetch(chartDataFor(physics));

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("8 periods over the limit")).toBeTruthy());
    expect(screen.getAllByRole("button", { name: /Over the limit by/ })).toHaveLength(6);
  });

  it("pins the crosshair readout and marks the clicked row pressed", async () => {
    const physics = buildPhysicsWithClusters([{ startS: 5, lengthS: 3, overKw: 10 }], 20);
    stubFetch(chartDataFor(physics));

    render(wrap(<PowerSection {...BASE_PROPS} />));

    const row = await screen.findByRole("button", { name: /Over the limit by 10\.0 kW/ });
    expect(row.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(row);

    expect(row.getAttribute("aria-pressed")).toBe("true");
    const readout = screen.getByTestId("pinned-readout");
    expect(within(readout).getByText("+10.0 kW")).toBeTruthy();
  });

  it("pins the largest breach when pinRequest increments, even if the request was made before load", async () => {
    const physics = buildPhysicsWithClusters(
      [
        { startS: 5, lengthS: 3, overKw: 10 },
        { startS: 20, lengthS: 3, overKw: 30 },
      ],
      30,
    );
    stubFetch(chartDataFor(physics));

    const { rerender } = render(wrap(<PowerSection {...BASE_PROPS} pinRequest={0} />));

    // Bump pinRequest immediately — before the fetch above has resolved.
    rerender(wrap(<PowerSection {...BASE_PROPS} pinRequest={1} />));

    const row = await screen.findByRole("button", { name: /Over the limit by 30\.0 kW/ });
    expect(row.getAttribute("aria-pressed")).toBe("true");
  });

  it("switches the legend to Over/Under the limit on the Tracking error tab", async () => {
    stubFetch(chartDataFor(buildPhysicsWithClusters([], 10)));

    render(wrap(<PowerSection {...BASE_PROPS} />));

    await waitFor(() => expect(screen.getByText("Limit")).toBeTruthy());

    fireEvent.click(screen.getByText("Tracking error"));

    expect(screen.getByText("Over the limit")).toBeTruthy();
    expect(screen.getByText("Under the limit")).toBeTruthy();
    expect(screen.queryByText("Limit")).toBeNull();
    expect(screen.queryByText("Metered (OCPP, what the CSMS saw)")).toBeNull();
  });

  it('eagerly fetches chart-data/per-vcn with maxVcns=5 and shows "Top 5: 50%" on the toggle', async () => {
    const perVcnBody = {
      vcns: ["v1", "v2", "v3", "v4", "v5"],
      series: Object.fromEntries(
        ["v1", "v2", "v3", "v4", "v5"].map((id) => [
          id,
          [
            { t: 0, actual: 10, setpoint: 100 },
            { t: 1000, actual: 10, setpoint: 100 },
          ],
        ]),
      ),
      totalVcns: 10,
    };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/chart-data/per-vcn")) {
        return { ok: true, statusText: "OK", json: async () => perVcnBody };
      }
      return { ok: true, statusText: "OK", json: async () => chartDataFor(buildPhysicsWithClusters([], 1, 100)) };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(wrap(<PowerSection {...BASE_PROPS} runVcnCount={10} />));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("maxVcns=5")),
      ).toBe(true);
    });
    await waitFor(() => expect(screen.getByText("Top 5: 50%")).toBeTruthy());
  });
});
