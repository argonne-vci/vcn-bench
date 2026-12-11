// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for CompareScorecard component (Plan 50-05, Task 3).
 * Covers the grouped grid table (no accordion), header swatches/colour,
 * hide-unmeasured switch + note text, delta text + colour, normalization,
 * and the formatDeltaText helper.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { CompareScorecard, formatDeltaText } from "./compare-scorecard";
import { CATEGORY_LABELS, CATEGORY_METRIC_MAP } from "./scorecard-categories";
import type { Run } from "@shared/schema";

// Helper to build a Run with metricsJson categories populated
function makeRun(
  id: string,
  categories: Record<string, Record<string, unknown>>,
  vcnCount = 5,
  scenarioId: string | null = null,
): Run {
  return {
    id,
    orgId: "org-1",
    scenarioName: `scenario-${id.slice(0, 4)}`,
    vcnCount,
    status: "completed",
    score: 0.9,
    durationSeconds: 60,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    endedAt: null,
    totalEnergyKwh: null,
    peakPowerKw: null,
    avgTrackingError: null,
    metricsJson: { categories },
    scenarioId,
    scenario: null,
    telemetryPath: null,
    cancelledAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z").toISOString(),
  } as unknown as Run;
}

// Full categories object with sensible defaults for all tracked metrics
function makeCategories(overrides: Record<string, Record<string, unknown>> = {}): Record<string, Record<string, unknown>> {
  return {
    reliability: {
      status: "PASS",
      uptime_pct: 99.5,
      event_reliability_pct: 98.0,
      session_start_success_rate: 100.0,
      ...overrides.reliability,
    },
    responsiveness: {
      status: "PASS",
      curtailment_response_time_p95_s: 2.5,
      device_response_time_p95_s: 0.3,
      ramp_time_p95_s: 1.2,
      ...overrides.responsiveness,
    },
    fleet_performance: {
      status: "PASS",
      bid_fulfillment_pct: 95.0,
      sustained_delivery_pct: 93.0,
      fleet_availability_pct: 99.0,
      ...overrides.fleet_performance,
    },
    energy: {
      status: "PASS",
      meter_accuracy_pct: 99.0,
      session_energy_throughput_kwh: 50.0,
      ...overrides.energy,
    },
    interoperability: {
      status: "PASS",
      data_exchange_success_rate: 100.0,
      schema_compliance_rate: 100.0,
      protocol_conformance_pct: 100.0,
      ...overrides.interoperability,
    },
    platform_health: {
      status: "PASS",
      timing_fidelity_p99_ms: 12.0,
      scheduler_tick_drift_p99_ms: 8.0,
      handler_dispatch_latency_p99_ms: 4.0,
      event_loop_lag_p99_ms: 2.0,
      safety_envelope_violations: 0,
      ...overrides.platform_health,
    },
  };
}

/**
 * A categories object with EVERY metric in CATEGORY_METRIC_MAP set to a
 * value (zero accidental "no run measured" rows), for tests that need an
 * exact, deterministic hidden-metric count. `makeCategories()` above only
 * sets a representative subset per category, which leaves genuinely-unset
 * CATEGORY_METRIC_MAP metrics hidden by default — fine for value/delta
 * assertions, wrong for a test asserting an exact hidden count.
 */
function makeFullCategories(
  overrides: Record<string, Record<string, unknown>> = {},
): Record<string, Record<string, unknown>> {
  const base: Record<string, Record<string, unknown>> = {};
  for (const [catKey, metricKeys] of Object.entries(CATEGORY_METRIC_MAP)) {
    const catObj: Record<string, unknown> = { status: "PASS" };
    for (const m of metricKeys) catObj[m] = 50;
    base[catKey] = catObj;
  }
  for (const [catKey, override] of Object.entries(overrides)) {
    base[catKey] = { ...base[catKey], ...override };
  }
  return base;
}

