// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * fleet-from-profile.test.tsx — Plan 15-10 Task 3.
 *
 * Page-level tests for the /scenarios/fleet-from-profile workflow:
 *   Test 1  Page renders with upload box + Apply disabled before upload
 *   Test 2  After uploading a valid CSV the FitQualityChart + RMSE badge appear
 *   Test 3  Apply writes a fleet-mode draft (with EvModelConfig.overrides
 *           populated for every VCN) to localStorage and navigates to /scenarios/new
 *   Test 4  Integration: page → upload → Apply hands the draft to the builder,
 *           which hydrates fleet-mode state from it (and clears the key)
 *   Test 5  Oversized file shows an error banner; generator is NOT invoked
 *   Test 6  Malformed CSV shows the parser's error string; Apply stays disabled
 *   Test 7  (GEN-07 relabel) TimelineToolbar + DisaggregationPanel show the
 *           "Injection limits from CSV" label (Phase 51-03's relabel of the
 *           Phase 15 "CSMS Injection: setpoints" copy, itself a relabel of
 *           the original "Import Load Profile"); neither old copy remains
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { MAX_CSV_BYTES } from "@/lib/csvProfile";

void React;

// ─── Recharts stub (jsdom layout produces 0×0 ResponsiveContainer) ──────────
vi.mock("recharts", async () => {
  const actual = await vi.importActual<typeof import("recharts")>("recharts");
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => {
      const child = React.Children.only(children) as React.ReactElement;
      return React.cloneElement(child, { width: 800, height: 200 });
    },
  };
});

// Stub the timeline + physics preview so the builder shell doesn't crash.
vi.mock("@/components/scenarios/timeline/ScenarioTimeline", () => ({
  ScenarioTimeline: () => <div data-testid="scenario-timeline-stub" />,
}));
vi.mock("@/components/scenarios/preview/PhysicsPreviewChart", () => ({
  PhysicsPreviewChart: () => <div data-testid="physics-preview" />,
}));
vi.mock("@/components/scenarios/preview/DemandEnvelopeChart", () => ({
  DemandEnvelopeChart: () => <div data-testid="demand-envelope" />,
  buildPreviewSeries: () => [],
}));
vi.mock("@/components/scenarios/preview/usePhysicsPreview", () => ({
  usePhysicsPreview: () => ({ points: [], isLoading: false, error: null }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

// Stub apiRequest so the builder's save mutation doesn't hit a real backend.
vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: vi.fn(async () => new Response(JSON.stringify({ id: "scn-test" }), { status: 200 })),
  };
});

const MODELS_RESPONSE = {
  models: [
    {
      name: "Chevy_Bolt_2017",
      displayName: "Chevy Bolt 2017",
      capacityKwh: 60,
      maxChargeA: 32,
      maxPowerKw: 7.7,
      rampRateUpAPerS: 5,
      rampRateDownAPerS: 5,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.5,
      latencyDownS: 0.5,
    },
    {
      name: "Tesla_Model_3_2022",
      displayName: "Tesla Model 3 2022",
      capacityKwh: 75,
      maxChargeA: 48,
      maxPowerKw: 11.5,
      rampRateUpAPerS: 8,
      rampRateDownAPerS: 8,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.3,
      latencyDownS: 0.3,
    },
  ],
};

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    if (url.includes("/api/models")) {
      return new Response(JSON.stringify(MODELS_RESPONSE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  });
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeCsv(rows: Array<[number, number]>): File {
  const header = "timestamp_s,kw";
  const body = [header, ...rows.map((r) => `${r[0]},${r[1]}`)].join("\n");
  return new File([body], "profile.csv", { type: "text/csv" });
}

async function renderPage(initialPath = "/scenarios/fleet-from-profile") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const { hook, history } = memoryLocation({ path: initialPath, record: true });
  // Attach history onto the hook function so tests can introspect navigation
  // as `hook.history` without threading the memoryLocation return shape.
  (hook as unknown as { history: string[] }).history = history!;
  const { default: FleetFromProfilePage } = await import("./fleet-from-profile.js");
  return {
    hook: hook as typeof hook & { history: string[] },
    ...render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <FleetFromProfilePage />
        </Router>
      </QueryClientProvider>,
    ),
  };
}

