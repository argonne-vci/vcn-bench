// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for CompareHeader component (Phase 50 Plan 04).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { CompareHeader } from "./compare-header";
import type { Run } from "@shared/schema";

// Minimal Run fixture
function makeRun(
  id: string,
  scenarioName: string | null = "scenario-a",
  vcnCount = 5,
  scenarioId: string | null = null,
  metricsJson: Record<string, unknown> | null = null,
  score: number | null = 0.95,
  status = "completed",
): Run {
  return {
    id,
    orgId: "org-1",
    scenarioName,
    vcnCount,
    status,
    score,
    durationSeconds: 60,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    endedAt: null,
    totalEnergyKwh: null,
    peakPowerKw: null,
    avgTrackingError: null,
    metricsJson,
    scenarioId,
    scenario: null,
    telemetryPath: null,
    cancelledAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    label: null,
  } as unknown as Run;
}

const defaultRuns = [
  makeRun("aaaaaaaa-0001", "scenario-a"),
  makeRun("bbbbbbbb-0002", "scenario-b"),
];

function renderHeader(overrides: Partial<React.ComponentProps<typeof CompareHeader>> = {}) {
  const props: React.ComponentProps<typeof CompareHeader> = {
    runs: defaultRuns,
    baselineId: defaultRuns[0].id,
    onBaselineChange: vi.fn(),
    normalized: true,
    onNormalizedChange: vi.fn(),
    scenarioMismatch: false,
    fleetSizeMismatch: false,
    selectionOrder: defaultRuns.map((r) => r.id),
    ...overrides,
  };
  return render(<CompareHeader {...props} />);
}