describe("formatDeltaText", () => {
  it("delta=1.5, verdict=improvement, unit='%' -> '+1.5 pts, better'", () => {
    expect(formatDeltaText(1.5, "improvement", "%")).toBe("+1.5 pts, better");
  });

  it("delta=-12, verdict=regression, unit='ms' -> '-12.0 ms, worse'", () => {
    expect(formatDeltaText(-12, "regression", "ms")).toBe("-12.0 ms, worse");
  });

  it("verdict=neutral -> 'No change vs baseline' regardless of delta/unit", () => {
    expect(formatDeltaText(0, "neutral", "%")).toBe("No change vs baseline");
  });
});

describe("CompareScorecard", () => {
  beforeEach(() => cleanup());

  it("renders no Accordion — a single grouped grid table instead", () => {
    const runs = [makeRun("run-a", makeCategories())];
    const { container } = render(
      <CompareScorecard runs={runs} baselineId="run-a" normalized={false} />,
    );
    // Accordion triggers carry aria-expanded; the Switch (the only interactive
    // control left) uses aria-checked instead, so this is Accordion-specific.
    expect(container.querySelector("[aria-expanded]")).toBeNull();
    expect(screen.getByText("Metric")).toBeTruthy();
    // Category headings are always-visible text, not collapsible triggers.
    expect(screen.getByText("Reliability").tagName).toBe("DIV");
  });

  it("renders a category heading per CATEGORY_LABELS key with visible metrics", () => {
    const runs = [makeRun("run-a", makeCategories())];
    render(<CompareScorecard runs={runs} baselineId="run-a" normalized={false} />);
    for (const label of Object.values(CATEGORY_LABELS)) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it("renders a row per metric in CATEGORY_METRIC_MAP", () => {
    const runs = [makeRun("run-a", makeCategories())];
    render(<CompareScorecard runs={runs} baselineId="run-a" normalized={false} />);
    expect(screen.getByText(/Control Service Uptime/i)).toBeTruthy();
    expect(screen.getByText(/Bid Fulfillment Rate/i)).toBeTruthy();
    expect(screen.getByText(/Session Energy Throughput/i)).toBeTruthy();
  });

  it("baseline column header reads '<id8>, baseline'; other columns read '<id8>' only", () => {
    const catsA = makeCategories();
    const catsB = makeCategories();
    const runs = [makeRun("run-aaaaaaaa", catsA), makeRun("run-bbbbbbbb", catsB)];
    const { container } = render(
      <CompareScorecard runs={runs} baselineId="run-aaaaaaaa" normalized={false} />,
    );
    const headerRow = container.querySelector(".bg-surface-2") as HTMLElement;
    expect(headerRow.textContent).toMatch(/run-aaaa, baseline/);
    expect(headerRow.textContent).not.toMatch(/run-bbbb, baseline/);
    expect(headerRow.textContent).toContain("run-bbbb");
  });

  it("baseline column shows raw formatted value without a delta line", () => {
    const cats = makeCategories({ reliability: { status: "PASS", uptime_pct: 99.5, event_reliability_pct: 98.0, session_start_success_rate: 100.0 } });
    const runs = [makeRun("run-a", cats)];
    render(<CompareScorecard runs={runs} baselineId="run-a" normalized={false} />);
    expect(screen.getByText("99.5%")).toBeTruthy();
    expect(screen.queryByText(/, better/)).toBeNull();
    expect(screen.queryByText(/, worse/)).toBeNull();
  });

  it("non-baseline column shows value + delta text when both runs have values", () => {
    const catsA = makeCategories({ reliability: { status: "PASS", uptime_pct: 99.5, event_reliability_pct: 98.0, session_start_success_rate: 100.0 } });
    const catsB = makeCategories({ reliability: { status: "PASS", uptime_pct: 98.0, event_reliability_pct: 97.0, session_start_success_rate: 100.0 } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />);
    // 98.0 - 99.5 = -1.5 pts, worse
    expect(screen.getByText("-1.5 pts, worse")).toBeTruthy();
  });

  it("worse deltas render text-status-fail-text; better deltas render text-status-pass", () => {
    const catsA = makeCategories({ reliability: { status: "PASS", uptime_pct: 99.5, event_reliability_pct: 98.0, session_start_success_rate: 100.0 } });
    const catsB = makeCategories({ reliability: { status: "PASS", uptime_pct: 98.0, event_reliability_pct: 99.0, session_start_success_rate: 100.0 } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />);
    // uptime_pct: 98.0 - 99.5 = -1.5 -> worse (lower baseline higher is worse for "higher" direction)
    const worseEl = screen.getByText("-1.5 pts, worse");
    expect(worseEl.className).toContain("text-status-fail-text");
    // event_reliability_pct: 99.0 - 98.0 = +1.0 -> better
    const betterEl = screen.getByText("+1.0 pts, better");
    expect(betterEl.className).toContain("text-status-pass");
  });

  it("missing metric in non-baseline shows 'Not measured'; other metrics unaffected", () => {
    // sustained_delivery_pct is set for run-a and run-c but absent for run-b —
    // the row is NOT globally hidden (two of three runs have a value), so
    // run-b's cell must render "Not measured" even with the switch on.
    const catsA = makeCategories({ energy: { status: "PASS", session_energy_throughput_kwh: 50.0 } });
    const catsB = makeCategories({
      energy: { status: "PASS", session_energy_throughput_kwh: 45.0 },
      fleet_performance: { status: "PASS", bid_fulfillment_pct: 95.0, sustained_delivery_pct: undefined, fleet_availability_pct: 99.0 },
    });
    const catsC = makeCategories({ energy: { status: "PASS", session_energy_throughput_kwh: 48.0 } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    const runC = makeRun("run-c", catsC);
    render(<CompareScorecard runs={[runA, runB, runC]} baselineId="run-a" normalized={false} />);
    expect(screen.getAllByText("Not measured").length).toBeGreaterThan(0);
    // Run C should still have a delta for session_energy_throughput_kwh: 48 - 50 = -2 kWh
    expect(screen.getByText("-2.0 kWh, worse")).toBeTruthy();
  });

  it("baseline null but candidate has a value -> 'Baseline not measured', no delta", () => {
    const catsA = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: undefined, session_energy_throughput_kwh: null } });
    const catsB = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: 98.0, session_energy_throughput_kwh: 45.0 } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />);
    expect(screen.getAllByText("98.0%").length).toBeGreaterThan(0);
    expect(screen.getByText("Baseline not measured")).toBeTruthy();
    expect(screen.queryByText(/, better/)).toBeNull();
    expect(screen.queryByText(/, worse/)).toBeNull();
  });

  it("changing baselineId prop re-computes deltas correctly", () => {
    const catsA = makeCategories({ reliability: { status: "PASS", uptime_pct: 99.5, event_reliability_pct: 98.0, session_start_success_rate: 100.0 } });
    const catsB = makeCategories({ reliability: { status: "PASS", uptime_pct: 98.0, event_reliability_pct: 97.0, session_start_success_rate: 100.0 } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    const { rerender } = render(
      <CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />,
    );
    expect(screen.getByText("-1.5 pts, worse")).toBeTruthy();
    rerender(<CompareScorecard runs={[runA, runB]} baselineId="run-b" normalized={false} />);
    expect(screen.getByText("+1.5 pts, better")).toBeTruthy();
  });

  it("normalized=true -> normalizable metrics divided by run.vcnCount", () => {
    const catsA = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: 99.0, session_energy_throughput_kwh: 50.0 } });
    const catsB = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: 99.0, session_energy_throughput_kwh: 50.0 } });
    const runA = makeRun("run-a", catsA, 5);
    const runB = makeRun("run-b", catsB, 5);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={true} />);
    const kwhElements = screen.getAllByText("10.00 kWh");
    expect(kwhElements.length).toBeGreaterThan(0);
  });

  it("normalized=true -> rates and times NOT normalized", () => {
    const catsA = makeCategories({ responsiveness: { status: "PASS", curtailment_response_time_p95_s: 2.5, device_response_time_p95_s: 0.3, ramp_time_p95_s: 1.2 } });
    const catsB = makeCategories({ responsiveness: { status: "PASS", curtailment_response_time_p95_s: 2.5, device_response_time_p95_s: 0.3, ramp_time_p95_s: 1.2 } });
    const runA = makeRun("run-a", catsA, 5);
    const runB = makeRun("run-b", catsB, 5);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={true} />);
    const secondElements = screen.getAllByText("2.500 s");
    expect(secondElements.length).toBeGreaterThan(0);
    expect(screen.queryByText("0.500 s")).toBeNull();
  });

  it("metricKey absent from METRIC_METADATA -> no delta text, value shown as-is (CR-01)", () => {
    const FAKE_KEY = "__cr01_unknown_metric__";
    const map = CATEGORY_METRIC_MAP as Record<string, string[]>;
    const original = map.reliability;
    map.reliability = [...original, FAKE_KEY];
    try {
      const catsA = makeCategories({
        reliability: {
          status: "PASS",
          uptime_pct: 99.5,
          event_reliability_pct: 98.0,
          session_start_success_rate: 100.0,
          [FAKE_KEY]: 100,
        },
      });
      const catsB = makeCategories({
        reliability: {
          status: "PASS",
          uptime_pct: 99.5,
          event_reliability_pct: 98.0,
          session_start_success_rate: 100.0,
          [FAKE_KEY]: 50,
        },
      });
      const runA = makeRun("run-a", catsA);
      const runB = makeRun("run-b", catsB);
      render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />);
      expect(screen.getByText(FAKE_KEY)).toBeTruthy();
      expect(screen.getAllByText("50").length).toBeGreaterThan(0);
      expect(screen.queryByText(/-50\.0.*worse/)).toBeNull();
      expect(screen.queryByText(/\+50\.0.*better/)).toBeNull();
    } finally {
      map.reliability = original;
    }
  });

  // ── PD-50-18: colour follows selectionOrder, column order follows baseline ──

  it("PD-50-18: header swatch colour follows selectionOrder, not column position", () => {
    // runs = [B, A] (B is baseline, first column per D-05), selectionOrder = [A, B].
    const runB = makeRun("run-b", makeCategories());
    const runA = makeRun("run-a", makeCategories());
    render(
      <CompareScorecard
        runs={[runB, runA]}
        baselineId="run-b"
        normalized={false}
        selectionOrder={["run-a", "run-b"]}
      />,
    );
    const headerCells = screen.getAllByText(/^run-a$|^run-b$/, { selector: "span.font-mono" });
    const aHeader = headerCells.find((el) => el.textContent === "run-a");
    const bHeader = headerCells.find((el) => el.textContent === "run-b");
    const aSwatch = aHeader?.previousElementSibling as HTMLElement | undefined;
    const bSwatch = bHeader?.previousElementSibling as HTMLElement | undefined;
    expect(aSwatch?.style.background).toBe("var(--run-1)");
    expect(bSwatch?.style.background).toBe("var(--run-2)");
  });

  // ── Hide-unmeasured switch ───────────────────────────────────────────────────

  it("a metric no run measured is hidden by default, with a hidden-count note (2 runs: 'neither run')", () => {
    // sampling_fidelity_pct is null for BOTH runs; every other CATEGORY_METRIC_MAP
    // metric is set via makeFullCategories, so exactly 1 row is hidden.
    const catsA = makeFullCategories({ energy: { status: "PASS", sampling_fidelity_pct: undefined } });
    const catsB = makeFullCategories({ energy: { status: "PASS", sampling_fidelity_pct: undefined } });
    const runA = makeRun("run-a", catsA);
    const runB = makeRun("run-b", catsB);
    render(<CompareScorecard runs={[runA, runB]} baselineId="run-a" normalized={false} />);
    expect(screen.getByText(/1 metrics hidden: neither run measured them/)).toBeTruthy();
    expect(screen.queryByText("Sampling Fidelity")).toBeNull();
  });

  it("3 selected runs use 'no run' wording instead of 'neither run'", () => {
    const catsA = makeFullCategories({ energy: { status: "PASS", sampling_fidelity_pct: undefined } });
    const catsB = makeFullCategories({ energy: { status: "PASS", sampling_fidelity_pct: undefined } });
    const catsC = makeFullCategories({ energy: { status: "PASS", sampling_fidelity_pct: undefined } });
    render(
      <CompareScorecard
        runs={[makeRun("run-a", catsA), makeRun("run-b", catsB), makeRun("run-c", catsC)]}
        baselineId="run-a"
        normalized={false}
      />,
    );
    expect(screen.getByText(/1 metrics hidden: no run measured them/)).toBeTruthy();
    expect(screen.getByText("Hide metrics no run measured")).toBeTruthy();
  });

  it("switching the Switch off shows the row as 'Not measured' and the note reads 'Showing all metrics'", () => {
    const catsA = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: undefined, session_energy_throughput_kwh: 50.0 } });
    const catsB = makeCategories({ energy: { status: "PASS", meter_accuracy_pct: undefined, session_energy_throughput_kwh: 45.0 } });
    render(
      <CompareScorecard
        runs={[makeRun("run-a", catsA), makeRun("run-b", catsB)]}
        baselineId="run-a"
        normalized={false}
      />,
    );
    const toggle = screen.getByRole("switch");
    fireEvent.click(toggle);
    expect(screen.getByText("Showing all metrics")).toBeTruthy();
    expect(screen.getAllByText("Not measured").length).toBeGreaterThan(0);
  });

  it("the Switch is a real Radix switch (role=switch), not a div with onClick", () => {
    const runs = [makeRun("run-a", makeCategories())];
    render(<CompareScorecard runs={runs} baselineId="run-a" normalized={false} />);
    const toggle = screen.getByRole("switch");
    expect(toggle.tagName).not.toBe("DIV");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
});