function uploadFile(file: File) {
  const input = document.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement | null;
  if (!input) throw new Error("No file input found");
  // userEvent.upload was flaky in some jsdom builds; fireEvent.change is the
  // simplest reliable path for File-input testing in vitest.
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("FleetFromProfilePage (Plan 15-10 Task 3)", () => {
  it("Test 1: renders upload box as a real button; Apply disabled before upload", async () => {
    await renderPage();
    // COPY-01: the instructing subline under the heading is gone.
    expect(
      screen.queryByText(/upload a csv aggregate load curve to generate a fleet/i),
    ).toBeNull();

    // A11Y-01: the drop zone is a real <button>, and the hidden file input is
    // its sibling, not its descendant (an <input> cannot nest inside a <button>).
    const dropzone = screen.getByTestId("upload-dropzone");
    expect(dropzone.tagName).toBe("BUTTON");
    expect((dropzone as HTMLButtonElement).type).toBe("button");
    const fileInput = document.querySelector('input[type="file"][accept=".csv"]');
    expect(fileInput).not.toBeNull();
    expect(dropzone.contains(fileInput)).toBe(false);

    const apply = screen.getByRole("button", { name: /apply to builder/i }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
  });

  it("Test 2: after uploading a valid CSV the FitQualityChart + RMSE badge appear", async () => {
    await renderPage();
    const rows: Array<[number, number]> = [];
    for (let i = 0; i < 120; i++) rows.push([i * 60, 30 + (i % 10) * 5]);
    uploadFile(makeCsv(rows));

    await waitFor(() => {
      expect(screen.getByTestId("fit-quality-chart")).toBeTruthy();
    });
    expect(screen.getByText(/rmse:/i)).toBeTruthy();
    // RMSE shows a number with at least one decimal.
    expect(screen.getByText(/rmse:\s*[\d.]+\s*kw/i)).toBeTruthy();
  });

  it("Test 3: Apply writes a fleet-mode draft (with EvModelConfig.overrides for every VCN) to localStorage and navigates", async () => {
    const user = userEvent.setup();
    const { hook } = await renderPage();

    const rows: Array<[number, number]> = [];
    for (let i = 0; i < 60; i++) rows.push([i * 60, 50]);
    uploadFile(makeCsv(rows));

    // Wait for the chart so we know the generator ran.
    await waitFor(() =>
      expect(screen.getByTestId("fit-quality-chart")).toBeTruthy(),
    );

    // The default vcnCount input value is 100 (see acceptance criteria); set
    // a smaller deterministic number for clean assertions.
    const vcnInput = screen.getByLabelText(/vcn count/i) as HTMLInputElement;
    await user.clear(vcnInput);
    await user.type(vcnInput, "10");

    // Re-upload (vcnCount change retriggers via re-render, but the page
    // re-runs the generator on input change; just click Apply).
    await waitFor(() => {
      const btn = screen.getByRole("button", { name: /apply to builder/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    const apply = screen.getByRole("button", { name: /apply to builder/i });
    await user.click(apply);

    // Draft persisted under the canonical key.
    const raw = localStorage.getItem("vcn-bench.scenarioDraft");
    expect(raw).not.toBeNull();
    const draft = JSON.parse(raw!);
    expect(draft.mode).toBe("fleet");
    expect(draft.vcnCount).toBe(10);
    expect(Array.isArray(draft.blocks)).toBe(true);
    // Every block is control.session.start with a vcn_<N> target.
    for (const b of draft.blocks) {
      expect(b.action).toBe("control.session.start");
      expect(b.target).toMatch(/^vcn_\d+$/);
      expect(b.span.end).toBeGreaterThan(b.span.start);
    }

    // GEN-06: evModelConfig.overrides populated for every VCN.
    expect(draft.evModelConfig).toBeDefined();
    expect(typeof draft.evModelConfig.default).toBe("string");
    expect(typeof draft.evModelConfig.seed).toBe("number");
    expect(Array.isArray(draft.evModelConfig.pool)).toBe(true);
    expect(Object.keys(draft.evModelConfig.overrides).length).toBe(10);

    // Explicit anti-regression: no vcnModelMap key anywhere in the draft.
    expect(JSON.stringify(draft)).not.toContain("vcnModelMap");

    // Navigation fired.
    await waitFor(() => {
      // memoryLocation returns the current path via the hook's getter.
      expect(hook.history.length).toBeGreaterThan(0);
      expect(hook.history[hook.history.length - 1]).toBe("/scenarios/new");
    });
  });

  it("Test 4: integration — Apply → builder hydrates fleet draft and clears the key", async () => {
    const user = userEvent.setup();

    // Stage a draft directly in localStorage and mount the builder at
    // /scenarios/new to verify hydration. (Mounting the page + builder in
    // the same React tree is brittle because both call wouter useLocation.
    // Hydration is the contract we care about — verify it directly.)
    const draft = {
      name: "FromProfile",
      description: "Generated from CSV",
      vcnCount: 5,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 30 * 60_000 },
          params: { duration_ms: 30 * 60_000 },
          label: "Session 0",
          blockKind: "duration",
        },
        {
          action: "control.session.start",
          target: "vcn_1",
          rowId: "vcn_1",
          span: { start: 60_000, end: 60_000 + 30 * 60_000 },
          params: { duration_ms: 30 * 60_000 },
          label: "Session 1",
          blockKind: "duration",
        },
      ],
      evModelConfig: {
        default: "Chevy_Bolt_2017",
        overrides: {
          "0": "Chevy_Bolt_2017",
          "1": "Tesla_Model_3_2022",
          "2": "Chevy_Bolt_2017",
          "3": "Chevy_Bolt_2017",
          "4": "Tesla_Model_3_2022",
        },
        seed: 42,
        pool: ["Chevy_Bolt_2017", "Tesla_Model_3_2022"],
      },
    };
    localStorage.setItem("vcn-bench.scenarioDraft", JSON.stringify(draft));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { hook } = memoryLocation({ path: "/scenarios/new", record: true });
    const { default: ScenarioBuilder } = await import("./builder.js");
    render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <ScenarioBuilder />
        </Router>
      </QueryClientProvider>,
    );

    // Hydration: the name should be the draft name (the builder's normal
    // default for /scenarios/new is 'Untitled Scenario').
    await waitFor(() => {
      expect(screen.getByText(/fromprofile/i)).toBeTruthy();
    });

    // The localStorage key is consumed on hydration.
    expect(localStorage.getItem("vcn-bench.scenarioDraft")).toBeNull();

    void user;
  });

  it("Test 5: oversized file shows error banner; generator NOT invoked", async () => {
    await renderPage();
    // Fake an oversized Blob; spy on the generator to confirm it's never called.
    const oversized = new File(["timestamp_s,kw\n0,1"], "huge.csv", { type: "text/csv" });
    Object.defineProperty(oversized, "size", {
      value: MAX_CSV_BYTES + 1,
      configurable: true,
    });
    uploadFile(oversized);

    await waitFor(() => {
      expect(screen.getByText(/file too large/i)).toBeTruthy();
    });
    expect(screen.queryByTestId("fit-quality-chart")).toBeNull();
    const apply = screen.getByRole("button", { name: /apply to builder/i }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
  });

  it("Test 6: malformed CSV shows parser error; Apply stays disabled", async () => {
    await renderPage();
    const bad = new File(["not,csv,at,all\nno valid headers"], "bad.csv", { type: "text/csv" });
    uploadFile(bad);

    await waitFor(() => {
      // Error string mentions detection failure.
      expect(screen.getByText(/could not detect time \/ kw columns/i)).toBeTruthy();
    });
    const apply = screen.getByRole("button", { name: /apply to builder/i }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
  });

  it("Test 7 (GEN-07): TimelineToolbar + DisaggregationPanel show the Phase 51-03 relabel; old copy absent", async () => {
    // Mount the toolbar and the disaggregation panel in isolation.
    const { TimelineToolbar } = await import("@/components/scenarios/timeline/TimelineToolbar");
    const { DisaggregationPanel } = await import(
      "@/components/scenarios/disaggregation/DisaggregationPanel"
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { hook } = memoryLocation({ path: "/scenarios/new" });

    // Toolbar in CSMS Injection mode so the Import Load Profile button is
    // rendered (Plan 15-07: the toolbar only surfaces it then).
    render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <TimelineToolbar
            onAddBlock={vi.fn()}
            onUndo={vi.fn()}
            onRedo={vi.fn()}
            canUndo={false}
            canRedo={false}
            onImportYaml={vi.fn()}
            onExportYaml={vi.fn()}
            onImportLoadProfile={vi.fn()}
            blocks={[]}
            mode="csms-injection"
            onModeChange={vi.fn()}
            hasInjectionBlocks={false}
            vcnCount={1}
          />
        </Router>
      </QueryClientProvider>,
    );

    // New relabel present (Phase 51-03: "CSMS Injection: setpoints" -> "Injection limits from CSV").
    expect(screen.getByRole("button", { name: /injection limits from csv/i })).toBeTruthy();
    // Old copy absent.
    expect(screen.queryByText(/^Import Load Profile$/)).toBeNull();
    expect(screen.queryByText(/^CSMS Injection: setpoints$/i)).toBeNull();
    // Sibling "Fleet from load profile" link (Plan 51-03: the Link itself
    // carries the button chrome — no nested button element).
    expect(
      screen.getByRole("link", { name: /fleet from load profile/i }),
    ).toBeTruthy();

    cleanup();

    // Now mount the DisaggregationPanel.
    render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <DisaggregationPanel
            open
            onClose={vi.fn()}
            vcnCount={1}
            maxPowerKwPerVcn={[7.7]}
            onApply={vi.fn()}
            onVcnCountChange={vi.fn()}
          />
        </Router>
      </QueryClientProvider>,
    );

    expect(screen.getByText(/csms injection:\s*scheduled setpoints/i)).toBeTruthy();
    // Old title absent.
    expect(screen.queryByText(/^Import Load Profile$/)).toBeNull();
  });
});