describe("CompareHeader", () => {
  beforeEach(() => {
    cleanup();
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.clear();
      } catch {
        /* noop */
      }
    }
    // Reset to a wide default so the two viewport-specific tests below don't
    // leak their innerWidth override into unrelated tests.
    Object.defineProperty(window, "innerWidth", { writable: true, value: 1024 });
  });

  it('renders the heading "Compare {N} runs"', () => {
    renderHeader();
    expect(screen.getByRole("heading", { name: "Compare 2 runs" })).toBeTruthy();
  });

  it('renders a "Back to runs" link with href "/runs"', () => {
    renderHeader();
    const link = screen.getByRole("link", { name: /Back to runs/i });
    expect(link.getAttribute("href")).toBe("/runs");
  });

  it("the Per VCN switch toggles via onNormalizedChange", () => {
    const onNormalizedChange = vi.fn();
    renderHeader({ onNormalizedChange });
    const switchEl = screen.getByRole("switch");
    fireEvent.click(switchEl);
    expect(onNormalizedChange).toHaveBeenCalledTimes(1);
  });

  it("the non-baseline card's \"Make baseline\" calls onBaselineChange with its id", () => {
    const onBaselineChange = vi.fn();
    renderHeader({ onBaselineChange, baselineId: defaultRuns[0].id });
    const makeBaseline = screen.getByRole("button", { name: "Make baseline" });
    fireEvent.click(makeBaseline);
    expect(onBaselineChange).toHaveBeenCalledWith(defaultRuns[1].id);
  });

  it("the baseline card shows \"Baseline\" and renders no \"Make baseline\" button for it", () => {
    renderHeader({ baselineId: defaultRuns[0].id });
    expect(screen.getByText("Baseline")).toBeTruthy();
    // Only one "Make baseline" button exists — for the non-baseline run.
    expect(screen.getAllByRole("button", { name: "Make baseline" })).toHaveLength(1);
  });

  // ── Task 2: card stats, scenario note, mismatch warning, fleet-size note ──

  it("renders Score/VCNs/Duration/Started stats for each card", () => {
    const run = makeRun("aaaaaaaa-0001", "scenario-a", 7, null, null, 0.853);
    renderHeader({ runs: [run], baselineId: run.id, selectionOrder: [run.id] });
    expect(screen.getByText("Score")).toBeTruthy();
    expect(screen.getByText("85.3%")).toBeTruthy();
    expect(screen.getByText("VCNs")).toBeTruthy();
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("Duration")).toBeTruthy();
    expect(screen.getByText("1 min 00 s")).toBeTruthy();
    expect(screen.getByText("Started")).toBeTruthy();
  });

  it("renders MissingValue for a null score/duration stat", () => {
    const run: Run = { ...makeRun("aaaaaaaa-0001", "scenario-a", 7, null, null, null), durationSeconds: null };
    renderHeader({ runs: [run], baselineId: run.id, selectionOrder: [run.id] });
    expect(screen.getAllByText("Not available")).toHaveLength(2);
  });

  it("all runs sharing one scenarioId renders the same-scenario note", () => {
    const runs = [
      makeRun("aaaaaaaa-0001", "scenario-a", 5, "scen-1"),
      makeRun("bbbbbbbb-0002", "scenario-a", 5, "scen-1"),
    ];
    const { container } = renderHeader({
      runs,
      baselineId: runs[0].id,
      selectionOrder: runs.map((r) => r.id),
      scenarioMismatch: false,
    });
    expect(screen.getByText("Same scenario:", { exact: false })).toBeTruthy();
    expect(container.textContent).toContain(
      "Same scenario: scenario-a. Metrics are directly comparable.",
    );
  });

  it("scenarioMismatch=true renders the dismissible mismatch warning instead of the note", () => {
    renderHeader({ scenarioMismatch: true });
    expect(
      screen.getByText(/Comparing runs from different scenarios/i),
    ).toBeTruthy();
    expect(screen.queryByText(/Same scenario:/)).toBeNull();
  });

  it("dismissing the mismatch warning removes it, and the dismissal persists across remount (sessionStorage)", () => {
    const { unmount } = renderHeader({ scenarioMismatch: true });
    const dismissBtn = screen.getByRole("button", { name: "Dismiss scenario warning" });
    fireEvent.click(dismissBtn);
    expect(screen.queryByText(/Comparing runs from different scenarios/i)).toBeNull();
    unmount();
    renderHeader({ scenarioMismatch: true });
    expect(screen.queryByText(/Comparing runs from different scenarios/i)).toBeNull();
  });

  it("the dismiss button contains an svg and no text node '✕'", () => {
    renderHeader({ scenarioMismatch: true });
    const dismissBtn = screen.getByRole("button", { name: "Dismiss scenario warning" });
    expect(dismissBtn.querySelector("svg")).toBeTruthy();
    expect(dismissBtn.textContent).not.toContain("✕");
  });

  it("fleetSizeMismatch=true and normalized=false renders the fleet-size note with the exact copy", () => {
    renderHeader({
      fleetSizeMismatch: true,
      normalized: false,
      fleetSizeRange: { min: 6, max: 50 },
    });
    expect(
      screen.getByText(
        "Fleet sizes differ across selected runs (6 vs 50 VCNs). Raw values are not normalized.",
      ),
    ).toBeTruthy();
  });

  it("at innerWidth 700 the cards grid is one column", () => {
    Object.defineProperty(window, "innerWidth", { writable: true, value: 700 });
    window.dispatchEvent(new Event("resize"));
    const { container } = renderHeader();
    const grid = container.querySelector(".grid.gap-3.pt-6") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");
  });

  it("at innerWidth 1024 with 3 runs the cards grid has three columns", () => {
    Object.defineProperty(window, "innerWidth", { writable: true, value: 1024 });
    window.dispatchEvent(new Event("resize"));
    const runs = [
      makeRun("aaaaaaaa-0001"),
      makeRun("bbbbbbbb-0002"),
      makeRun("cccccccc-0003"),
    ];
    const { container } = renderHeader({
      runs,
      baselineId: runs[0].id,
      selectionOrder: runs.map((r) => r.id),
    });
    const grid = container.querySelector(".grid.gap-3.pt-6") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("repeat(3, minmax(0,1fr))");
  });
});
