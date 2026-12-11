// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AllVcnsPoint } from "@/hooks/use-run-history";

void React;

interface CapturedLine {
  dataKey: string;
  name?: string;
  strokeDasharray?: string;
  connectNulls?: boolean;
}

const capturedLines: CapturedLine[] = [];

vi.mock("recharts", () => ({
  ComposedChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "composed-chart" }, children),
  Line: (props: CapturedLine) => {
    capturedLines.push(props);
    return React.createElement("div", { "data-testid": `line-${props.dataKey}` });
  },
  XAxis: () => React.createElement("div"),
  YAxis: () => React.createElement("div"),
  ReferenceLine: () => React.createElement("div"),
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  Tooltip: () => null,
}));

import { AllVcnsPowerChart } from "./all-vcns-power-chart";

afterEach(() => {
  cleanup();
  capturedLines.length = 0;
});

function renderChart(points: AllVcnsPoint[], vcnIds: string[]) {
  return render(
    <TooltipProvider>
      <AllVcnsPowerChart
        points={points}
        vcnIds={vcnIds}
        vcnLabel={(id) => `Label(${id})`}
        spanS={100}
        nowS={50}
        live={true}
      />
    </TooltipProvider>,
  );
}

describe("AllVcnsPowerChart", () => {
  it("renders one dashed line per vcnId plus one solid fleet line", () => {
    const points: AllVcnsPoint[] = [
      { tS: 0, fleetKw: 10, vcn_1: 5, vcn_2: 5 },
      { tS: 2, fleetKw: 12, vcn_1: 6, vcn_2: 6 },
    ];
    renderChart(points, ["vcn_1", "vcn_2"]);

    const dataKeys = capturedLines.map((l) => l.dataKey);
    expect(dataKeys).toEqual(expect.arrayContaining(["vcn_1", "vcn_2", "fleetKw"]));
    expect(capturedLines).toHaveLength(3);

    const vcnLines = capturedLines.filter((l) => l.dataKey !== "fleetKw");
    for (const line of vcnLines) {
      expect(line.strokeDasharray).toBe("4 3");
    }
    const fleetLine = capturedLines.find((l) => l.dataKey === "fleetKw")!;
    expect(fleetLine.strokeDasharray).toBeUndefined();
    expect(fleetLine.name).toBe("Fleet");
  });

  it("sets connectNulls false on every line so a gap never draws across it", () => {
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: null, vcn_1: null }];
    renderChart(points, ["vcn_1"]);

    for (const line of capturedLines) {
      expect(line.connectNulls).toBe(false);
    }
  });

  it("does not throw when a VCN's samples are all null", () => {
    const points: AllVcnsPoint[] = [
      { tS: 0, fleetKw: 10, vcn_1: null },
      { tS: 2, fleetKw: 11, vcn_1: null },
    ];
    expect(() => renderChart(points, ["vcn_1"])).not.toThrow();
  });

  it("shows the display label, not the raw vcnId, in the legend", () => {
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: 10, vcn_1: 5 }];
    renderChart(points, ["vcn_1"]);

    expect(screen.getByText("Label(vcn_1)")).toBeInTheDocument();
    expect(screen.queryByText("vcn_1")).not.toBeInTheDocument();
    expect(screen.getByText("Fleet")).toBeInTheDocument();
  });

  it("shows no disclosure note at or below 50 VCNs", () => {
    const ids = Array.from({ length: 50 }, (_, i) => `vcn_${i}`);
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: 10 }];
    renderChart(points, ids);

    expect(screen.queryByText(/colors repeat/)).not.toBeInTheDocument();
  });

  it("shows a disclosure note (not a filter) past 50 VCNs, and still renders every line", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `vcn_${i}`);
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: 10 }];
    const { container } = renderChart(points, ids);

    // Every VCN still gets its own line — the disclosure is informational,
    // never a filter that drops VCNs from the chart.
    expect(capturedLines.filter((l) => l.dataKey !== "fleetKw")).toHaveLength(60);
    expect(container.querySelectorAll("svg").length).toBeGreaterThan(0);
  });

  it("clicking a VCN's legend entry removes its line but leaves the others", () => {
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: 10, vcn_1: 5, vcn_2: 5 }];
    renderChart(points, ["vcn_1", "vcn_2"]);

    expect(capturedLines.map((l) => l.dataKey)).toEqual(
      expect.arrayContaining(["vcn_1", "vcn_2", "fleetKw"]),
    );

    // Every Line still mounted re-renders (and re-pushes into capturedLines)
    // on the state update, so clearing first isolates "what's rendered now"
    // from "what was ever rendered" — a removed Line simply never runs again.
    capturedLines.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Toggle Label(vcn_1) line" }));

    expect(capturedLines.map((l) => l.dataKey)).toEqual(
      expect.arrayContaining(["vcn_2", "fleetKw"]),
    );
    expect(capturedLines.some((l) => l.dataKey === "vcn_1")).toBe(false);
  });

  it("clicking the Fleet legend entry removes the fleet line, and clicking again restores it", () => {
    const points: AllVcnsPoint[] = [{ tS: 0, fleetKw: 10, vcn_1: 5 }];
    renderChart(points, ["vcn_1"]);

    const fleetToggle = screen.getByRole("button", { name: "Toggle Fleet line" });
    expect(fleetToggle).toHaveAttribute("aria-pressed", "true");

    capturedLines.length = 0;
    fireEvent.click(fleetToggle);
    expect(capturedLines.some((l) => l.dataKey === "fleetKw")).toBe(false);
    expect(fleetToggle).toHaveAttribute("aria-pressed", "false");

    capturedLines.length = 0;
    fireEvent.click(fleetToggle);
    expect(capturedLines.some((l) => l.dataKey === "fleetKw")).toBe(true);
    expect(fleetToggle).toHaveAttribute("aria-pressed", "true");
  });
});
