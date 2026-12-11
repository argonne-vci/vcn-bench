// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * F140 — the run-detail AI Analysis tab must not present a requested site cap as one the fleet
 * was actually held to.
 *
 * F138 fixed the artifact and the LLM prompt; this screen was the remaining surface making the
 * same claim to a human. These tests render the real tab against a mocked `/ai-summary`
 * response and assert on rendered text, not on props.
 *
 * NOT ASSERTED HERE: the chart's cap ReferenceLine label and legend. Recharts' ResponsiveContainer
 * measures to 0x0 under jsdom and renders nothing, so any assertion on those strings would pass
 * or fail for reasons unrelated to the code. They are covered by reading `siteLimitLabel`, which
 * is derived from the same `isCapUnverified` call the assertions below do exercise.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { AiAnalysisTab } from "./AiAnalysisTab";

type Provenance = {
  source: "site_limit_schedule" | "scenario_declared" | "none";
  injection: "applied" | "failed" | "not_attempted" | "unknown";
  verified: boolean;
};

/**
 * A summary shaped like a real one from a dynamic site-limit run: two schedule steps, fleet
 * never over either cap. Pre-F140 this rendered "not exceeded" and a green "(compliant)".
 */
function makeSummary(capProvenance: Provenance | undefined) {
  return {
    run_id: "run-f140",
    scenario_name: "dr_event",
    scenario_description: null,
    duration_s: 120,
    vcns_total: 4,
    cap_kw: 25,
    ...(capProvenance ? { cap_provenance: capProvenance } : {}),
    peak_kw: 18,
    over_cap_pct: 0,
    first_setpoint_s: 5,
    fleet_exceeded_cap_s: null,
    fleet_response_lag_s: null,
    total_setpoints: 8,
    vcns_curtailed: 4,
    vcns_curtailed_at_cap: 4,
    vcns_curtailed_60s: 4,
    vcns_curtailed_120s: 4,
    vcns_curtailed_300s: 4,
    compliance_pct: 100,
    response_lag_median_s: 1,
    response_lag_p90_s: 2,
    response_lag_p99_s: 2,
    response_lag_max_s: 3,
    fleet_timeline: [{ rel_s: 0, total_kw: 18, active_vcns: 4, active_cap_kw: 25 }],
    setpoint_dist: [{ kw: 6, count: 8 }],
    scenario_timeline: {
      enroll_window_s: null,
      start_window_s: null,
      stop_window_s: null,
      vcn_count: 4,
      peak_uncurtailed_kw: null,
      oversubscription: null,
      meter_values_interval_s: null,
      site_limit_schedule: [{ offset_s: 0, kw: 25 }, { offset_s: 60, kw: 100 }],
    },
    phase_actuals: null,
    window_violations: [
      { label: "+0–60s", cap_kw: 25, total_buckets: 2, over_cap_buckets: 0, over_cap_pct: 0, avg_kw: 18, peak_kw: 18, peak_excess_pct: 0 },
      { label: "+60–120s", cap_kw: 100, total_buckets: 2, over_cap_buckets: 0, over_cap_pct: 0, avg_kw: 10, peak_kw: 12, peak_excess_pct: 0 },
    ],
  };
}

function mockFetch(summary: unknown) {
  return vi.fn(async (url: string) => {
    if (String(url).includes("/ai-summary")) {
      return { ok: true, json: async () => summary } as unknown as Response;
    }
    // The tab auto-fires one /ai-chat request on mount; make it fail cleanly and quietly.
    return { ok: false, body: null, statusText: "disabled in test", json: async () => ({}) } as unknown as Response;
  });
}

async function renderWith(prov: Provenance | undefined) {
  globalThis.fetch = mockFetch(makeSummary(prov)) as unknown as typeof fetch;
  render(<AiAnalysisTab runId="run-f140" />);
  await waitFor(() => expect(screen.getByText(/Fleet size/)).toBeTruthy());
}

beforeEach(() => {
  // Recharts reads element geometry; jsdom reports zeros, which is fine — see file header.
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** COPY-01 — neither "cap(s)"/"capped" nor "setpoint(s)" may appear anywhere on this screen. */
function expectNoBannedWords() {
  const text = document.body.textContent ?? "";
  expect(text).not.toMatch(/\bcaps?\b/i);
  expect(text).not.toMatch(/\bsetpoints?\b/i);
}

describe("F140: AiAnalysisTab unverified-limit labelling", () => {
  it("shows no warning and keeps the compliance verdict when the limit was verified", async () => {
    await renderWith({ source: "site_limit_schedule", injection: "applied", verified: true });

    expect(screen.queryByTestId("unverified-cap-banner")).toBeNull();
    // POSITIVE assertions — these are what the other tests assert the ABSENCE of, so without
    // them here those negatives could pass on a screen that renders nothing at all.
    expect(screen.getByText(/Per-Window Compliance/)).toBeTruthy();
    expect(screen.getAllByText(/\(compliant\)/).length).toBe(2);
    expect(screen.getByText("Site limit:")).toBeTruthy();
    expect(screen.getByText(/, not exceeded/)).toBeTruthy();
    expect(screen.queryByText(/requested/i)).toBeNull();
    expectNoBannedWords();
  });

  it("warns and relabels every limit as requested when injection failed", async () => {
    await renderWith({ source: "site_limit_schedule", injection: "failed", verified: false });

    const banner = screen.getByTestId("unverified-cap-banner");
    expect(banner.textContent).toContain("Unverified site limit");
    expect(banner.textContent).toContain("compliance cannot be established");
    expect(banner.textContent).toContain("failed to reach the dispatch service");

    expect(screen.getByText("Site limit (requested):")).toBeTruthy();
    expect(screen.getByText(/not confirmed applied/)).toBeTruthy();
    expect(screen.getByText("Limit (requested)")).toBeTruthy();
    expect(screen.getByText(/Per-Window Demand vs Requested Limit/)).toBeTruthy();
    expect(screen.getAllByText(/over requested limit/).length).toBeGreaterThan(0);
    // The green compliance verdict is gone everywhere.
    expect(screen.queryByText(/\(compliant\)/)).toBeNull();
    expect(screen.queryByText(/, not exceeded/)).toBeNull();
    expectNoBannedWords();
  });

  it("treats a summary with no cap_provenance as unverified (pre-F138 cache)", async () => {
    await renderWith(undefined);

    const banner = screen.getByTestId("unverified-cap-banner");
    expect(banner.textContent).toContain("Unverified site limit");
    expect(banner.textContent).toContain("not recorded whether this limit was ever dispatched to the CSMS");
    expect(screen.queryByText(/\(compliant\)/)).toBeNull();
    expectNoBannedWords();
  });

  it("never treats a scenario-declared limit as verified, even when something was injected", async () => {
    await renderWith({ source: "scenario_declared", injection: "applied", verified: false });

    const banner = screen.getByTestId("unverified-cap-banner");
    expect(banner.textContent).toContain("Unverified site limit");
    expect(banner.textContent).toContain("Nothing dispatches it to the CSMS");
    expectNoBannedWords();
  });
});
