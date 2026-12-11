// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * per-vcn-power-chart.test.tsx — Plan 49-07 Task 3 (PD-09), rewritten for the
 * RUNDET-01 follow-up (raised VCN cap, dropped "Other" bucket, click-to-toggle,
 * friendly names, kW/min axis formatting).
 *
 * Covers: `buildVcnStack`'s pure integration math (now un-capped, no "Other"
 * band), the per-VCN list (no "Other N VCNs" footer row), click-to-toggle
 * (row click hides the chart's Area + dims the row, independent of hover),
 * friendly-name fallback, and the F101 memoization guarantee (hover/toggle
 * must not rebuild the stack; new data must).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import type { PowerChartPoint } from "@/lib/chart-builders";
import type { FleetSample } from "@/lib/power-analysis";

void React;

// Capture what Recharts is handed so tests can assert on identity (F101),
// on which series are actually rendered (toggle-to-hide), and on fill color
// (hover-dim vs hide interaction).
const captured: { data: unknown[]; areaKeys: string[]; fills: Record<string, string> } = {
  data: [],
  areaKeys: [],
  fills: {},
};

vi.mock("recharts", () => ({
  AreaChart: ({ data, children }: { data: unknown[]; children?: React.ReactNode }) => {
    captured.data = data;
    return React.createElement("div", { "data-testid": "area-chart" }, children);
  },
  Area: ({ dataKey, fill }: { dataKey: string; fill: string }) => {
    captured.areaKeys.push(dataKey);
    captured.fills[dataKey] = fill;
    return React.createElement("div");
  },
  XAxis: () => React.createElement("div"),
  YAxis: () => React.createElement("div"),
  Tooltip: () => React.createElement("div"),
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
}));

import { PerVcnPowerChart, buildVcnStack, type PerVcnChartData } from "./per-vcn-power-chart";

afterEach(() => {
  cleanup();
  captured.data = [];
  captured.areaKeys = [];
  captured.fills = {};
});

function seriesAt(actualAtT0: number, actualAtT1: number): PowerChartPoint[] {
  return [
    { t: 0, actual: actualAtT0, setpoint: 50 },
    { t: 1000, actual: actualAtT1, setpoint: 50 },
  ];
}

function makeData(vcns: string[], perVcnActual: [number, number] = [2, 4]): PerVcnChartData {
  const series: Record<string, PowerChartPoint[]> = {};
  for (const id of vcns) series[id] = seriesAt(...perVcnActual);
  return { vcns, series, totalVcns: vcns.length };
}

function topSumAtT(data: PerVcnChartData, t: number): number {
  return data.vcns.reduce((sum, id) => sum + (data.series[id].find((p) => p.t === t)?.actual ?? 0), 0);
}

function fleetFor(data: PerVcnChartData): FleetSample[] {
  return [0, 1000].map((t) => ({ t, limit: 50, metered: null, actual: topSumAtT(data, t), overKw: 0 }));
}

describe("buildVcnStack", () => {
  const FIVE_VCNS = ["v1", "v2", "v3", "v4", "v5"];

  it("includes every VCN the API returned, not just the first 5 (cap raised)", () => {
    const tenVcns = Array.from({ length: 10 }, (_, i) => `v${i}`);
    const data = makeData(tenVcns);

    const result = buildVcnStack(data, fleetFor(data), 10);

    expect(result.top).toHaveLength(10);
    expect(result.top.map((e) => e.id)).toEqual(tenVcns);
    for (const p of result.points) {
      expect(p).not.toHaveProperty("other");
    }
  });

  it("topSharePct is 100 when the shown VCNs account for the whole fleet total", () => {
    const data = makeData(FIVE_VCNS, [2, 4]);
    const result = buildVcnStack(data, fleetFor(data), 5);

    expect(result.topSharePct).toBe(100);
  });

  it("topSharePct is below 100 when the fleet total exceeds the shown VCNs' own sum", () => {
    const data = makeData(FIVE_VCNS, [2, 4]);
    const fleet: FleetSample[] = [
      { t: 0, limit: 50, metered: null, actual: topSumAtT(data, 0) + 10, overKw: 0 },
      { t: 1000, limit: 50, metered: null, actual: topSumAtT(data, 1000) + 10, overKw: 0 },
    ];

    const result = buildVcnStack(data, fleet, 20);

    expect(result.topSharePct).toBeGreaterThan(0);
    expect(result.topSharePct).toBeLessThan(100);
  });

  it("topSharePct is clamped to 100 when the two independent integrations disagree past it", () => {
    const data = makeData(FIVE_VCNS, [2, 4]);
    const fleet: FleetSample[] = [
      { t: 0, limit: 50, metered: null, actual: topSumAtT(data, 0) - 1, overKw: 0 },
      { t: 1000, limit: 50, metered: null, actual: topSumAtT(data, 1000) - 1, overKw: 0 },
    ];

    const result = buildVcnStack(data, fleet, 5);

    expect(result.topSharePct).toBe(100);
  });

  it("integrates each VCN's energy over its own points (step-held kW x time)", () => {
    const oneVcn = ["v1"];
    const data: PerVcnChartData = {
      vcns: oneVcn,
      series: { v1: [{ t: 0, actual: 10, setpoint: 50 }, { t: 3_600_000, actual: 20, setpoint: 50 }] },
      totalVcns: 1,
    };
    const fleet: FleetSample[] = [
      { t: 0, limit: 50, metered: null, actual: 10, overKw: 0 },
      { t: 3_600_000, limit: 50, metered: null, actual: 20, overKw: 0 },
    ];

    const result = buildVcnStack(data, fleet, 1);

    // 10 kW held for one hour = 10 kWh — only the gap BEFORE the tail point
    // is integrated, never the tail value held past itself.
    expect(result.top[0].energyKwh).toBeCloseTo(10, 6);
    expect(result.topSharePct).toBe(100);
  });
});

describe("PerVcnPowerChart", () => {
  it("renders one list row per VCN (id, model or MissingValue, kWh) with no 'Other' footer row", () => {
    const vcns = ["v1", "v2", "v3", "v4", "v5"];
    const data = makeData(vcns);
    render(
      <PerVcnPowerChart
        data={data}
        loading={false}
        error={null}
        fleetSamples={fleetFor(data)}
        runVcnCount={20}
        vcnModelMap={{ v1: "tesla model 3" }}
      />,
    );

    expect(screen.getByText("v1")).toBeTruthy();
    expect(screen.getByText("tesla model 3")).toBeTruthy();
    // v2-v5 have no model entry — four MissingValue ("Not recorded") cells.
    expect(screen.getAllByLabelText("Not recorded")).toHaveLength(4);
    expect(screen.queryByText(/Other \d+ VCNs/)).toBeNull();
  });

  it("renders a row for every VCN beyond 5 — the hardcoded cap is gone", () => {
    const vcns = Array.from({ length: 12 }, (_, i) => `v${i}`);
    const data = makeData(vcns);
    render(
      <PerVcnPowerChart data={data} loading={false} error={null} fleetSamples={fleetFor(data)} runVcnCount={12} />,
    );

    for (const id of vcns) expect(screen.getByText(id)).toBeTruthy();
  });

  it("uses vcnLabel for the friendly display name, falling back to the raw id when absent", () => {
    const vcns = ["vcn_4a86e75e"];
    const data = makeData(vcns);
    const { rerender } = render(
      <PerVcnPowerChart data={data} loading={false} error={null} fleetSamples={fleetFor(data)} runVcnCount={1} />,
    );
    expect(screen.getByText("vcn_4a86e75e")).toBeTruthy();

    rerender(
      <PerVcnPowerChart
        data={data}
        loading={false}
        error={null}
        fleetSamples={fleetFor(data)}
        runVcnCount={1}
        vcnLabel={() => "vcn_0"}
      />,
    );
    expect(screen.getByText("vcn_0")).toBeTruthy();
    expect(screen.queryByText("vcn_4a86e75e")).toBeNull();
  });

  it("clicking a row calls onToggle, and a hidden id is dimmed and dropped from the rendered Areas", () => {
    const vcns = ["v1", "v2"];
    const data = makeData(vcns);
    const onToggle = vi.fn();
    const { rerender } = render(
      <PerVcnPowerChart
        data={data}
        loading={false}
        error={null}
        fleetSamples={fleetFor(data)}
        runVcnCount={2}
        onToggle={onToggle}
      />,
    );
    expect(captured.areaKeys).toEqual(["v1", "v2"]);

    fireEvent.click(screen.getByTestId("vcn-row-v1"));
    expect(onToggle).toHaveBeenCalledWith("v1");

    captured.areaKeys = [];
    rerender(
      <PerVcnPowerChart
        data={data}
        loading={false}
        error={null}
        fleetSamples={fleetFor(data)}
        runVcnCount={2}
        onToggle={onToggle}
        hiddenIds={new Set(["v1"])}
      />,
    );
    expect(captured.areaKeys).toEqual(["v2"]);
    expect(screen.getByTestId("vcn-row-v1").getAttribute("aria-pressed")).toBe("false");
  });

  it("hovering a row adds an un-stacked overlay Area for it, without reordering or dropping the backdrop stack", () => {
    // Regression: an earlier version dropped the hovered entry's stackId
    // in place, which re-sums the REMAINING stacked series without it —
    // every band above the hovered one visibly drops down by that VCN's own
    // height, reshaping the whole picture. The backdrop's own 3 Areas must
    // keep their original keys/order every time; the hover effect is an
    // ADDITIONAL 4th Area, not a mutation of the first 3.
    const vcns = ["v1", "v2", "v3"];
    const data = makeData(vcns);
    render(
      <PerVcnPowerChart data={data} loading={false} error={null} fleetSamples={fleetFor(data)} runVcnCount={3} />,
    );
    expect(captured.areaKeys).toEqual(["v1", "v2", "v3"]);

    captured.areaKeys = [];
    fireEvent.mouseEnter(screen.getByTestId("vcn-row-v1"));
    // Backdrop keeps its original 3 keys/order, plus one appended overlay
    // for v1 (drawn last so it paints on top).
    expect(captured.areaKeys).toEqual(["v1", "v2", "v3", "v1"]);
    expect(screen.getAllByText(/^v\d$/).map((el) => el.textContent)).toEqual(["v1", "v2", "v3"]);

    captured.areaKeys = [];
    fireEvent.mouseLeave(screen.getByTestId("vcn-row-v1"));
    expect(captured.areaKeys).toEqual(["v1", "v2", "v3"]);
  });

  it("does not grey out the remaining visible areas when the hovered row is also the one just hidden", () => {
    // Regression: clicking a row to hide it leaves the mouse sitting over
    // that (now-hidden) row, so `hoveredId` still points at it. The
    // hover-dim-others logic must not treat a hidden hoveredId as "something
    // is hovered" — otherwise every other still-visible area greys out too.
    const vcns = ["v1", "v2", "v3"];
    const data = makeData(vcns);
    render(
      <PerVcnPowerChart
        data={data}
        loading={false}
        error={null}
        fleetSamples={fleetFor(data)}
        runVcnCount={3}
        hiddenIds={new Set(["v1"])}
      />,
    );

    captured.areaKeys = [];
    fireEvent.mouseEnter(screen.getByTestId("vcn-row-v1"));

    expect(captured.areaKeys).toEqual(["v2", "v3"]);
    expect(captured.fills.v2).not.toBe("var(--line-2)");
    expect(captured.fills.v3).not.toBe("var(--line-2)");
  });

  it("does not rebuild the stack on an unrelated re-render (hover), but does rebuild on new data (F101)", () => {
    const vcns = ["v1", "v2"];
    const data = makeData(vcns);
    const { rerender } = render(
      <PerVcnPowerChart data={data} loading={false} error={null} fleetSamples={fleetFor(data)} runVcnCount={2} />,
    );
    const first = captured.data;
    expect(first.length).toBeGreaterThan(0);

    fireEvent.mouseEnter(screen.getByTestId("vcn-row-v1"));
    expect(captured.data).toBe(first);
    fireEvent.mouseLeave(screen.getByTestId("vcn-row-v1"));
    expect(captured.data).toBe(first);

    const newData = makeData(["v3"]);
    rerender(
      <PerVcnPowerChart
        data={newData}
        loading={false}
        error={null}
        fleetSamples={fleetFor(newData)}
        runVcnCount={1}
      />,
    );
    expect(captured.data).not.toBe(first);
  });

  it("shows a loading skeleton, an error message, and an empty message", () => {
    const { rerender } = render(
      <PerVcnPowerChart data={null} loading={true} error={null} fleetSamples={[]} runVcnCount={0} />,
    );
    expect(screen.getByRole("status", { name: "Loading chart" })).toBeTruthy();

    rerender(<PerVcnPowerChart data={null} loading={false} error="boom" fleetSamples={[]} runVcnCount={0} />);
    expect(screen.getByText("boom")).toBeTruthy();

    rerender(
      <PerVcnPowerChart
        data={{ vcns: [], series: {}, totalVcns: 0 }}
        loading={false}
        error={null}
        fleetSamples={[]}
        runVcnCount={0}
      />,
    );
    expect(screen.getByText("No per-VCN power data recorded.")).toBeTruthy();
  });
});
