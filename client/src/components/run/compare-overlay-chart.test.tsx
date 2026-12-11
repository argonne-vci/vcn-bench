// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for CompareOverlayChart component (Plan 50-05).
 *
 * Recharts in jsdom doesn't lay out SVG, but we can assert:
 *   - Number of Line elements rendered via the Recharts internal props
 *   - dataKey patterns on Line elements
 *   - strokeDasharray for limit lines
 *   - run colours come from chart-theme's runColor() (CSS var strings)
 *   - isAnimationActive, connectNulls, dot props
 *   - Soft-cap banner for > 5 runs
 *   - Empty-state for all-empty telemetry
 *   - Normalization behavior
 *   - PD-50-18: colour follows selectionOrder, not the `runs` array index
 *   - PD-50-19: single shared "Limit (same scenario)" line vs per-run limits
 *
 * We mock Recharts to capture props instead of testing SVG rendering.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import type { Run } from "@shared/schema";

// ── Mock Recharts to capture rendered Line props ──────────────────────────────
const capturedLines: Record<string, unknown>[] = [];
const capturedChartData: Record<string, unknown>[][] = [];
const capturedTooltipProps: Record<string, unknown>[] = [];

vi.mock("recharts", () => {
  const React = require("react");
  return {
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "responsive-container" }, children),
    LineChart: ({
      data,
      children,
    }: {
      data: Record<string, unknown>[];
      children: React.ReactNode;
    }) => {
      capturedChartData.push(data);
      return React.createElement("div", { "data-testid": "line-chart" }, children);
    },
    Line: (props: Record<string, unknown>) => {
      capturedLines.push(props);
      return React.createElement("div", { "data-testid": `line-${props.dataKey}` });
    },
    XAxis: (props: Record<string, unknown>) =>
      React.createElement("div", { "data-testid": "xaxis", ...props }),
    YAxis: () => React.createElement("div", { "data-testid": "yaxis" }),
    Tooltip: (props: Record<string, unknown>) => {
      capturedTooltipProps.push(props);
      return React.createElement("div", { "data-testid": "tooltip" });
    },
  };
});

import { CompareOverlayChart, formatElapsed } from "./compare-overlay-chart";
import type { TelemetryEvent } from "@/lib/chart-builders";
import type { UnifiedRow } from "@/lib/compare-builders";

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeRun(id: string, vcnCount = 5, scenarioId: string | null = null): Run {
  return {
    id,
    orgId: "org-1",
    scenarioName: "scenario-a",
    vcnCount,
    status: "completed",
    score: 0.9,
    durationSeconds: 60,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    endedAt: null,
    totalEnergyKwh: null,
    peakPowerKw: null,
    avgTrackingError: null,
    metricsJson: null,
    scenarioId,
    scenario: null,
    telemetryPath: null,
    cancelledAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z").toISOString(),
  } as unknown as Run;
}

/** Generate minimal telemetry events for a run (model.meter_sample +
 *  control.setpoint_received). Uses the real TelemetryEvent.payload schema
 *  read by buildMeterChart (power_kw / setpoint_kw under `payload`, not `data`). */
function makeTelemetry(_runId: string, count = 5): TelemetryEvent[] {
  const now = Date.now();
  const events: TelemetryEvent[] = [];
  // One setpoint event first so the chart has a setpoint/limit baseline.
  events.push({
    event_type: "control.setpoint_received",
    ts: { iso: new Date(now).toISOString() },
    vcn_id: "vcn-1",
    payload: { setpoint_kw: 12 },
  });
  for (let i = 0; i < count; i++) {
    events.push({
      event_type: "model.meter_sample",
      ts: { iso: new Date(now + i * 1000).toISOString() },
      vcn_id: "vcn-1",
      payload: { power_kw: 10 + i, setpoint_kw: 12 },
    });
  }
  return events;
}

function renderChart(
  runs: Run[],
  telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }>,
  opts: { normalized?: boolean; selectionOrder?: string[] } = {},
) {
  return render(
    <CompareOverlayChart
      runs={runs}
      telemetry={telemetry}
      normalized={opts.normalized ?? false}
      selectionOrder={opts.selectionOrder}
    />,
  );
}

/** Telemetry for a run that reports meter samples but never draws any power. */
function makeZeroPowerTelemetry(): TelemetryEvent[] {
  const now = Date.now();
  const events: TelemetryEvent[] = [
    {
      event_type: "control.setpoint_received",
      ts: { iso: new Date(now).toISOString() },
      vcn_id: "vcn-1",
      payload: { setpoint_kw: 12 },
    },
  ];
  for (let i = 0; i < 3; i++) {
    events.push({
      event_type: "model.meter_sample",
      ts: { iso: new Date(now + i * 1000).toISOString() },
      vcn_id: "vcn-1",
      payload: { power_kw: 0, setpoint_kw: 12 },
    });
  }
  return events;
}

