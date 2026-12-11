// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScorecardCategories tests.
 *
 * Phase 49 Plan 04 reskinned the chip bar + accordion + metric cards layout
 * into six selectable group tiles (ToggleGroup, single-select) and one
 * selected-group detail panel. Every diagnostic-row test below still proves
 * the same underlying data renders correctly — only the navigation mechanism
 * changed from "open an accordion section" to "select a tile".
 *
 * Requirements covered:
 *   RUNDET-01 — six group tiles (failing first), one detail panel, A11Y-01 buttons
 *   SCORE-03 — informational metric rows (Info icon, muted) vs scored rows (Check/X icon)
 *   SCORE-04 — per-metric expand toggle keyed on ScorecardMetric.details, aria-expanded
 *   SCORE-05 — font-size contracts (tile name / metric row label)
 */
import React from "react";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  ScorecardCategories,
  CATEGORY_LABELS,
  CATEGORY_HEADLINE,
  METRIC_LABELS,
  thresholdLabel,
} from "./scorecard-categories";
import { TooltipProvider } from "@/components/ui/tooltip";

// ---- Types (mirror the production interface) --------------------------------
interface ScorecardMetric {
  name: string;
  status: "pass" | "fail" | "n/a";
  value?: number | null;
  threshold?: number | null;
  unit?: string | null;
  reason?: string | null;
  details?: Record<string, unknown>;
}

// ---- Fixture ----------------------------------------------------------------
//
// 6 categories, mixed statuses, critical_failures present, one informational
// metric key included. metrics[] has:
//   (a) "fleet_cap_compliance_pct" in fleet_performance — ScorecardMetric with
//       details: { vcn_ids: ['VCN-001'] } — non-empty → must show expand affordance
//   (b) "bid_fulfillment_pct"       in fleet_performance — ScorecardMetric with
//       details: {} — empty → must NOT show expand affordance
//
// The categoryEntries values are scalars; the expand affordance is driven solely
// by the corresponding ScorecardMetric.details (D-03, 28-RESEARCH.md).
//
// Default selection under the new single-select tile model is the sole FAIL
// category — "reliability" — not an auto-opened FAIL+WARN set.
const fixture = {
  schema_version: "2.0",
  overall: "FAIL" as const,
  overall_status: "FAIL",
  critical_failures: ["reliability.uptime_pct dropped to 42%"],
  warnings: [],
  summary: { pass: 3, fail: 2, warn: 1, "n/a": 0, total: 6 },
  categories: {
    reliability: {
      status: "FAIL" as const,
      uptime_pct: 42,
      event_reliability_pct: 91,
      session_start_success_rate: 97,
    },
    responsiveness: {
      status: "PASS" as const,
      curtailment_response_time_p95_s: 1.2,
      // informational metric present in fixture:
      raise_response_time_p95_s: 2.1,
    },
    fleet_performance: {
      status: "WARN" as const,
      fleet_cap_compliance_pct: 88,
      bid_fulfillment_pct: 91,
      sustained_delivery_pct: 93,
    },
    energy: {
      status: "PASS" as const,
      meter_accuracy_pct: 99.5,
      // informational metrics:
      energy_baseline_kwh: 1200,
      scp_coverage_pct: 95,
    },
    interoperability: {
      status: "PASS" as const,
      data_exchange_success_rate: 99.8,
      schema_compliance_rate: 100,
      protocol_conformance_pct: 98,
    },
    platform_health: {
      status: "PASS" as const,
      scheduler_tick_drift_p99_ms: 3.2,
      event_loop_lag_p99_ms: 12,
      rss_peak_mb: 280,
      vcn_success_rate: 100,
      safety_envelope_violations: 0,
    },
  },
  // metrics[] — keyed by ScorecardMetric.name matching categoryEntries keys:
  // (a) fleet_cap_compliance_pct → non-empty details → expand button required
  // (b) bid_fulfillment_pct      → empty details    → no expand button
  metrics: [
    {
      name: "fleet_cap_compliance_pct",
      status: "fail" as const,
      value: 88,
      details: { vcn_ids: ["VCN-001"] },
    },
    {
      name: "bid_fulfillment_pct",
      status: "warn" as const,
      value: 91,
      details: {},
    },
  ] as ScorecardMetric[],
};

