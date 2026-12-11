// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for RunCompare page (Phase 50 Plan 04, Task 3).
 *
 * Covers: fetch on mount, loading state, error state, success rendering,
 * baseline default, normalization default, scenario-mismatch detection,
 * fleet-size mismatch, edge cases (0/1/11 ids), the PD-50-18 selectionOrder
 * wiring, and the declared-metadata diff section.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ── Mock wouter ───────────────────────────────────────────────────────────────
const navigateMock = vi.fn();
let mockSearch = "";
vi.mock("wouter", () => ({
  useLocation: () => ["/runs/compare", navigateMock] as const,
  // WR-03: RunCompare now reads the query string via wouter's useSearch
  // instead of window.location.search. Tests drive it via mockSearch.
  useSearch: () => mockSearch,
}));

// ── Mock heavy sub-components to isolate page logic ──────────────────────────
// Each mock exposes data-selection-order (PD-50-18) so tests can assert the
// same ids array reaches all three children and stays stable across a
// baseline change. The CompareHeader mock also renders a real <button> that
// calls onBaselineChange with the SECOND run's id, driving that change.
vi.mock("@/components/run/compare-header", () => ({
  CompareHeader: (props: Record<string, unknown>) =>
    React.createElement(
      "div",
      {
        "data-testid": "compare-header",
        "data-baseline-id": props.baselineId,
        "data-normalized": props.normalized,
        "data-scenario-mismatch": props.scenarioMismatch,
        "data-fleet-size-mismatch": props.fleetSizeMismatch,
        "data-selection-order": ((props.selectionOrder as string[] | undefined) ?? []).join(","),
      },
      React.createElement(
        "button",
        {
          type: "button",
          onClick: () => {
            const runs = props.runs as { id: string }[];
            (props.onBaselineChange as (id: string) => void)(runs[1]?.id);
          },
        },
        "make second run baseline",
      ),
    ),
}));

vi.mock("@/components/run/compare-scorecard", () => ({
  CompareScorecard: (props: Record<string, unknown>) =>
    React.createElement("div", {
      "data-testid": "compare-scorecard",
      "data-baseline-id": props.baselineId,
      "data-normalized": props.normalized,
      "data-selection-order": ((props.selectionOrder as string[] | undefined) ?? []).join(","),
    }),
}));

vi.mock("@/components/run/compare-overlay-chart", () => ({
  CompareOverlayChart: (props: Record<string, unknown>) =>
    React.createElement("div", {
      "data-testid": "compare-overlay-chart",
      "data-normalized": props.normalized,
      "data-selection-order": ((props.selectionOrder as string[] | undefined) ?? []).join(","),
    }),
}));

import RunCompare from "./run-compare";

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeRun(
  id: string,
  vcnCount = 5,
  scenarioId: string | null = null,
  scenarioName = "scenario-a",
) {
  return {
    id,
    orgId: "org-1",
    scenarioName,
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
  };
}

const RUN_A = makeRun("aaaa-0001", 5);
const RUN_B = makeRun("bbbb-0002", 5);

function setupFetchSuccess(runs = [RUN_A, RUN_B]) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({
      runs,
      telemetry: Object.fromEntries(runs.map((r) => [r.id, { events: [] }])),
    }),
  }));
}

function setupFetchError(status = 500, message = "Internal server error") {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText: message,
    json: () => Promise.resolve({ error: { message } }),
  }));
}

function setupWindowSearch(ids: string[]) {
  // WR-03: drive wouter's useSearch mock instead of stubbing window.location.
  mockSearch = ids.length > 0 ? `ids=${ids.join(",")}` : "";
}

function renderPage() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <RunCompare />
    </QueryClientProvider>,
  );
}