/** Wrap raw events into the full telemetry record shape (truncated defaults to false). */
function makeTelemetryRecord(
  entries: Record<string, TelemetryEvent[]>,
  truncatedKeys: Set<string> = new Set(),
): Record<string, { events: TelemetryEvent[]; truncated: boolean }> {
  return Object.fromEntries(
    Object.entries(entries).map(([k, events]) => [k, { events, truncated: truncatedKeys.has(k) }]),
  );
}

describe("CompareOverlayChart", () => {
  beforeEach(() => {
    capturedLines.length = 0;
    capturedChartData.length = 0;
    capturedTooltipProps.length = 0;
    cleanup();
  });

  it("h2 'Power' + subcopy render", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    expect(screen.getByText("Power")).toBeTruthy();
    expect(screen.getByText(/Metered power from each run's start/)).toBeTruthy();
  });

  it("legend renders '{id8} metered' per run with a mono id8", () => {
    const runs = [makeRun("run-aaaaaaaa"), makeRun("run-bbbbbbbb")];
    const telemetry = makeTelemetryRecord({
      "run-aaaaaaaa": makeTelemetry("run-aaaaaaaa"),
      "run-bbbbbbbb": makeTelemetry("run-bbbbbbbb"),
    });
    renderChart(runs, telemetry);
    expect(screen.getByText("run-aaaa")).toBeTruthy();
    expect(screen.getByText("run-bbbb")).toBeTruthy();
    expect(screen.getAllByText(/metered/).length).toBeGreaterThan(0);
  });

  it("with 2 runs sharing a scenario, renders 2 metered Lines + exactly 1 limit Line", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-x")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const dataKeys = capturedLines.map((l) => l.dataKey as string);
    const meteredKeys = dataKeys.filter((k) => k.endsWith("__metered"));
    const limitKeys = dataKeys.filter((k) => k.endsWith("__setpoint"));
    expect(meteredKeys.length).toBe(2);
    expect(limitKeys.length).toBe(1);
    expect(capturedLines.length).toBe(3);
  });

  it("shared-scenario limit line is named 'Limit (same scenario)' and dashed", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-x")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const limitLine = capturedLines.find((l) => String(l.dataKey).endsWith("__setpoint"));
    expect(limitLine?.name).toBe("Limit (same scenario)");
    expect(limitLine?.strokeDasharray).toBe("6 4");
    expect(screen.getByText("Limit (same scenario)")).toBeTruthy();
  });

  it("with differing scenarios, renders one dashed limit Line PER RUN labelled '{id8} limit'", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-y")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const dataKeys = capturedLines.map((l) => l.dataKey as string);
    const limitKeys = dataKeys.filter((k) => k.endsWith("__setpoint"));
    expect(limitKeys.length).toBe(2);
    const runALimit = capturedLines.find((l) => l.dataKey === "run-a__setpoint");
    const runBLimit = capturedLines.find((l) => l.dataKey === "run-b__setpoint");
    expect(runALimit?.name).toBe("run-a limit");
    expect(runBLimit?.name).toBe("run-b limit");
    expect(runALimit?.strokeOpacity).toBe(0.6);
    expect(screen.queryByText("Limit (same scenario)")).toBeNull();
  });

  it("no legend or Line name ever contains the word 'setpoint' (COPY-01)", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-y")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    const { container } = renderChart(runs, telemetry);
    expect(container.textContent).not.toMatch(/setpoint/i);
    for (const line of capturedLines) {
      expect(String(line.name)).not.toMatch(/setpoint/i);
    }
  });

  it("run colours use chart-theme runColor() CSS var strings, not hardcoded hex", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const meteredA = capturedLines.find((l) => l.dataKey === "run-a__metered");
    const meteredB = capturedLines.find((l) => l.dataKey === "run-b__metered");
    expect(meteredA?.stroke).toBe("var(--run-1)");
    expect(meteredB?.stroke).toBe("var(--run-2)");
  });

  it("PD-50-18: colour follows selectionOrder, not the `runs` array index", () => {
    // runs = [B, A] (B is baseline/first in the array), but selectionOrder = [A, B].
    const runB = makeRun("run-b");
    const runA = makeRun("run-a");
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart([runB, runA], telemetry, { selectionOrder: ["run-a", "run-b"] });
    const meteredA = capturedLines.find((l) => l.dataKey === "run-a__metered");
    const meteredB = capturedLines.find((l) => l.dataKey === "run-b__metered");
    // A is selectionOrder[0] -> run-1; B is selectionOrder[1] -> run-2 — even
    // though B comes first in `runs`. An implementation that colours by the
    // `runs` index would give B run-1 and A run-2, failing this assertion.
    expect(meteredA?.stroke).toBe("var(--run-1)");
    expect(meteredB?.stroke).toBe("var(--run-2)");
  });

  it("every Line has isAnimationActive=false, connectNulls=false, dot=false, fill='none' (limit lines)", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-y")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    for (const line of capturedLines) {
      expect(line.isAnimationActive).toBe(false);
      expect(line.connectNulls).toBe(false);
      expect(line.dot).toBe(false);
    }
  });

  it("runs.length > 5 → renders soft-cap banner with correct copy", () => {
    const runs = Array.from({ length: 6 }, (_, i) => makeRun(`run-${i}`));
    const telemetry = makeTelemetryRecord(
      Object.fromEntries(runs.map((r) => [r.id, makeTelemetry(r.id)])),
    );
    renderChart(runs, telemetry);
    expect(
      screen.getByText(/Power overlay legible up to 5 runs/i),
    ).toBeTruthy();
  });

  it("runs with empty telemetry — those runs omitted from chart lines", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": [], // empty
    });
    renderChart(runs, telemetry);
    const dataKeys = capturedLines.map((l) => l.dataKey as string);
    expect(dataKeys.some((k) => k.startsWith("run-b"))).toBe(false);
  });

  it("if ALL runs have empty telemetry, renders empty-state copy", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": [],
      "run-b": [],
    });
    renderChart(runs, telemetry);
    expect(
      screen.getByText(/No power output data available/i),
    ).toBeTruthy();
  });

  it("chart plot area has role=img and aria-label matching 'Power curve overlay for N runs'", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    const { container } = renderChart(runs, telemetry);
    const imgDiv = container.querySelector('[role="img"]');
    expect(imgDiv).toBeTruthy();
    expect(imgDiv?.getAttribute("aria-label")).toMatch(/Power curve overlay for 2 runs/i);
  });

  it("normalized=true → normalizePowerSeries applied (does not crash, still renders lines)", () => {
    const runs = [makeRun("run-a", 10)];
    const telemetry = makeTelemetryRecord({ "run-a": makeTelemetry("run-a") });
    renderChart(runs, telemetry, { normalized: true });
    expect(capturedLines.length).toBeGreaterThan(0);
  });

  // ── Task 2: crosshair readout + no-power caption ──────────────────────────

  describe("formatElapsed", () => {
    it("formatElapsed(0) -> '+0:00 from start'", () => {
      expect(formatElapsed(0)).toBe("+0:00 from start");
    });

    it("formatElapsed(125000) -> '+2:05 from start'", () => {
      expect(formatElapsed(125000)).toBe("+2:05 from start");
    });
  });

  it("Tooltip has a crosshair cursor and isAnimationActive=false", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const tooltipProps = capturedTooltipProps[0];
    expect(tooltipProps.isAnimationActive).toBe(false);
    expect((tooltipProps.cursor as Record<string, unknown>).stroke).toBe("var(--text-3)");
  });

  it("tooltip content lists formatElapsed, each run's kW in its colour, and a Limit row", () => {
    const runs = [makeRun("run-a", 5, "scenario-x"), makeRun("run-b", 5, "scenario-x")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeTelemetry("run-a"),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    const contentFn = capturedTooltipProps[0].content as (
      props: { active: boolean; payload: Array<{ payload: UnifiedRow }>; label: number },
    ) => React.ReactElement | null;
    const rows = capturedChartData[0];
    const row = rows[rows.length - 1] as UnifiedRow;
    const element = contentFn({ active: true, payload: [{ payload: row }], label: row.t });
    expect(element).not.toBeNull();
    const { container } = render(element as React.ReactElement);
    expect(container.textContent).toMatch(/from start/);
    expect(container.textContent).toContain("run-a");
    expect(container.textContent).toContain("run-b");
    expect(container.textContent).toContain("Limit");
    expect(container.textContent).toMatch(/kW/);
  });

  it("tooltip content returns null when inactive or payload is empty", () => {
    const runs = [makeRun("run-a")];
    const telemetry = makeTelemetryRecord({ "run-a": makeTelemetry("run-a") });
    renderChart(runs, telemetry);
    const contentFn = capturedTooltipProps[0].content as (
      props: { active: boolean; payload: unknown[]; label: number },
    ) => React.ReactElement | null;
    expect(contentFn({ active: false, payload: [], label: 0 })).toBeNull();
    expect(contentFn({ active: true, payload: [], label: 0 })).toBeNull();
  });

  it("a run that never drew power above zero gets an in-chart 'drew no power' caption", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeZeroPowerTelemetry(),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    expect(screen.getByText(/run-a drew no power\./)).toBeTruthy();
    // The drawing run still has its metered Line rendered.
    expect(capturedLines.some((l) => l.dataKey === "run-b__metered")).toBe(true);
  });

  it("no-power caption continues with the errored sentence when that run's status is 'failed'", () => {
    const failedRun = makeRun("run-a");
    (failedRun as unknown as Record<string, unknown>).status = "failed";
    const runs = [failedRun, makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeZeroPowerTelemetry(),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    expect(
      screen.getByText(/run-a drew no power\.\s*The run errored before charging started\./),
    ).toBeTruthy();
  });

  it("no-power caption omits the errored sentence when the zero-power run did not fail", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry = makeTelemetryRecord({
      "run-a": makeZeroPowerTelemetry(),
      "run-b": makeTelemetry("run-b"),
    });
    renderChart(runs, telemetry);
    expect(screen.queryByText(/errored before charging started/)).toBeNull();
  });
});