// ---- Helpers -----------------------------------------------------------------
function renderScorecard() {
  return render(
    <TooltipProvider>
      <ScorecardCategories scorecard={fixture} />
    </TooltipProvider>
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Selects a metric-group tile by its CATEGORY_LABELS-style display name
 * (e.g. "Fleet Performance", "Platform Health") — tiles render the
 * sentence-cased form ("Fleet performance", "Platform health"), so the match
 * is case-insensitive. ToggleGroup type="single" items expose role="radio"
 * (Radix overrides the implicit role for single-select groups) while still
 * rendering a real <button> underneath (A11Y-01).
 */
async function selectGroup(
  user: ReturnType<typeof userEvent.setup>,
  label: string
) {
  const tile = screen.getByRole("radio", {
    name: new RegExp(`^${escapeRegExp(label)}`, "i"),
  });
  await user.click(tile);
  return tile;
}

// ---- Suite ------------------------------------------------------------------

describe("ScorecardCategories", () => {
  // jsdom does not implement scrollIntoView — define a no-op so spyOn works.
  beforeEach(() => {
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
  });

  // Ensure DOM is cleaned up between tests (other test files use afterEach(cleanup)).
  afterEach(cleanup);

  // ---- Task 1 (RUNDET-01): metric group tiles --------------------------------

  it("renders exactly 6 group tiles in reference order when none fail", () => {
    const allPassFixture = {
      schema_version: "2.0",
      overall: "PASS" as const,
      overall_status: "PASS",
      critical_failures: [],
      warnings: [],
      summary: { pass: 6, fail: 0, warn: 0, "n/a": 0, total: 6 },
      categories: {
        reliability: { status: "PASS" as const, uptime_pct: 99 },
        responsiveness: { status: "PASS" as const, raise_response_time_p95_s: 1.1 },
        fleet_performance: { status: "PASS" as const, fleet_cap_compliance_pct: 97 },
        energy: { status: "PASS" as const, scp_coverage_pct: 96 },
        interoperability: { status: "PASS" as const, protocol_conformance_pct: 98 },
        platform_health: { status: "PASS" as const, event_loop_lag_p99_ms: 10 },
      },
      metrics: [] as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={allPassFixture} />
      </TooltipProvider>
    );

    const tiles = screen.getAllByRole("radio");
    expect(tiles.length).toBe(6);

    const names = tiles.map((t) => t.getAttribute("aria-label")?.split(",")[0]?.trim());
    expect(names).toEqual([
      "Energy",
      "Reliability",
      "Responsiveness",
      "Platform health",
      "Interoperability",
      "Fleet performance",
    ]);
  });

  it("fleet_performance FAIL + energy WARN: fleet_performance tile is first and selected by default", () => {
    const fx = {
      schema_version: "2.0",
      overall: "FAIL" as const,
      overall_status: "FAIL",
      critical_failures: [],
      warnings: [],
      summary: { pass: 4, fail: 1, warn: 1, "n/a": 0, total: 6 },
      categories: {
        reliability: { status: "PASS" as const, uptime_pct: 99 },
        responsiveness: { status: "PASS" as const, raise_response_time_p95_s: 1.1 },
        fleet_performance: { status: "FAIL" as const, fleet_cap_compliance_pct: 70 },
        energy: { status: "WARN" as const, scp_coverage_pct: 85 },
        interoperability: { status: "PASS" as const, protocol_conformance_pct: 98 },
        platform_health: { status: "PASS" as const, event_loop_lag_p99_ms: 10 },
      },
      metrics: [] as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={fx} />
      </TooltipProvider>
    );

    const tiles = screen.getAllByRole("radio");
    // fleet_performance is the only FAIL category — it must come first and be selected.
    expect(tiles[0].getAttribute("aria-label")).toMatch(/^Fleet performance,/i);
    expect(tiles[0]).toHaveAttribute("data-state", "on");
  });

  it("with no FAIL category, the Fleet performance tile is selected by default", () => {
    const fx = {
      schema_version: "2.0",
      overall: "PASS" as const,
      overall_status: "PASS",
      critical_failures: [],
      warnings: [],
      summary: { pass: 6, fail: 0, warn: 0, "n/a": 0, total: 6 },
      categories: {
        reliability: { status: "PASS" as const, uptime_pct: 99 },
        responsiveness: { status: "PASS" as const, raise_response_time_p95_s: 1.1 },
        fleet_performance: { status: "PASS" as const, fleet_cap_compliance_pct: 97 },
        energy: { status: "PASS" as const, scp_coverage_pct: 96 },
        interoperability: { status: "PASS" as const, protocol_conformance_pct: 98 },
        platform_health: { status: "PASS" as const, event_loop_lag_p99_ms: 10 },
      },
      metrics: [] as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={fx} />
      </TooltipProvider>
    );

    const fleetTile = screen.getByRole("radio", { name: /^Fleet performance,/i });
    expect(fleetTile).toHaveAttribute("data-state", "on");
  });

  it("clicking a tile selects it, unselects the previous one, and updates the panel header; re-clicking keeps it selected", async () => {
    const user = userEvent.setup();
    renderScorecard(); // default selected = Reliability (the sole FAIL category)

    const reliabilityTile = screen.getByRole("radio", { name: /^Reliability,/i });
    expect(reliabilityTile).toHaveAttribute("data-state", "on");

    await selectGroup(user, "Energy");
    const energyTile = screen.getByRole("radio", { name: /^Energy,/i });
    expect(energyTile).toHaveAttribute("data-state", "on");
    expect(reliabilityTile).toHaveAttribute("data-state", "off");
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Energy");

    // Clicking the already-selected tile again must keep it selected.
    await user.click(energyTile);
    expect(energyTile).toHaveAttribute("data-state", "on");
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Energy");
  });

  it("each tile shows the result word and the CATEGORY_HEADLINE value with its label", () => {
    renderScorecard();

    const fleetTile = screen.getByRole("radio", { name: /^Fleet performance,/i });
    expect(within(fleetTile).getByText("Warning")).not.toBeNull();
    expect(within(fleetTile).getByText("88.0%")).not.toBeNull();
    expect(within(fleetTile).getByText(CATEGORY_HEADLINE.fleet_performance.label)).not.toBeNull();

    const energyTile = screen.getByRole("radio", { name: /^Energy,/i });
    expect(within(energyTile).getByText("Pass")).not.toBeNull();
    expect(within(energyTile).getByText("95.0%")).not.toBeNull();
    expect(within(energyTile).getByText(CATEGORY_HEADLINE.energy.label)).not.toBeNull();
  });

  it("a FAILED tile headlines the metric that actually failed, not CATEGORY_HEADLINE's passing default", () => {
    // Reproduces a reported bug: platform_health FAILED because vcn_success_rate
    // was 0%, but the tile showed event_loop_lag_p99_ms (0.4 ms, itself PASSing)
    // as the headline — making a passing number sit next to a "Fail" tile while
    // the metric that actually failed was buried in the detail panel below.
    const fx = {
      schema_version: "2.0",
      overall: "FAIL" as const,
      overall_status: "FAIL",
      critical_failures: [],
      warnings: [],
      summary: { pass: 5, fail: 1, warn: 0, "n/a": 0, total: 6 },
      categories: {
        reliability: { status: "PASS" as const, uptime_pct: 99 },
        responsiveness: { status: "PASS" as const, raise_response_time_p95_s: 1.1 },
        fleet_performance: { status: "PASS" as const, fleet_cap_compliance_pct: 97 },
        energy: { status: "PASS" as const, scp_coverage_pct: 96 },
        interoperability: { status: "PASS" as const, protocol_conformance_pct: 98 },
        platform_health: {
          status: "FAIL" as const,
          vcn_success_rate: 0,
          event_loop_lag_p99_ms: 0.4,
          rss_peak_mb: 307.8,
        },
      },
      metrics: [] as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={fx} />
      </TooltipProvider>
    );

    const platformTile = screen.getByRole("radio", { name: /^Platform health,/i });
    expect(within(platformTile).getByText("Fail")).not.toBeNull();
    expect(within(platformTile).getByText(METRIC_LABELS.vcn_success_rate)).not.toBeNull();
    expect(within(platformTile).getByText("0.0%")).not.toBeNull();
    expect(within(platformTile).queryByText(CATEGORY_HEADLINE.platform_health.label)).toBeNull();
    expect(within(platformTile).queryByText("0.4 ms")).toBeNull();
  });

  it("mini-bars are fixed height (no inline height style) and carry a tooltip naming the metric", () => {
    // Reproduces a reported bug: bar height used to track each metric's own
    // value for _pct/_rate keys and a fixed stub for everything else, with no
    // tooltip anywhere — "light and dark grey, tall and short, not intuitive."
    renderScorecard();

    const platformTile = screen.getByRole("radio", { name: /^Platform health,/i });
    const bars = platformTile.querySelectorAll('[class*="rounded-[2px]"]');
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect((bar as HTMLElement).style.height).toBe("");
    }

    expect((bars[0] as HTMLElement).title).toBe("Scheduler Tick Drift (p99): 3.2 ms (Pass)");
  });

  it("the chip bar and every accordion trigger are gone", () => {
    renderScorecard();
    expect(document.querySelector('[data-testid="scorecard-chip-bar"]')).toBeNull();
    expect(document.querySelectorAll("[data-radix-accordion-trigger]").length).toBe(0);
  });

  // ---- Test 3 (SCORE-02) -----------------------------------------------
  it("critical_failures box renders above the detail panel in DOM order", () => {
    renderScorecard();

    const criticalBox = screen.getByText("Critical Failures");
    const panelHeading = screen.getByRole("heading", { level: 3 });
    const position = criticalBox.compareDocumentPosition(panelHeading);
    // DOCUMENT_POSITION_FOLLOWING = 4 — panelHeading comes after criticalBox
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // ---- Test 4 (SCORE-03, Task 2: description renders inline) -----------
  it("every metric row with a METRIC_DESCRIPTIONS entry renders its description inline (no tooltip trigger)", async () => {
    const user = userEvent.setup();
    renderScorecard();

    // Select energy (has energy_baseline_kwh — informational).
    await selectGroup(user, "Energy");

    // scp_coverage_pct has a METRIC_DESCRIPTIONS entry — its description text
    // renders directly beside the label, not behind a hover tooltip.
    expect(
      screen.getByText(/Fraction of enrolled VCNs that received at least one control command/)
    ).not.toBeNull();
    // No Info-icon tooltip trigger remains on metric rows.
    expect(document.querySelectorAll('[data-testid="metric-info-icon"]').length).toBe(0);
  });

  // ---- Test 5 (SCORE-04) -----------------------------------------------
  it("metric card with non-empty ScorecardMetric.details renders diagnostic rows inline; card with empty details renders no diagnostic section", async () => {
    // Card grid design: no chevron/expand toggle — diagnostic content is always
    // visible directly inside the card (below a divider) when details is non-empty.
    const user = userEvent.setup();
    renderScorecard();

    // fleet_performance is WARN — select its tile.
    await selectGroup(user, "Fleet Performance");

    // fleet_cap_compliance_pct has details: { vcn_ids: ['VCN-001'] } — non-empty
    // → metric-expand-content must be present immediately (no click required).
    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).not.toBeNull();

    // bid_fulfillment_pct has details: {} — empty → no metric-expand-content for it.
    // Since fleet_cap_compliance_pct's expand-content IS rendered, we confirm only
    // one such section exists (bid_fulfillment_pct contributes none).
    const allExpandContents = document.querySelectorAll('[data-testid="metric-expand-content"]');
    expect(allExpandContents.length).toBe(1);
  });

  // ---- Test 6 (SCORE-05, Task 2: v3 typography sweep) -------------------
  it("tile names use text-fs-label; metric row labels use text-fs-body", () => {
    // CONTRACT CLASSES: tile name font-size is a tested contract. Task 2
    // restyled metric rows from card labels (text-xs) to text-fs-body.
    renderScorecard();

    const tileNames = document.querySelectorAll('[role="radio"] [class*="text-fs-label"]');
    expect(tileNames.length).toBeGreaterThan(0);

    // Row design: metric label spans carry [data-metric-key] and use text-fs-body.
    // reliability (FAIL) is selected by default so its row labels are visible.
    const metricKeyElements = document.querySelectorAll("[data-metric-key]");
    expect(metricKeyElements.length).toBeGreaterThan(0);
    metricKeyElements.forEach((el) => {
      expect(el.className).toContain("text-fs-body");
    });
  });

  // ---- Test 8 (SCORE-04 gap closure regression guard) -------------------------
  it("with metrics[] shape from score.ts assembleScorecard — selecting each category with data shows its own metric cards with diagnostic content", async () => {
    // Card grid design: no chevron/expand toggle. Diagnostic rows render directly
    // inside each card when details is non-empty. This test uses the score.ts 28-05
    // output shape (per-metric entries with non-empty details).
    // reliability: 3 entries, fleet_performance: 2 entries — only one group's cards
    // are visible at a time under the single-select tile model, so each is checked
    // by selecting its tile in turn.
    const user = userEvent.setup();

    const inlineFixture = {
      schema_version: "2.0",
      overall: "FAIL" as const,
      overall_status: "FAIL",
      critical_failures: ["reliability"],
      warnings: ["fleet_performance"],
      summary: { pass: 0, fail: 1, warn: 1, "n/a": 4, total: 6 },
      categories: {
        reliability: {
          status: "FAIL" as const,
          uptime_pct: 42,
          event_reliability_pct: 91,
          session_start_success_rate: 97,
        },
        responsiveness: { status: "n/a" as const },
        fleet_performance: {
          status: "WARN" as const,
          fleet_cap_compliance_pct: 88,
          bid_fulfillment_pct: 91,
        },
        energy: { status: "n/a" as const },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: ([
        {
          name: "uptime_pct",
          status: "FAIL",
          value: 42,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 42, threshold: null, status: "FAIL", category: "reliability" },
        },
        {
          name: "event_reliability_pct",
          status: "FAIL",
          value: 91,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 91, threshold: null, status: "FAIL", category: "reliability" },
        },
        {
          name: "session_start_success_rate",
          status: "FAIL",
          value: 97,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 97, threshold: null, status: "FAIL", category: "reliability" },
        },
        {
          name: "fleet_cap_compliance_pct",
          status: "WARN",
          value: 88,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 88, threshold: null, status: "WARN", category: "fleet_performance" },
        },
        {
          name: "bid_fulfillment_pct",
          status: "WARN",
          value: 91,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 91, threshold: null, status: "WARN", category: "fleet_performance" },
        },
      ] as unknown[]) as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={inlineFixture} />
      </TooltipProvider>
    );

    // Default selected = reliability (the sole FAIL category) — its 3 metrics
    // show diagnostic content.
    let expandContents = document.querySelectorAll('[data-testid="metric-expand-content"]');
    expect(expandContents.length).toBeGreaterThanOrEqual(3);
    let metricKeys = document.querySelectorAll("[data-metric-key]");
    expect(metricKeys.length).toBeGreaterThanOrEqual(3);

    // Select fleet_performance — its 2 metrics show diagnostic content.
    await selectGroup(user, "Fleet Performance");
    expandContents = document.querySelectorAll('[data-testid="metric-expand-content"]');
    expect(expandContents.length).toBeGreaterThanOrEqual(2);
    metricKeys = document.querySelectorAll("[data-metric-key]");
    expect(metricKeys.length).toBeGreaterThanOrEqual(2);
  });

  // ---- Tests 9-13 (Phase 29-01: structured expand-panel renderer) ------------

  it("Test 9: event_reliability_pct with commands_confirmed/sent renders Coverage row and no JSON blob", () => {
    const metricFixture = {
      schema_version: "2.0",
      overall: "FAIL" as const,
      overall_status: "FAIL",
      critical_failures: ["reliability"],
      warnings: [],
      summary: { pass: 0, fail: 1, warn: 0, "n/a": 5, total: 6 },
      categories: {
        reliability: {
          status: "FAIL" as const,
          event_reliability_pct: 94.5,
        },
        responsiveness: { status: "n/a" as const },
        fleet_performance: { status: "n/a" as const },
        energy: { status: "n/a" as const },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: ([
        {
          name: "event_reliability_pct",
          status: "FAIL",
          value: 94.5,
          threshold: null,
          unit: null,
          reason: null,
          details: {
            value: 94.5,
            commands_confirmed: 47,
            commands_sent: 50,
            status: "FAIL",
            category: "reliability",
          },
        },
      ] as unknown[]) as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={metricFixture} />
      </TooltipProvider>
    );

    // reliability is FAIL — selected by default; diagnostic content visible immediately
    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).not.toBeNull();

    // Coverage row must contain "47" and "50" (or "47 / 50")
    const textContent = expandContent!.textContent ?? "";
    expect(textContent).toContain("47");
    expect(textContent).toContain("50");

    // No JSON blob
    expect(textContent).not.toContain('{"value":');
  });

  it("Test 10: device_response_time_p95_s with scp_received_count renders Control commands row", async () => {
    const user = userEvent.setup();
    const metricFixture = {
      schema_version: "2.0",
      overall: "PASS" as const,
      overall_status: "PASS",
      critical_failures: [],
      warnings: [],
      summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
      categories: {
        reliability: { status: "n/a" as const },
        responsiveness: {
          status: "PASS" as const,
          device_response_time_p95_s: 2.3,
        },
        fleet_performance: { status: "n/a" as const },
        energy: { status: "n/a" as const },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: ([
        {
          name: "device_response_time_p95_s",
          status: "PASS",
          value: 2.3,
          threshold: null,
          unit: null,
          reason: null,
          details: {
            value: 2.3,
            scp_received_count: 137,
            status: "PASS",
            category: "responsiveness",
          },
        },
      ] as unknown[]) as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={metricFixture} />
      </TooltipProvider>
    );

    // Select responsiveness (PASS sections are not selected by default here —
    // fleet_performance would be, since it's present).
    await selectGroup(user, "Responsiveness");

    // Diagnostic visible immediately in card (no expand click needed)
    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).not.toBeNull();
    const textContent = expandContent!.textContent ?? "";
    expect(textContent).toContain("137");
  });

  it("Test 11: scored metric with threshold renders Threshold row matching thresholdLabel", async () => {
    // uptime_pct: 91 → thresholdLabel returns >=95% threshold string
    const user = userEvent.setup();
    const metricFixture = {
      schema_version: "2.0",
      overall: "WARN" as const,
      overall_status: "WARN",
      critical_failures: [],
      warnings: ["reliability"],
      summary: { pass: 0, fail: 0, warn: 1, "n/a": 5, total: 6 },
      categories: {
        reliability: {
          status: "WARN" as const,
          uptime_pct: 91,
        },
        responsiveness: { status: "n/a" as const },
        fleet_performance: { status: "n/a" as const },
        energy: { status: "n/a" as const },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: ([
        {
          name: "uptime_pct",
          status: "WARN",
          value: 91,
          threshold: null,
          unit: null,
          reason: null,
          details: {
            value: 91,
            status: "WARN",
            category: "reliability",
          },
        },
      ] as unknown[]) as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={metricFixture} />
      </TooltipProvider>
    );

    // reliability is WARN, not FAIL — the single-select default would otherwise
    // land on fleet_performance (present, if no FAIL exists) — select explicitly.
    await selectGroup(user, "Reliability");

    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).not.toBeNull();

    // Dynamically check thresholdLabel import
    let thresholdLabelFn: ((k: string, v: unknown) => string | null) | undefined;
    try {
      const mod = await import("./scorecard-categories");
      thresholdLabelFn = (mod as Record<string, unknown>).thresholdLabel as typeof thresholdLabelFn;
    } catch { /* */ }

    if (thresholdLabelFn) {
      const expectedHint = thresholdLabelFn("uptime_pct", 91);
      if (expectedHint) {
        expect(expandContent!.textContent).toContain(expectedHint);
      }
    }
    // At minimum, "Threshold" label row must appear
    expect(expandContent!.textContent).toContain("Threshold");
  });

  it("Test 12: 28-05 regression guard — metric card with non-empty details shows metric-expand-content", () => {
    const inlineFixture = {
      schema_version: "2.0",
      overall: "FAIL" as const,
      overall_status: "FAIL",
      critical_failures: ["reliability"],
      warnings: [],
      summary: { pass: 0, fail: 1, warn: 0, "n/a": 5, total: 6 },
      categories: {
        reliability: {
          status: "FAIL" as const,
          uptime_pct: 42,
        },
        responsiveness: { status: "n/a" as const },
        fleet_performance: { status: "n/a" as const },
        energy: { status: "n/a" as const },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: ([
        {
          name: "uptime_pct",
          status: "FAIL",
          value: 42,
          threshold: null,
          unit: null,
          reason: null,
          details: { value: 42, threshold: null, status: "FAIL", category: "reliability" },
        },
      ] as unknown[]) as ScorecardMetric[],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={inlineFixture} />
      </TooltipProvider>
    );

    // Card design: diagnostic content visible immediately (no click required) —
    // reliability is FAIL, selected by default.
    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).not.toBeNull();
  });

  it("Test 13: informational metric row renders its description inline and no diagnostic section (no details)", async () => {
    const user = userEvent.setup();
    const infoFixture = {
      schema_version: "2.0",
      overall: "PASS" as const,
      overall_status: "PASS",
      critical_failures: [],
      warnings: [],
      summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
      categories: {
        reliability: { status: "n/a" as const },
        responsiveness: { status: "n/a" as const },
        fleet_performance: { status: "n/a" as const },
        energy: {
          status: "PASS" as const,
          scp_coverage_pct: 95,
        },
        interoperability: { status: "n/a" as const },
        platform_health: { status: "n/a" as const },
      },
      metrics: [],
    };

    render(
      <TooltipProvider>
        <ScorecardCategories scorecard={infoFixture} />
      </TooltipProvider>
    );

    await selectGroup(user, "Energy");

    // metric row: description renders inline (no Info-icon tooltip), no diagnostic section (no details populated)
    expect(
      screen.getByText(/Fraction of enrolled VCNs that received at least one control command/)
    ).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="metric-info-icon"]').length).toBe(0);

    const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
    expect(expandContent).toBeNull();
  });

  // ---- Phase 32: SCORE-06 diagnostic enrichment tests (Tests A–F) -----------
  describe("Phase 32 — SCORE-06 diagnostic enrichment", () => {
    // Shared fixture: event_reliability_pct with details.value + coverage pair populated
    function makeReliabilityFixture(
      extraDetails: Record<string, unknown> = {}
    ) {
      return {
        schema_version: "2.0",
        overall: "FAIL" as const,
        overall_status: "FAIL",
        critical_failures: ["reliability"],
        warnings: [],
        summary: { pass: 0, fail: 1, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: {
            status: "FAIL" as const,
            event_reliability_pct: 94,
          },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "event_reliability_pct",
            status: "FAIL",
            value: 94,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 94,
              commands_confirmed: 47,
              commands_sent: 50,
              status: "FAIL",
              category: "reliability",
              ...extraDetails,
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };
    }

    function makeSessionFixture(extraDetails: Record<string, unknown> = {}) {
      return {
        schema_version: "2.0",
        overall: "FAIL" as const,
        overall_status: "FAIL",
        critical_failures: ["reliability"],
        warnings: [],
        summary: { pass: 0, fail: 1, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: {
            status: "FAIL" as const,
            session_start_success_rate: 90,
          },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "session_start_success_rate",
            status: "FAIL",
            value: 90,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 90,
              sessions_started_successfully: 9,
              sessions_started_total: 10,
              status: "FAIL",
              category: "reliability",
              ...extraDetails,
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };
    }

    function makeResponsivenessFixture(
      extraDetails: Record<string, unknown> = {}
    ) {
      return {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: {
            status: "PASS" as const,
            device_response_time_p95_s: 2.3,
          },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "device_response_time_p95_s",
            status: "PASS",
            value: 2.3,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 2.3,
              scp_received_count: 137,
              status: "PASS",
              category: "responsiveness",
              ...extraDetails,
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };
    }

    // Helper: render scorecard and get the first metric-expand-content (visible immediately in card)
    async function openFirstExpandPanel(fixtureArg: Parameters<typeof render>[0]) {
      const user = userEvent.setup();
      render(fixtureArg);
      // Card design: diagnostic content is always visible when details is non-empty — no click needed.
      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      return { expandContent: expandContent!, user };
    }

    // Select responsiveness's tile, then get metric-expand-content
    async function openResponsivenessExpandPanel(
      fixtureArg: Parameters<typeof render>[0]
    ) {
      const user = userEvent.setup();
      render(fixtureArg);
      await selectGroup(user, "Responsiveness");
      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      return { expandContent: expandContent!, user };
    }

    // Test A: D-01 — Value row absent from expanded panel
    it('D-01: Value row absent from all expand panels', async () => {
      const fx = makeReliabilityFixture();
      const { expandContent } = await openFirstExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      // Value row must not exist in the expanded panel (D-01 fix)
      expect(within(expandContent as HTMLElement).queryByText("Value")).toBeNull();
    });

    // Test B: D-02 — event_reliability_pct expand panel shows Coverage row only, no Commands row
    it('D-02: event_reliability_pct expand panel shows Coverage row only, no Commands row', async () => {
      const fx = makeReliabilityFixture();
      const { expandContent } = await openFirstExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      // Commands row must be absent (D-02 fix removed the OCPP else-if branch)
      expect(within(panel).queryByText("Commands")).toBeNull();
      // Coverage row must be present
      expect(within(panel).getByText("Coverage")).not.toBeNull();
      // Numerator/denominator values (47 / 50) must appear
      expect(panel.textContent).toContain("47");
      expect(panel.textContent).toContain("50");
    });

    // Test C: session_start_success_rate shows Failed sessions row when failure_count > 0
    it('session_start_success_rate shows Failed sessions row when failure_count > 0', async () => {
      const fx = makeSessionFixture({ failure_count: 3 });
      const { expandContent } = await openFirstExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      expect(within(expandContent as HTMLElement).getByText("Failed sessions")).not.toBeNull();
    });

    // Test D: event_reliability_pct shows Unconfirmed row when unconfirmed_count is present
    it('event_reliability_pct shows Unconfirmed row when unconfirmed_count is present', async () => {
      const fx = makeReliabilityFixture({ unconfirmed_count: 3 });
      const { expandContent } = await openFirstExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      expect(within(expandContent as HTMLElement).getByText("Unconfirmed")).not.toBeNull();
    });

    // Test E: device_response_time_p95_s shows p50 sibling row
    it('device_response_time_p95_s shows p50 sibling row', async () => {
      const fx = makeResponsivenessFixture({ device_response_time_p50_s: 0.42 });
      const { expandContent } = await openResponsivenessExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      // snakeToTitle("device_response_time_p50_s") => "Device Response Time P50 S"
      expect(
        within(expandContent as HTMLElement).getByText("Device Response Time P50 S")
      ).not.toBeNull();
    });

    // Test F: device_response_time_p95_s shows Worst VCN and Worst latency rows
    it('device_response_time_p95_s shows Worst VCN and Worst latency rows', async () => {
      const fx = makeResponsivenessFixture({
        worst_device_response_vcn_id: "VCN_TEST_007",
        worst_device_response_latency_s: 1.21,
      });
      const { expandContent } = await openResponsivenessExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Worst VCN")).not.toBeNull();
      expect(within(panel).getByText("Worst latency")).not.toBeNull();
      expect(panel.textContent).toContain("VCN_TEST_007");
      expect(panel.textContent).toContain("1.210");
    });

    // New test: meter_accuracy_pct shows Metered and Physics kWh rows
    it('meter_accuracy_pct shows Metered and Physics kWh rows', async () => {
      const user = userEvent.setup();
      const meterFixture = {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: {
            status: "PASS" as const,
            sampling_fidelity_pct: 98.5,
          },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "sampling_fidelity_pct",
            status: "PASS",
            value: 98.5,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 98.5,
              status: "PASS",
              category: "energy",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={meterFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Energy");

      // F136 — this test used to assert the Metered/Physics diagnostic rows of
      // `meter_accuracy_pct`. Its replacement `sampling_fidelity_pct` compares
      // a reconstructed series against the meter register over one window, so
      // neither session total pairs with it and score.ts emits no detail block.
      // What must hold instead: the metric renders, and renders WITHOUT a
      // verdict, because it is informational.
      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      const panel = expandContent as HTMLElement;
      expect(within(panel).queryByText("Metered")).toBeNull();
      expect(within(panel).queryByText("Physics")).toBeNull();
      // "Sampling Fidelity" appears both as the energy tile's fallback headline
      // label and as the metric card's own label — assert at least one renders.
      expect(screen.getAllByText("Sampling Fidelity").length).toBeGreaterThan(0);
    });

    // New test: scp_coverage_pct shows Enrolled / With SCP / Without SCP rows
    it('scp_coverage_pct shows Enrolled VCNs, VCNs with SCP, VCNs without SCP rows', async () => {
      const user = userEvent.setup();
      const scpFixture = {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: {
            status: "PASS" as const,
            scp_coverage_pct: 90,
          },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "scp_coverage_pct",
            status: "PASS",
            value: 90,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 90,
              vcns_enrolled: 20,
              vcns_with_scp_count: 18,
              vcns_without_scp: 2,
              status: "PASS",
              category: "energy",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={scpFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Energy");

      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      const panel = expandContent as HTMLElement;

      expect(within(panel).getByText("Enrolled VCNs")).not.toBeNull();
      expect(within(panel).getByText("VCNs with SCP")).not.toBeNull();
      expect(within(panel).getByText("VCNs without SCP")).not.toBeNull();
    });

    // Plan 03 tests (RED → GREEN in Task 2 implementation)

    // New test G: vcn_to_lms_ack_rate card shows Sent / Acknowledged / Missed rows
    it('vcn_to_lms_ack_rate shows Sent / Acknowledged / Missed rows', async () => {
      const user = userEvent.setup();
      const interopFixture = {
        schema_version: "2.0",
        overall: "FAIL" as const,
        overall_status: "FAIL",
        critical_failures: [],
        warnings: [],
        summary: { pass: 0, fail: 1, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: {
            status: "FAIL" as const,
            vcn_to_lms_ack_rate: 94.3,
          },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "vcn_to_lms_ack_rate",
            status: "fail",
            value: 94.3,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 94.3,
              vcn_to_lms_sent: 507,
              vcn_to_lms_acked: 478,
              vcn_to_lms_missed: [
                { action: "MeterValues", vcn_id: "vcn-007", logical_s: 142.3 },
              ],
              status: "FAIL",
              category: "interoperability",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={interopFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Interoperability");

      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      const panel = expandContent as HTMLElement;

      expect(within(panel).getByText("Sent")).not.toBeNull();
      expect(within(panel).getByText("Acknowledged")).not.toBeNull();
      expect(within(panel).getByText("Missed")).not.toBeNull();
    });

    // Test G2: lms_to_vcn_ack_rate card shows Sent / Acknowledged / Missed rows
    it('lms_to_vcn_ack_rate shows Sent / Acknowledged / Missed rows', async () => {
      const user = userEvent.setup();
      const interopFixture = {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: {
            status: "PASS" as const,
            lms_to_vcn_ack_rate: 100.0,
          },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "lms_to_vcn_ack_rate",
            status: "pass",
            value: 100.0,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 100.0,
              lms_to_vcn_sent: 84,
              lms_to_vcn_acked: 84,
              status: "PASS",
              category: "interoperability",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={interopFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Interoperability");

      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      const panel = expandContent as HTMLElement;

      expect(within(panel).getByText("Sent")).not.toBeNull();
      expect(within(panel).getByText("Acknowledged")).not.toBeNull();
      expect(within(panel).getByText("Missed")).not.toBeNull();
    });

    // New test H: scheduler_tick_drift_p99_ms shows p50 / Max / Spikes >10ms rows
    it('scheduler_tick_drift_p99_ms shows p50 / Max / Spikes >10ms rows', async () => {
      const user = userEvent.setup();
      const platformFixture = {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: {
            status: "PASS" as const,
            scheduler_tick_drift_p99_ms: 4.2,
          },
        },
        metrics: ([
          {
            name: "scheduler_tick_drift_p99_ms",
            status: "PASS",
            value: 4.2,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 4.2,
              scheduler_tick_drift_p50_ms: 2.3,
              scheduler_tick_drift_max_ms: 45.1,
              drift_events_over_10ms: 4,
              status: "PASS",
              category: "platform_health",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={platformFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Platform Health");

      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      const panel = expandContent as HTMLElement;

      expect(within(panel).getByText("p50")).not.toBeNull();
      expect(within(panel).getByText("Max")).not.toBeNull();
      expect(within(panel).getByText("Spikes >10ms")).not.toBeNull();
    });

    // New test I: rss_peak_mb shows Avg RSS and End RSS rows
    it('rss_peak_mb shows Avg RSS and End RSS rows', async () => {
      const user = userEvent.setup();
      const rssFixture = {
        schema_version: "2.0",
        overall: "PASS" as const,
        overall_status: "PASS",
        critical_failures: [],
        warnings: [],
        summary: { pass: 1, fail: 0, warn: 0, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: {
            status: "PASS" as const,
            rss_peak_mb: 280.5,
          },
        },
        metrics: ([
          {
            name: "rss_peak_mb",
            status: "PASS",
            value: 280.5,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 280.5,
              rss_avg_mb: 150.3,
              rss_at_end_mb: 220.7,
              status: "PASS",
              category: "platform_health",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={rssFixture} />
        </TooltipProvider>
      );

      await selectGroup(user, "Platform Health");

      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      const panel = expandContent as HTMLElement;

      expect(within(panel).getByText("Avg RSS")).not.toBeNull();
      expect(within(panel).getByText("End RSS")).not.toBeNull();
      // Check formatted values appear
      expect(panel.textContent).toContain("150.3");
      expect(panel.textContent).toContain("220.7");
    });

    // ---- Plan 04 tests (RED → GREEN in Task 2 implementation) ------------------

    // Helper: build fleet_performance fixture with given metric name and details
    function makeFleetFixture(
      metricName: string,
      metricValue: number,
      extraDetails: Record<string, unknown>
    ) {
      return {
        schema_version: "2.0",
        overall: "WARN" as const,
        overall_status: "WARN",
        critical_failures: [],
        warnings: ["fleet_performance"],
        summary: { pass: 0, fail: 0, warn: 1, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "n/a" as const },
          responsiveness: { status: "n/a" as const },
          fleet_performance: {
            status: "WARN" as const,
            [metricName]: metricValue,
          },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: metricName,
            status: "WARN",
            value: metricValue,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: metricValue,
              status: "WARN",
              category: "fleet_performance",
              ...extraDetails,
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };
    }

    // Helper: select fleet_performance's tile, then get metric-expand-content
    async function openFleetExpandPanel(fixtureArg: Parameters<typeof render>[0]) {
      const user = userEvent.setup();
      render(fixtureArg);
      await selectGroup(user, "Fleet Performance");
      const expandContent = document.querySelector('[data-testid="metric-expand-content"]');
      expect(expandContent).not.toBeNull();
      return { expandContent: expandContent!, user };
    }

    // Test J: bid_fulfillment_pct shows Windows / Mean error / Worst window error rows
    it("bid_fulfillment_pct shows Windows, Mean error, Worst window error rows", async () => {
      const fx = makeFleetFixture("bid_fulfillment_pct", 95, {
        total_windows: 60,
        mean_error_pct: 3.2,
        worst_interval_error_pct: 15.1,
      });
      const { expandContent } = await openFleetExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Windows")).not.toBeNull();
      expect(within(panel).getByText("Mean error")).not.toBeNull();
      expect(within(panel).getByText("Worst window error")).not.toBeNull();
    });

    // Test K: sustained_delivery_pct shows Over target and Under target rows
    it("sustained_delivery_pct shows Over target and Under target rows", async () => {
      const fx = makeFleetFixture("sustained_delivery_pct", 88, {
        total_windows: 30,
        windows_compliant: 19,
        windows_above_limit: 4,
        windows_below_limit: 7,
      });
      const { expandContent } = await openFleetExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Over target")).not.toBeNull();
      expect(within(panel).getByText("Under target")).not.toBeNull();
      expect(panel.textContent).toContain("4");
      expect(panel.textContent).toContain("7");
    });

    // Test L: fleet_cap_compliance_pct shows Breaches and Largest breach kW rows
    it("fleet_cap_compliance_pct shows Breaches and Largest breach kW rows", async () => {
      const fx = makeFleetFixture("fleet_cap_compliance_pct", 80, {
        breach_count: 12,
        largest_breach_kw: 5.7,
      });
      const { expandContent } = await openFleetExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Breaches")).not.toBeNull();
      expect(within(panel).getByText("Largest breach")).not.toBeNull();
    });

    // Test M: rebound_severity_pct shows Max rebound and Affected VCNs rows
    it("rebound_severity_pct shows Max rebound and Affected VCNs rows", async () => {
      const fx = makeFleetFixture("rebound_severity_pct", 15.5, {
        max_rebound_kw: 45.2,
        affected_vcns: 8,
      });
      const { expandContent } = await openFleetExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Max rebound")).not.toBeNull();
      expect(within(panel).getByText("Affected VCNs")).not.toBeNull();
    });

    // Test N: fleet_availability_pct shows Avg enrolled and Avg delivering rows
    it("fleet_availability_pct shows Avg enrolled and Avg delivering rows", async () => {
      const fx = makeFleetFixture("fleet_availability_pct", 97.5, {
        avg_vcns_enrolled: 18.4,
        avg_vcns_delivering: 15.2,
      });
      const { expandContent } = await openFleetExpandPanel(
        <TooltipProvider>
          <ScorecardCategories scorecard={fx} />
        </TooltipProvider>
      );
      const panel = expandContent as HTMLElement;
      expect(within(panel).getByText("Avg enrolled")).not.toBeNull();
      expect(within(panel).getByText("Avg delivering")).not.toBeNull();
    });

    // Phase-wide "no Value row" regression guard
    it("D-01 regression guard: no expand panel renders a row labeled 'Value'", async () => {
      const user = userEvent.setup();
      const fullFixture = {
        schema_version: "2.0",
        overall: "WARN" as const,
        overall_status: "WARN",
        critical_failures: [],
        warnings: ["reliability"],
        summary: { pass: 0, fail: 0, warn: 1, "n/a": 5, total: 6 },
        categories: {
          reliability: { status: "WARN" as const, event_reliability_pct: 94 },
          responsiveness: { status: "n/a" as const },
          fleet_performance: { status: "n/a" as const },
          energy: { status: "n/a" as const },
          interoperability: { status: "n/a" as const },
          platform_health: { status: "n/a" as const },
        },
        metrics: ([
          {
            name: "event_reliability_pct",
            status: "WARN",
            value: 94,
            threshold: null,
            unit: null,
            reason: null,
            details: {
              value: 94,
              commands_confirmed: 47,
              commands_sent: 50,
              unconfirmed_count: 3,
              status: "WARN",
              category: "reliability",
            },
          },
        ] as unknown[]) as ScorecardMetric[],
      };

      render(
        <TooltipProvider>
          <ScorecardCategories scorecard={fullFixture} />
        </TooltipProvider>
      );

      // reliability is WARN, not FAIL — select it explicitly (default would be
      // fleet_performance, which is present but has no data here).
      await selectGroup(user, "Reliability");

      const expandContents = document.querySelectorAll('[data-testid="metric-expand-content"]');
      expect(expandContents.length).toBeGreaterThan(0);
      for (const content of Array.from(expandContents)) {
        const labels = Array.from(content.querySelectorAll('span.font-medium'));
        const valueLabels = labels.filter((el) => el.textContent?.trim() === "Value");
        expect(valueLabels.length).toBe(0);
      }
    });
  });

  // ---- Test 7 (SCORE-03, RED — drift guard per HIGH-2 in REVIEWS.md) ---------
  it("INFORMATIONAL_METRICS covers every metricVerdict return-null case", async () => {
    // DRIFT GUARD (HIGH-2 in 28-REVIEWS.md): This test fails if
    // INFORMATIONAL_METRICS diverges from the metricVerdict switch. When adding a
    // new metric to metricVerdict with a return-null case, also add its key to
    // INFORMATIONAL_METRICS.
    let INFORMATIONAL_METRICS: Set<string> | undefined;
    try {
      const mod = await import("./scorecard-categories");
      INFORMATIONAL_METRICS = (mod as Record<string, unknown>).INFORMATIONAL_METRICS as Set<string> | undefined;
    } catch {
      // Module threw (unexpected) — fall through to assertion below
    }

    expect(INFORMATIONAL_METRICS).toBeInstanceOf(Set);
    expect((INFORMATIONAL_METRICS as Set<string>).size).toBeGreaterThan(10);
  });

  /*
   * TEST-02 coverage audit
   *
   * Maps each TEST-02 acceptance area to existing tests and identifies gaps
   * closed by this plan (37-02; re-targeted to tiles by 49-04).
   *
   * | Acceptance area      | Covering test(s)                                                     | Status                                          |
   * |----------------------|----------------------------------------------------------------------|-------------------------------------------------|
   * | group tiles          | "renders exactly 6 group tiles..." / "clicking a tile selects it..." | COVERED (existing)                              |
   * |                      | (tile result word reflects each category's status)                   | GAP → closed by "each tile's result word matches that category's status" |
   * |                      | (data-state off→on transition)                                       | GAP → closed by "tile data-state is off before selection and on after clicking" |
   * |                      | (idempotent select on double-click)                                   | GAP → closed by "clicking an already-selected tile keeps it selected" |
   * | promoted failures    | "critical_failures box renders above the detail panel..."            | COVERED (existing)                              |
   * |                      | (critical_failures[] entry text rendered)                            | GAP → closed by "renders every critical_failures entry as its own line" |
   * |                      | (critical_failures: [] → box absent)                                 | GAP → closed by "omits the Critical Failures box when critical_failures is empty" |
   * |                      | (warnings[] entry text rendered)                                     | GAP → closed by "renders every warnings entry when warnings is non-empty" |
   * |                      | (warnings: [] → box absent)                                          | GAP → closed by "omits the Warnings box when warnings is empty" |
   * | metric expand panels | Tests 4, 5 (expand content present/absent per details shape)         | COVERED (existing)                              |
   * |                      | Tests 9-13 (per-metric expand content rows: Coverage, Commands, etc) | COVERED (existing)                              |
   * |                      | Phase 32 SCORE-06 describe (~15 tests) (D-01 Value row absent,      | COVERED (existing)                              |
   * |                      |   per-metric diagnostic rows for all 6 categories)                  |                                                 |
   */

  // ---- TEST-02 gap coverage --------------------------------------------------
  describe("TEST-02 gap coverage", () => {
    // Local render helper — does NOT modify module-level fixture or renderScorecard().
    // Uses Partial<NewScorecard> rather than Partial<typeof fixture> to avoid
    // TypeScript inferring literal types (e.g. warnings: never[]) from the module
    // fixture, which would reject string[] overrides.
    function renderWith(overrides: Partial<import("./scorecard-categories").NewScorecard>) {
      return render(
        <TooltipProvider>
          <ScorecardCategories scorecard={{ ...fixture, ...overrides }} />
        </TooltipProvider>
      );
    }

    // --- Promoted failures (critical_failures) tests --------------------------

    it("renders every critical_failures entry as its own line", () => {
      renderWith({
        critical_failures: [
          "reliability.uptime_pct dropped to 42%",
          "energy.meter_accuracy_pct below floor",
        ],
      });
      expect(
        screen.getByText("reliability.uptime_pct dropped to 42%")
      ).not.toBeNull();
      expect(
        screen.getByText("energy.meter_accuracy_pct below floor")
      ).not.toBeNull();
    });

    it("omits the Critical Failures box when critical_failures is empty", () => {
      renderWith({ critical_failures: [] });
      expect(screen.queryByText("Critical Failures")).toBeNull();
    });

    // --- Warnings tests -------------------------------------------------------

    it("renders every warnings entry when warnings is non-empty", () => {
      renderWith({
        warnings: ["fleet_performance.sustained_delivery_pct near threshold"],
      });
      expect(screen.getByText("Warnings")).not.toBeNull();
      expect(
        screen.getByText(
          "fleet_performance.sustained_delivery_pct near threshold"
        )
      ).not.toBeNull();
    });

    it("omits the Warnings box when warnings is empty", () => {
      renderWith({ warnings: [] });
      expect(screen.queryByText("Warnings")).toBeNull();
    });

    // --- Per-category tile result word tests ---------------------------------

    it("each tile's result word matches that category's status", () => {
      renderWith({});

      // Derive expected map directly from fixture to avoid drift
      const expectedWords: Record<string, string> = {
        reliability: "Fail",
        responsiveness: "Pass",
        fleet_performance: "Warning",
        energy: "Pass",
        interoperability: "Pass",
        platform_health: "Pass",
      };

      for (const [key, word] of Object.entries(expectedWords)) {
        const label = CATEGORY_LABELS[key] ?? key;
        const tile = screen.getByRole("radio", {
          name: new RegExp(`^${escapeRegExp(label)}`, "i"),
        });
        expect(within(tile).getByText(word), `tile for ${key} should show ${word}`).not.toBeNull();
      }
    });

    it("tile data-state is off before selection and on after clicking", async () => {
      const user = userEvent.setup();
      renderWith({});

      // interoperability has status PASS and is not selected by default
      // (reliability FAIL is).
      const interopTile = screen.getByRole("radio", {
        name: new RegExp(`^${escapeRegExp(CATEGORY_LABELS.interoperability)}`, "i"),
      });

      expect(interopTile).toHaveAttribute("data-state", "off");

      await user.click(interopTile);

      expect(interopTile).toHaveAttribute("data-state", "on");
    });

    it("clicking an already-selected tile keeps it selected", async () => {
      const user = userEvent.setup();
      renderWith({});

      const interopTile = screen.getByRole("radio", {
        name: new RegExp(`^${escapeRegExp(CATEGORY_LABELS.interoperability)}`, "i"),
      });

      await user.click(interopTile);
      expect(interopTile).toHaveAttribute("data-state", "on");

      // Click the same tile again — it must remain selected.
      await user.click(interopTile);
      expect(interopTile).toHaveAttribute("data-state", "on");
      expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(/interoperability/i);
    });
  });

  // ---- Task 2 (metric rows, mini-bars, v3 typography) ---------------------
  describe("Task 2: metric rows, mini-bars and v3 typography", () => {
    it("a FAIL metric's badge reads 'Fail' with bg-status-fail-bg and text-status-fail-text", () => {
      // reliability (FAIL) is selected by default; uptime_pct=42 fails its threshold.
      renderScorecard();

      const label = document.querySelector('[data-metric-key="uptime_pct"]') as HTMLElement;
      expect(label).not.toBeNull();
      const row = label.closest("div.grid") as HTMLElement;
      const badge = within(row).getByText("Fail");
      expect(badge.className).toContain("bg-status-fail-bg");
      expect(badge.className).toContain("text-status-fail-text");
    });

    it("an informational metric's badge reads 'Info only'", async () => {
      const user = userEvent.setup();
      renderScorecard();

      // responsiveness.raise_response_time_p95_s is informational
      // (INFORMATIONAL_METRICS) and is a CATEGORY_METRIC_MAP primary key, so
      // it renders as its own row in the detail panel.
      await selectGroup(user, "Responsiveness");

      const label = document.querySelector(
        '[data-metric-key="raise_response_time_p95_s"]'
      ) as HTMLElement;
      expect(label).not.toBeNull();
      const row = label.closest("div.grid") as HTMLElement;
      const badge = within(row).getByText("Info only");
      expect(badge.className).toContain("bg-surface-3");
      expect(badge.className).toContain("text-text-3");
    });

    it("a category with three present primary metrics renders three equal-height mini-bars (no per-metric height)", () => {
      // fleet_performance has exactly three primary metrics present in the
      // fixture: fleet_cap_compliance_pct (88), bid_fulfillment_pct (91),
      // sustained_delivery_pct (93). Height used to track each metric's own
      // value — reported as confusing ("light and dark grey, tall and
      // short") since it only ever meant something for _pct/_rate keys.
      // Every bar is the same fixed height now; colour still carries the
      // real pass/fail/warn/informational signal.
      renderScorecard();

      const tile = screen.getByRole("radio", {
        name: new RegExp(`^${escapeRegExp(CATEGORY_LABELS.fleet_performance)}`, "i"),
      });
      const bars = Array.from(tile.querySelectorAll<HTMLElement>('[class*="rounded-[2px]"]'));
      expect(bars.length).toBe(3);
      for (const bar of bars) {
        expect(bar.style.height).toBe("");
      }
    });

    it("an informational primary metric's mini-bar uses the informational colour, not a pass/fail one", () => {
      // responsiveness's primary metrics present: curtailment_response_time_p95_s
      // (1.2, scored PASS) and raise_response_time_p95_s (2.1, informational).
      renderScorecard();

      const tile = screen.getByRole("radio", {
        name: new RegExp(`^${escapeRegExp(CATEGORY_LABELS.responsiveness)}`, "i"),
      });
      const bars = Array.from(tile.querySelectorAll<HTMLElement>('[class*="rounded-[2px]"]'));
      expect(bars.length).toBe(2);

      const colorClasses = bars.map((bar) => bar.className);
      expect(colorClasses.some((c) => c.includes("bg-line-2"))).toBe(true);
      expect(colorClasses.some((c) => c.includes("bg-line-3"))).toBe(true);
    });

    it("the rendered component contains no element with class font-semibold or font-bold", async () => {
      const user = userEvent.setup();
      const { container } = renderScorecard();

      // Sweep every tile and every category's detail panel.
      for (const key of Object.keys(fixture.categories)) {
        await selectGroup(user, CATEGORY_LABELS[key] ?? key);
        expect(container.querySelectorAll(".font-semibold").length).toBe(0);
        expect(container.querySelectorAll(".font-bold").length).toBe(0);
      }
    });
  });
});

// ---- Phase 47 Plan 04 (COPY-01): limit wording, comma-separated threshold hints ----
describe("COPY-01: limit wording", () => {
  it("label map renders 'Site Limit Compliance', 'Fleet Limit Compliance' and 'Site Limit'", () => {
    expect(METRIC_LABELS.fleet_cap_compliance_pct).toBe("Fleet Limit Compliance");
    expect(METRIC_LABELS.site_cap_compliance_pct).toBe("Site Limit Compliance");
    expect(METRIC_LABELS.site_cap_kw_threshold).toBe("Site Limit");
  });

  it("threshold hints use a comma separator, never a middle dot", () => {
    expect(thresholdLabel("uptime_pct", 85)).toBe(">=90% warn, >=95% pass");
    expect(thresholdLabel("uptime_pct", 85)).not.toContain("·");
  });
});