// PHONE_BELOW (640) stacked-card layout (PD-50-29/C40) — dropped by 118f1adf's
// NARROW_BELOW consolidation and the revert that undid it (00f9c879), since
// that revert restored the whole file to its pre-118f1adf state instead of
// just the broken NARROW_BELOW change. This guards against that regression
// recurring silently.
describe("CompareScorecard — phone stacked layout (PHONE_BELOW)", () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => cleanup());
  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: originalInnerWidth,
    });
  });

  function setInnerWidth(value: number) {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value });
  }

  it("at 390px with 4 runs, renders one labelled card per metric instead of the wide grid header row", () => {
    setInnerWidth(390);
    const runs = [
      makeRun("run-a", makeFullCategories()),
      makeRun("run-b", makeFullCategories()),
      makeRun("run-c", makeFullCategories()),
      makeRun("run-d", makeFullCategories()),
    ];
    render(
      <CompareScorecard
        runs={runs}
        baselineId="run-a"
        normalized={false}
        selectionOrder={["run-a", "run-b", "run-c", "run-d"]}
      />,
    );
    // The wide-layout header row ("Metric" + one swatch column per run) is
    // stacked-layout's defining absence — it only exists in the grid branch.
    expect(screen.queryByText("Metric")).toBeNull();
    // Every run's id chip still renders, just inside its own per-metric card.
    expect(screen.getAllByText(/run-a/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/run-d/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/run-a.*baseline/).length).toBeGreaterThan(0);
  });

  it("at 1024px (not stacked), the wide grid header row is present", () => {
    setInnerWidth(1024);
    const runs = [makeRun("run-a", makeFullCategories()), makeRun("run-b", makeFullCategories())];
    render(<CompareScorecard runs={runs} baselineId="run-a" normalized={false} />);
    expect(screen.getByText("Metric")).toBeTruthy();
  });
});