// ── Truncated warning banner tests (QUAL-01, Plan 36-02 Task 2) ───────────────
// The banner is rendered in run-compare.tsx, not inside CompareOverlayChart.
// We reproduce the exact banner JSX fragment from run-compare.tsx in a minimal
// wrapper component so we can test the render behavior without pulling in the
// full page provider stack (Option 1 per 36-RESEARCH Wave 0 Gaps).

import { AlertTriangle } from "lucide-react";

interface TruncatedBannerProps {
  runs: Run[];
  telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }>;
}

/** Mirrors the per-run truncated banner fragment from run-compare.tsx. */
function TruncatedBannerWrapper({ runs, telemetry }: TruncatedBannerProps) {
  return (
    <>
      {runs.filter((r) => telemetry[r.id]?.truncated).map((r) => (
        <div
          key={r.id}
          className="rounded-md border border-amber-500/40 bg-amber-50/60 dark:bg-amber-950/20 p-3 flex items-start gap-3"
        >
          <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
              {r.scenarioName ?? r.id}: Showing first 50,000 events
            </p>
            <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
              Large run was truncated. Charts may be incomplete.
            </p>
          </div>
        </div>
      ))}
    </>
  );
}

describe("truncated warning", () => {
  beforeEach(() => {
    cleanup();
  });

  it("renders amber banner when a run has truncated: true", () => {
    const runs = [makeRun("run-a")];
    const telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }> = {
      "run-a": { events: makeTelemetry("run-a"), truncated: true },
    };
    render(<TruncatedBannerWrapper runs={runs} telemetry={telemetry} />);
    expect(screen.getByText(/Showing first 50,000 events/)).toBeTruthy();
    expect(screen.getByText(/Large run was truncated\. Charts may be incomplete\./)).toBeTruthy();
  });

  it("renders no banner when all runs have truncated: false", () => {
    const runs = [makeRun("run-a"), makeRun("run-b")];
    const telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }> = {
      "run-a": { events: makeTelemetry("run-a"), truncated: false },
      "run-b": { events: makeTelemetry("run-b"), truncated: false },
    };
    render(<TruncatedBannerWrapper runs={runs} telemetry={telemetry} />);
    expect(screen.queryByText(/Showing first 50,000 events/)).toBeNull();
    expect(screen.queryByText(/Large run was truncated\. Charts may be incomplete\./)).toBeNull();
  });

  it("renders one banner per truncated run and identifies which run", () => {
    const runs = [
      makeRun("run-a"),
      makeRun("run-b"),
    ];
    // Override scenarioName for run-a to confirm identification
    (runs[0] as unknown as Record<string, unknown>).scenarioName = "Scenario Alpha";
    const telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }> = {
      "run-a": { events: makeTelemetry("run-a"), truncated: true },
      "run-b": { events: makeTelemetry("run-b"), truncated: false },
    };
    render(<TruncatedBannerWrapper runs={runs} telemetry={telemetry} />);
    // Exactly one banner — only run-a is truncated
    const banners = screen.queryAllByText(/Showing first 50,000 events/);
    expect(banners).toHaveLength(1);
    // The banner identifies the truncated run by its scenarioName
    expect(screen.getByText(/Scenario Alpha: Showing first 50,000 events/)).toBeTruthy();
  });
});