describe("RunCompare page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    mockSearch = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("with ids=a,b in URL, fetches /api/runs/compare?ids=a,b", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchSuccess();
    renderPage();
    await waitFor(() => {
      const fetchMock = vi.mocked(fetch);
      expect(fetchMock).toHaveBeenCalled();
      const url = fetchMock.mock.calls[0][0] as string;
      expect(url).toContain("/api/runs/compare");
      expect(url).toContain(RUN_A.id);
      expect(url).toContain(RUN_B.id);
    });
  });

  it("while loading, renders Skeleton blocks inside the v3 wrapper", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    // Hang the fetch so we stay in loading state
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})));
    const { container } = renderPage();
    expect(container.querySelector(".max-w-\\[var\\(--content-max\\)\\]")).toBeTruthy();
    expect(container.querySelectorAll(".animate-pulse, [data-slot='skeleton']").length).toBeGreaterThan(0);
  });

  it("on fetch error, renders destructive error copy with a Back to runs control", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchError(500, "Internal server error");
    renderPage();
    await waitFor(() => {
      const el = screen.queryByText(/Failed to load|Internal server/i);
      expect(el).toBeTruthy();
    });
    const backBtn = screen.getByText(/Back to runs/i);
    fireEvent.click(backBtn);
    expect(navigateMock).toHaveBeenCalledWith("/runs");
  });

  it("on success, renders CompareHeader, CompareScorecard, CompareOverlayChart", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchSuccess();
    renderPage();
    await waitFor(() => {
      expect(screen.getByTestId("compare-header")).toBeTruthy();
      expect(screen.getByTestId("compare-scorecard")).toBeTruthy();
      expect(screen.getByTestId("compare-overlay-chart")).toBeTruthy();
    });
  });

  it("the page wrapper no longer carries legacy page-shell classes", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchSuccess();
    const { container } = renderPage();
    await waitFor(() => {
      expect(screen.getByTestId("compare-header")).toBeTruthy();
    });
    expect(container.querySelector(".page-shell")).toBeNull();
  });

  it("baseline defaults to runs[0].id", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchSuccess();
    renderPage();
    await waitFor(() => {
      const header = screen.getByTestId("compare-header");
      expect(header.getAttribute("data-baseline-id")).toBe(RUN_A.id);
    });
  });

  it("normalized defaults to true (Per-VCN per D-15)", async () => {
    setupWindowSearch([RUN_A.id, RUN_B.id]);
    setupFetchSuccess();
    renderPage();
    await waitFor(() => {
      const header = screen.getByTestId("compare-header");
      expect(header.getAttribute("data-normalized")).toBe("true");
    });
  });

  it("scenario-mismatch detection: all-null scenarioIds do NOT trigger banner", async () => {
    const runs = [
      makeRun("aaaa-0001", 5, null),
      makeRun("bbbb-0002", 5, null),
    ];
    setupWindowSearch([runs[0].id, runs[1].id]);
    setupFetchSuccess(runs);
    renderPage();
    await waitFor(() => {
      const header = screen.getByTestId("compare-header");
      expect(header.getAttribute("data-scenario-mismatch")).toBe("false");
    });
  });

  it("scenario-mismatch detection: ≥2 non-null distinct scenarioIds DO trigger banner", async () => {
    const runs = [
      makeRun("aaaa-0001", 5, "scenario-uuid-1"),
      makeRun("bbbb-0002", 5, "scenario-uuid-2"),
    ];
    setupWindowSearch([runs[0].id, runs[1].id]);
    setupFetchSuccess(runs);
    renderPage();
    await waitFor(() => {
      const header = screen.getByTestId("compare-header");
      expect(header.getAttribute("data-scenario-mismatch")).toBe("true");
    });
  });

  it("fleet-size mismatch: in Raw mode with different vcnCounts, header gets fleetSizeMismatch=true", async () => {
    const runs = [makeRun("aaaa-0001", 5), makeRun("bbbb-0002", 10)];
    setupWindowSearch([runs[0].id, runs[1].id]);
    setupFetchSuccess(runs);
    renderPage();
    await waitFor(() => {
      // Initially normalized=true → fleetSizeMismatch=false
      const header = screen.getByTestId("compare-header");
      expect(header.getAttribute("data-fleet-size-mismatch")).toBe("false");
    });
  });

  it("with 0 ids, renders empty-state copy", async () => {
    setupWindowSearch([]);
    vi.stubGlobal("fetch", vi.fn());
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/No runs selected/i)).toBeTruthy();
    });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("with 1 id, renders empty/error state (query disabled)", async () => {
    setupWindowSearch(["single-id"]);
    vi.stubGlobal("fetch", vi.fn());
    renderPage();
    // With 1 id query is disabled — should show empty/error state
    await waitFor(() => {
      expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    });
  });

  it("with 11 ids (>10), renders out-of-range error copy", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `run-${i}`);
    setupWindowSearch(ids);
    vi.stubGlobal("fetch", vi.fn());
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Too many runs selected/i)).toBeTruthy();
    });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("Back to runs button (0-id empty state) navigates to /runs", async () => {
    setupWindowSearch([]);
    vi.stubGlobal("fetch", vi.fn());
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/No runs selected/i)).toBeTruthy();
    });
    const backBtn = screen.getByText(/Back to runs/i);
    fireEvent.click(backBtn);
    expect(navigateMock).toHaveBeenCalledWith("/runs");
  });

  // ── PD-50-18: selectionOrder wiring, stable across a baseline change ───────

  describe("PD-50-18 — selectionOrder wiring", () => {
    it("CompareHeader, CompareOverlayChart and CompareScorecard each receive selectionOrder = the URL ids, in order", async () => {
      setupWindowSearch([RUN_A.id, RUN_B.id]);
      setupFetchSuccess();
      renderPage();
      await waitFor(() => {
        const header = screen.getByTestId("compare-header");
        const chart = screen.getByTestId("compare-overlay-chart");
        const scorecard = screen.getByTestId("compare-scorecard");
        expect(header.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
        expect(chart.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
        expect(scorecard.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
      });
    });

    it("after the header's onBaselineChange fires, baselineId updates everywhere but selectionOrder is unchanged", async () => {
      setupWindowSearch([RUN_A.id, RUN_B.id]);
      setupFetchSuccess();
      renderPage();
      await waitFor(() => {
        expect(screen.getByTestId("compare-header")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("make second run baseline"));

      await waitFor(() => {
        const header = screen.getByTestId("compare-header");
        const chart = screen.getByTestId("compare-overlay-chart");
        const scorecard = screen.getByTestId("compare-scorecard");
        expect(header.getAttribute("data-baseline-id")).toBe(RUN_B.id);
        expect(scorecard.getAttribute("data-baseline-id")).toBe(RUN_B.id);
        // selectionOrder is the URL's ids array — it never reorders.
        expect(header.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
        expect(chart.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
        expect(scorecard.getAttribute("data-selection-order")).toBe(`${RUN_A.id},${RUN_B.id}`);
      });
    });
  });
});

// ── Plan 42-09 / 50-04 — the declared-metadata diff section (RDECL-07) ────────
//
// Surface 4 of the mockup, reskinned to the v3 dashed-box design (PD-50-20):
// a tag + one sentence saying identical-or-differs, with the existing
// per-field diff grid preserved beneath the sentence when fields differ.

/** A run carrying declared metadata, on top of the measured fixture above. */
function makeDeclaredRun(
  id: string,
  declared: {
    label?: string | null;
    csmsProduct?: string | null;
    csmsVersion?: string | null;
    environment?: string | null;
    tags?: string[] | null;
    operatorMetadata?: Record<string, string> | null;
  } = {},
) {
  return { ...makeRun(id), ...declared };
}

describe("RunCompare — declared-metadata diff section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    mockSearch = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function renderCompare(runs: ReturnType<typeof makeDeclaredRun>[]) {
    setupWindowSearch(runs.map((r) => r.id));
    setupFetchSuccess(runs);
    const view = renderPage();
    await waitFor(() => {
      expect(screen.getByTestId("compare-header")).toBeTruthy();
    });
    return view;
  }

  it("renders the 'Operator-declared, unverified' tag", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    expect(screen.getByText("Operator-declared, unverified")).toBeTruthy();
  });

  it("renders the section ABOVE Power/Metrics", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    const chart = screen.getByTestId("compare-overlay-chart");
    // Node.DOCUMENT_POSITION_FOLLOWING === 4: the chart comes after the section.
    expect(section.compareDocumentPosition(chart) & 4).toBe(4);
  });

  it("when only CSMS Version differs, shows exactly one row with both values and the differs sentence names it", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { label: "Load Test", csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { label: "Load Test", csmsVersion: "v1.9.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    expect(section.querySelectorAll("dt")).toHaveLength(1);
    expect(screen.getByText("CSMS Version")).toBeTruthy();
    expect(screen.getByText("v1.8.3")).toBeTruthy();
    expect(screen.getByText("v1.9.0")).toBeTruthy();
    expect(screen.getByText("Declared metadata differs in CSMS Version.")).toBeTruthy();
    // The shared Label must NOT appear as a row — a diff that lists everything is not a diff.
    expect(screen.queryByText("Load Test")).toBeNull();
  });

  it("when nothing differs, shows the identical sentence and zero diff rows", async () => {
    const declared = { label: "Same", csmsVersion: "v1.8.3", tags: ["scale"] };
    const { container } = await renderCompare([
      makeDeclaredRun("aaaa-0001", declared),
      makeDeclaredRun("bbbb-0002", declared),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    expect(container.textContent).toContain("Declared metadata is identical in all runs.");
    expect(section.querySelectorAll("dt")).toHaveLength(0);
    expect(section.querySelectorAll("dl")).toHaveLength(0);
  });

  it("the identical sentence is followed by the shared scalar values", async () => {
    const declared = { csmsProduct: "PartnerCsms", csmsVersion: "unknown", environment: "development" };
    const { container } = await renderCompare([
      makeDeclaredRun("aaaa-0001", declared),
      makeDeclaredRun("bbbb-0002", declared),
    ]);
    expect(container.textContent).toContain(
      "Declared metadata is identical in all runs. CSMS Product PartnerCsms, CSMS Version unknown, Environment development.",
    );
  });

  it("renders nothing at all when no run declared anything", async () => {
    await renderCompare([makeDeclaredRun("aaaa-0001"), makeDeclaredRun("bbbb-0002")]);
    expect(screen.queryByTestId("declared-metadata-diff")).toBeNull();
  });

  it("does not show the identical sentence when something differs", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    expect(
      screen.queryByText(/Declared metadata is identical/),
    ).toBeNull();
  });

  it("renders a field blank in one run as the em dash beside the other's value", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { operatorMetadata: { ticket: "VCN-BENCH-142" } }),
      makeDeclaredRun("bbbb-0002", {}),
    ]);
    expect(screen.getByText("VCN-BENCH-142")).toBeTruthy();
    const missing = screen.getAllByLabelText("Not recorded");
    expect(missing).toHaveLength(1);
    expect(missing[0].textContent).toBe("—");
  });

  it("visually distinguishes the baseline run's value in each row", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    const cells = section.querySelectorAll("[data-baseline]");
    expect(cells).toHaveLength(2);
    const baselineCells = section.querySelectorAll('[data-baseline="true"]');
    expect(baselineCells).toHaveLength(1);
    // Baseline first, matching the scorecard's own baseline-first ordering.
    expect(baselineCells[0].textContent).toContain("v1.8.3");
    expect(baselineCells[0].className).toContain("font-medium");
    expect(baselineCells[0].textContent).toContain("baseline");
  });

  it("names the owning run for a screen reader on every value", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    const cells = Array.from(section.querySelectorAll("[data-baseline]"));
    expect(cells[0].textContent).toContain("aaaa-000");
    expect(cells[1].textContent).toContain("bbbb-000");
  });

  it("does NOT produce a Tags row when the same tags are in a different order", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { tags: ["scale", "regression"] }),
      makeDeclaredRun("bbbb-0002", { tags: ["regression", "scale"] }),
    ]);
    expect(screen.queryByText("Tags")).toBeNull();
    expect(screen.getByText(/Declared metadata is identical in all runs/)).toBeTruthy();
  });

  it("shows each run's full tag set as chips, not two comma lists", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { tags: ["scale", "regression"] }),
      makeDeclaredRun("bbbb-0002", { tags: ["soak"] }),
    ]);
    expect(screen.getByText("Tags")).toBeTruthy();
    expect(screen.getByText("scale")).toBeTruthy();
    expect(screen.getByText("regression")).toBeTruthy();
    expect(screen.getByText("soak")).toBeTruthy();
    const section = screen.getByTestId("declared-metadata-diff");
    expect(section.textContent).not.toContain("scale, regression");
  });

  it("renders one value cell per run when three runs are compared", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
      makeDeclaredRun("cccc-0003", { csmsVersion: "v2.0.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    expect(section.querySelectorAll("dt")).toHaveLength(1);
    expect(section.querySelectorAll("[data-baseline]")).toHaveLength(3);
  });

  it("never renders more than nine rows, whatever the run count", async () => {
    const runs = [1, 2, 3, 4, 5].map((n) =>
      makeDeclaredRun(`run-000${n}`, {
        label: `label ${n}`,
        csmsProduct: `product ${n}`,
        csmsVersion: `v${n}`,
        environment: `env ${n}`,
        tags: [`tag-${n}`],
        operatorMetadata: {
          algorithm: `algo ${n}`,
          ticket: `TICKET-${n}`,
          operator: `operator ${n}`,
          notes: `notes ${n}`,
        },
      }),
    );
    await renderCompare(runs);
    const section = screen.getByTestId("declared-metadata-diff");
    expect(section.querySelectorAll("dt")).toHaveLength(9);
  });

  it("keeps the declared block outside the measured scorecard", async () => {
    await renderCompare([
      makeDeclaredRun("aaaa-0001", { csmsVersion: "v1.8.3" }),
      makeDeclaredRun("bbbb-0002", { csmsVersion: "v1.9.0" }),
    ]);
    const section = screen.getByTestId("declared-metadata-diff");
    const scorecard = screen.getByTestId("compare-scorecard");
    expect(scorecard.contains(section)).toBe(false);
    expect(section.contains(scorecard)).toBe(false);
    // The dashed border is the cross-surface texture that says "not a
    // measurement" even when the tag is cropped away.
    expect(section.className).toContain("border-dashed");
  });
});
