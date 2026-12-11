// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScenarioBuilder — Plan 15-08 / FLEET-04 / FLEET-05 / FLEET-07.
 * Extended in Plan 22-02 with ev-model YAML sync integration tests.
 * Extended in Plan 29-03 with PropertiesPanel + YamlViewerPanel integration tests.
 *
 * Verifies the mode-gated authoring surface for the v1.2 builder:
 *   Test 1 — Fleet mode renders the "Add Charging Session" palette button
 *   Test 2 — Fleet mode renders the FleetEvModelPicker side panel
 *   Test 3 — CSMS Injection mode renders the legacy setpoint/envelope palette
 *            (Setpoint, Enroll buttons) and does NOT render the FleetEvModelPicker
 *   Test 4 — CSMS Injection mode + vcnCount > 20 surfaces the physics-preview
 *            cap warning banner (VCN count now in PropertiesPanel, not header)
 *
 * Plan 22-02 additions:
 *   Test 5 — picker onChange -> ev_model + ev_model_overrides written into YAML (generator scenario)
 *   Test 6 — picker randomize -> ev_model_overrides written into YAML with concrete model names
 *   Test 7 — hydration from runDefaults.evModelConfig triggers YAML sync on load (D-02)
 *
 * Plan 29-03 additions (Tests 6-7 in the 29-03 describe block):
 *   Test 6 (29-03) — visual-builder view mounts PropertiesPanel between header and toolbar;
 *                    header no longer contains a VCN count number Input
 *   Test 7 (29-03) — generator scenario does NOT render PropertiesPanel (D-08 isolation guard)
 *
 * The builder is a route-level page that fetches /api/models and reads URL
 * params from wouter. We render it inside a fresh QueryClient + a wouter
 * memory location.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, within, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import ScenarioBuilder from "./builder.js";

void React;

// Stub apiRequest so the save mutation doesn't hit a real backend if the
// test exercises it.
// Plan 22-02: mock implementation inspects (method, url) to return the
// generator scenario object for GET /api/scenarios/db/scn-gen; falls through
// to the default { id: "scn-test" } stub for all other calls.
vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: vi.fn(async (method: string, url: string, _body?: unknown) => {
      // Used by Plan 22-02 generator scenario tests (Tests 5–7).
      // _genScenarioResponse is populated by the describe block's beforeEach.
      const genResp = (globalThis as Record<string, unknown>)._genScenarioResponse as
        | { yamlContent: string; runDefaults?: unknown }
        | undefined;
      if (method === "GET" && url === "/api/scenarios/db/scn-gen" && genResp) {
        const body = {
          id: "scn-gen",
          name: "test-gen",
          description: null,
          yamlContent: genResp.yamlContent,
          tags: null,
          isTemplate: false,
          orgId: "org-1",
          userId: "user-1",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          runDefaults: genResp.runDefaults ?? null,
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      // Plan 51-09 Task 1: generic edit-mode scenario fixture for tests that
      // don't need the generator-YAML path (e.g. seeding a validation error
      // via a plain timeline block list).
      const customResp = (globalThis as Record<string, unknown>)._customScenarioResponse as
        | { id: string; yamlContent: string }
        | undefined;
      if (method === "GET" && customResp && url === `/api/scenarios/db/${customResp.id}`) {
        const body = {
          id: customResp.id,
          name: "test-scenario",
          description: null,
          yamlContent: customResp.yamlContent,
          tags: null,
          isTemplate: false,
          orgId: "org-1",
          userId: "user-1",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          runDefaults: null,
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "scn-test" }), { status: 200 });
    }),
  };
});

// Stub useToast — the builder calls it on save/import events.
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

// Plan 51-08 Task 2: captures the latest props each mock receives, plus a
// render counter for the ScenarioTimeline mock (the dedupe test below). Must
// be `vi.hoisted` — `vi.mock(...)` factories are hoisted above top-level
// `const`/`let`, so an ordinary module-scope variable would be a TDZ error.
// Must also be declared (and written to) BEFORE any `vi.mock(...)` factory
// that references it, so the hoisted ordering vitest produces is correct
// regardless of where in the file those mocks are written.
const mockCaptures = vi.hoisted(() => ({
  timelineProps: null as Record<string, unknown> | null,
  timelineRenderCount: 0,
  chartProps: null as Record<string, unknown> | null,
  // Plan 51-08 Task 3: PhysicsPreviewChart's latest props (labelWidth).
  physicsPreviewProps: null as Record<string, unknown> | null,
  // Returns a fresh, distinct object per call (not just `[]`) so a test can
  // prove ScenarioTimeline's `overviewSeries` prop is literally this
  // function's return value for that render, not just "an array".
  buildPreviewSeries: vi.fn((buckets: unknown, blocks: unknown, vcnCount: unknown) => ({
    buckets,
    blocks,
    vcnCount,
  })),
}));

// PhysicsPreviewChart pulls in Recharts which doesn't play well with jsdom
// layout. We don't need to verify the chart here — only that the builder
// shell renders the palette + side panel correctly. Plan 15-09: tag the
// stub with the mode-gating testid so Test 5/6/7 can assert which preview
// is currently mounted. Plan 51-08 Task 3: also records its latest props
// (labelWidth) so the responsive-contract tests can prove it tracks the same
// label-column width as the timeline and DemandEnvelopeChart.
vi.mock("@/components/scenarios/preview/PhysicsPreviewChart", () => ({
  PhysicsPreviewChart: (props: Record<string, unknown>) => {
    mockCaptures.physicsPreviewProps = props;
    return <div data-testid="physics-preview" />;
  },
}));

// Plan 15-09: stub DemandEnvelopeChart too so the integration tests verify
// mode-gated mounting without exercising the real Recharts AreaChart. Plan
// 51-08 Task 2: records its latest props (hoverTimeMs/onHoverTimeChange) and
// re-exports a stub buildPreviewSeries, since builder.tsx now imports both
// from this module.
vi.mock("@/components/scenarios/preview/DemandEnvelopeChart", () => ({
  DemandEnvelopeChart: (props: Record<string, unknown>) => {
    mockCaptures.chartProps = props;
    return <div data-testid="demand-envelope" />;
  },
  buildPreviewSeries: mockCaptures.buildPreviewSeries,
}));

// usePhysicsPreview makes a fetch call — short-circuit it.
vi.mock("@/components/scenarios/preview/usePhysicsPreview", () => ({
  usePhysicsPreview: () => ({ points: [], isLoading: false, error: null }),
}));

// Plan 51-09 Task 2: a pass-through `vi.fn` wrapping the REAL useDemandEnvelope
// by default, so every pre-existing test (and the real validation/preview
// wiring) is unaffected. Only the "KPI strip" describe block below overrides
// it per test (via mockImplementation) to drive the Peak-demand freshness
// states deterministically, and resets it in its own afterEach.
const demandEnvelopeMock = vi.hoisted(() => ({
  fn: vi.fn(),
  original: null as unknown as (...args: unknown[]) => unknown,
}));

vi.mock("@/components/scenarios/preview/useDemandEnvelope", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/components/scenarios/preview/useDemandEnvelope")
  >();
  demandEnvelopeMock.original = actual.useDemandEnvelope as unknown as (
    ...args: unknown[]
  ) => unknown;
  demandEnvelopeMock.fn.mockImplementation(actual.useDemandEnvelope);
  return {
    ...actual,
    useDemandEnvelope: demandEnvelopeMock.fn,
  };
});

// ScenarioTimeline uses dnd-timeline which exercises ResizeObserver heavily
// and is irrelevant to this plan's surface. Stub it out — Plan 51-08 Task 1
// extends the stub with one "select {label}" button per block so the
// Inspector flow tests below can drive `onBlockClick` without the real
// drag/resize machinery (the REAL timeline → Inspector path is proven
// separately in builder.integration.test.tsx, per review finding 51-08 HIGH).
// Plan 51-08 Task 2: also records its latest props and exposes a "hover 5s"
// button calling `onHoverTimeChange(5000)` for the shared hover-state tests.
vi.mock("@/components/scenarios/timeline/ScenarioTimeline", () => ({
  ScenarioTimeline: (props: {
    state: { blocks: Array<{ id: string; label: string }> };
    onBlockClick?: (id: string) => void;
    onHoverTimeChange?: (t: number | null) => void;
  }) => {
    mockCaptures.timelineProps = props as unknown as Record<string, unknown>;
    mockCaptures.timelineRenderCount += 1;
    return (
      <div data-testid="scenario-timeline-stub">
        {props.state.blocks.map((b) => (
          <button key={b.id} type="button" onClick={() => props.onBlockClick?.(b.id)}>
            select {b.label}
          </button>
        ))}
        <button type="button" onClick={() => props.onHoverTimeChange?.(5000)}>
          hover 5s
        </button>
      </div>
    );
  },
}));

// /api/models response used by both the toolbar and FleetEvModelPicker.
// Plan 22-02: Volkswagen_ID4_2023 added so Tests 5–7 can select it in
// the cohort default Select.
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
    {
      name: "Volkswagen_ID4_2023",
      displayName: "Volkswagen ID4 2023",
      capacityKwh: 82,
      maxChargeA: 48,
      maxPowerKw: 11.0,
      rampRateUpAPerS: 6,
      rampRateDownAPerS: 6,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.4,
      latencyDownS: 0.4,
    },
  ],
};

/**
 * Plan 22-02 / Task 2: Generator scenario YAML fixture.
 * Contains a staggered_enroll_then_session generator with ev_model: Chevy_Bolt_2017
 * and vcnCount: 3. Used in Tests 5, 6, 7.
 */
const GEN_SCENARIO_YAML = `name: test-gen
version: '1.0'
vcn_cohort:
  count: 3
generators:
  - type: staggered_enroll_then_session
    enroll_window_ms:
      - 0
      - 3000
    session_duration_ms: 600000
    ev_model: Chevy_Bolt_2017
`;

beforeEach(() => {
  // Clear the generator scenario response fixture between tests (Plan 22-02).
  (globalThis as Record<string, unknown>)._genScenarioResponse = undefined;
  // Clear the generic edit-mode scenario fixture (Plan 51-09 Task 1).
  (globalThis as Record<string, unknown>)._customScenarioResponse = undefined;

  // Reset the mock-capture state (Plan 51-08 Task 2) so one test's render
  // count never leaks into the next.
  mockCaptures.timelineProps = null;
  mockCaptures.timelineRenderCount = 0;
  mockCaptures.chartProps = null;
  mockCaptures.physicsPreviewProps = null;
  mockCaptures.buildPreviewSeries.mockClear();

  // Mock fetch for the /api/models endpoint used by the builder.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    if (url.includes("/api/models")) {
      return new Response(JSON.stringify(MODELS_RESPONSE), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/scenarios/db") || url.includes("/api/scenarios/templates")) {
      return new Response(JSON.stringify({ scenarios: [], total: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  });
});

const ORIGINAL_INNER_WIDTH = window.innerWidth;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // BuilderTabs (Plan 51-06) persists the active tab under this key — clear
  // it so one test's tab selection never leaks into the next test's mount.
  localStorage.removeItem("vcn-bench.builder.activeTab");
  // Plan 51-08: restore window.innerWidth so a test's setViewportWidth call
  // never leaks into the next test.
  Object.defineProperty(window, "innerWidth", {
    writable: true,
    configurable: true,
    value: ORIGINAL_INNER_WIDTH,
  });
});

function renderBuilder(initialPath = "/scenarios/new") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const { hook } = memoryLocation({ path: initialPath });
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <ScenarioBuilder />
      </Router>
    </QueryClientProvider>,
  );
}

/**
 * Plan 51-09 Task 1: edit-mode render — needs a real <Route :id> so
 * useParams() resolves `editingId`, unlike `renderBuilder`'s bare mount
 * (mirrors the Plan 22-02 `renderBuilderGenEdit` pattern below).
 */
function renderBuilderEdit(scenarioId: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const { hook } = memoryLocation({ path: `/scenarios/${scenarioId}/edit` });
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <Route path="/scenarios/:id/edit" component={ScenarioBuilder} />
      </Router>
    </QueryClientProvider>,
  );
}

/**
 * The TemplateStartScreen blocks the builder UI until a template is chosen.
 * Click the "Blank scenario" option to advance to the full builder shell.
 */
async function dismissTemplateScreen(user: ReturnType<typeof userEvent.setup>) {
  // The blank-scenario card is a clickable Card (not a button); click the title.
  const blank = await screen.findByText(/blank scenario/i);
  await user.click(blank);
}

function inspectorAside(): HTMLElement {
  return screen.getByRole("complementary", { name: /inspector/i });
}

/** Adds a site-limit block via the REAL toolbar "+ Site limit" popover. */
async function addSiteLimit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /\+ site limit/i }));
  // Scope to the popover content — the toolbar's own (disabled) "Save"
  // button for the whole scenario has the identical accessible name.
  const popover = screen.getByText(/add site limit/i).parentElement as HTMLElement;
  await user.click(within(popover).getByRole("button", { name: /^save$/i }));
}

/**
 * Adds a fleet charging-session block via the REAL toolbar "+ Charging
 * session" popover (Plan 51-08 Task 2: gives the Script panel a row to
 * hover/click).
 */
async function addChargingSession(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /\+ charging session/i }));
  const popover = screen.getByText(/^add charging session$/i).parentElement as HTMLElement;
  await user.click(within(popover).getByRole("button", { name: /^save$/i }));
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    writable: true,
    configurable: true,
    value: width,
  });
}

describe("ScenarioBuilder mode-gated authoring (Plan 15-08)", () => {
  it("Test 1: Fleet mode toolbar shows '+ Charging session' button", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Fleet is the default mode for new scenarios.
    // The toolbar must surface the Fleet palette: a '+ Charging session' button.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /charging session/i }),
      ).toBeTruthy();
    });
  });

  it("Test 2: Fleet mode's EV models tab is hidden until clicked (Plan 51-06, PD-51-20)", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // FleetEvModelPicker is mounted (kept, per PD-51-20) but its tab is
    // inactive by default (Fleet is the default tab), so "Cohort default"
    // is present in the DOM but not visible.
    await waitFor(() => {
      expect(screen.getByText(/cohort default/i)).not.toBeVisible();
    });

    await user.click(screen.getByRole("tab", { name: /ev models/i }));

    await waitFor(() => {
      expect(screen.getByText(/cohort default/i)).toBeVisible();
    });
  });

  it("Test 2b (51-06): Identities paste box keeps typed text across a tab switch away and back", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("tab", { name: /identities/i }));
    await user.click(screen.getByRole("button", { name: /paste ids/i }));
    const pasteBox = screen.getByLabelText(/paste charge box identities/i);
    await user.type(pasteBox, "vcn_0,ABC123");

    await user.click(screen.getByRole("tab", { name: /^fleet/i }));
    await user.click(screen.getByRole("tab", { name: /identities/i }));

    expect(screen.getByLabelText(/paste charge box identities/i)).toHaveValue("vcn_0,ABC123");
  });

  it("Test 3: CSMS Injection mode renders legacy palette + hides FleetEvModelPicker", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Switch to CSMS Injection mode
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));

    // Legacy palette is back — Setpoint and Enroll buttons exist.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^setpoint$/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /^enroll$/i })).toBeTruthy();
    });
    // FleetEvModelPicker MUST NOT be rendered — its tab is gone entirely.
    expect(screen.queryByRole("tab", { name: /ev models/i })).toBeNull();
    expect(screen.queryByText(/cohort default/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /charging session/i })).toBeNull();
  });

  it("Test 4: CSMS Injection mode AND vcnCount > 20 shows the physics-preview cap warning", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Switch to CSMS Injection
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));

    // Bump VCN count > 20. The VCN count field is now in the PropertiesPanel
    // (D-07: removed from header). The panel is open by default.
    const vcnInput = screen.getByLabelText(/vcn count/i) as HTMLInputElement;
    await user.clear(vcnInput);
    await user.type(vcnInput, "25");

    // Warning banner surfaces.
    await waitFor(() => {
      expect(
        screen.getByText(/csms injection.*physics preview.*limited to 20/i),
      ).toBeTruthy();
    });
  });

  it("Test 4b: warning is hidden when mode is fleet (even with vcnCount > 20)", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // VCN count is now in the PropertiesPanel (D-07).
    const vcnInput = screen.getByLabelText(/vcn count/i) as HTMLInputElement;
    await user.clear(vcnInput);
    await user.type(vcnInput, "25");

    expect(
      screen.queryByText(/csms injection.*physics preview.*limited to 20/i),
    ).toBeNull();
  });

  // ── Plan 15-09 / ENV-04: mode-gated preview chart swap ───────────────────
  it("Test 5 (15-09): Fleet mode mounts DemandEnvelopeChart and unmounts PhysicsPreviewChart", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await waitFor(() => {
      expect(screen.getByTestId("demand-envelope")).toBeTruthy();
    });
    // PhysicsPreviewChart must be UNMOUNTED (not just visually hidden) so the
    // /api/preview fetch never fires for big fleets.
    expect(screen.queryByTestId("physics-preview")).toBeNull();
  });

  it("Test 6 (15-09): CSMS Injection mode mounts PhysicsPreviewChart and unmounts DemandEnvelopeChart", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("radio", { name: /csms injection/i }));

    await waitFor(() => {
      expect(screen.getByTestId("physics-preview")).toBeTruthy();
    });
    expect(screen.queryByTestId("demand-envelope")).toBeNull();
  });

  it("Test 7 (15-09): switching mode toggles the chart without page reload", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Initial: Fleet → demand envelope mounted
    await waitFor(() => {
      expect(screen.getByTestId("demand-envelope")).toBeTruthy();
    });
    expect(screen.queryByTestId("physics-preview")).toBeNull();

    // Switch to CSMS Injection
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    await waitFor(() => {
      expect(screen.getByTestId("physics-preview")).toBeTruthy();
    });
    expect(screen.queryByTestId("demand-envelope")).toBeNull();

    // Switch back to Fleet — re-mounts envelope, unmounts physics preview
    await user.click(screen.getByRole("radio", { name: /^fleet$/i }));
    await waitFor(() => {
      expect(screen.getByTestId("demand-envelope")).toBeTruthy();
    });
    expect(screen.queryByTestId("physics-preview")).toBeNull();
  });
});

// ── Plan 47-08: A11Y-01 inline-edit buttons ───────────────────────────────────
// The click-to-edit name/description surfaces are real <button>s inside their
// heading/paragraph. Editing, Enter and Escape behave exactly as before.
describe("ScenarioBuilder inline-edit a11y (Plan 47-08)", () => {
  it("Test 10: clicking the name button (inside the h1) enters name-edit mode", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const nameButton = screen.getByRole("button", { name: "Untitled Scenario" });
    expect(nameButton.closest("h1")).toBeTruthy();
    await user.click(nameButton);

    await waitFor(() => {
      expect(screen.getByDisplayValue("Untitled Scenario")).toBeTruthy();
    });
  });

  it("Test 11: clicking the description button (inside the p) enters description-edit mode", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const descButton = screen.getByRole("button", { name: /add a description/i });
    await user.click(descButton);

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/add a description/i)).toBeTruthy();
    });
  });

  it("Test 12: Enter exits name-edit mode (unchanged behavior)", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Untitled Scenario" }));
    const input = screen.getByDisplayValue("Untitled Scenario");
    await user.type(input, "{Enter}");

    await waitFor(() => {
      expect(screen.queryByDisplayValue("Untitled Scenario")).toBeNull();
    });
  });

  it("Test 13: Escape exits name-edit mode (unchanged behavior)", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Untitled Scenario" }));
    const input = screen.getByDisplayValue("Untitled Scenario");
    await user.type(input, "{Escape}");

    await waitFor(() => {
      expect(screen.queryByDisplayValue("Untitled Scenario")).toBeNull();
    });
  });

  it("Test 14 (QA round 11, G23): Escape after typing a new name reverts it, instead of committing the typed text", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Untitled Scenario" }));
    const input = screen.getByDisplayValue("Untitled Scenario");
    await user.clear(input);
    await user.type(input, "Renamed{Escape}");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Untitled Scenario" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Renamed" })).toBeNull();
    });
  });

  it("Test 15 (QA round 11, G23): Escape after typing a new description reverts it, instead of committing the typed text", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: /add a description/i }));
    const input = screen.getByPlaceholderText(/add a description/i);
    await user.type(input, "Broken desc{Escape}");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /add a description/i })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /broken desc/i })).toBeNull();
    });
  });
});

// ── Plan 51-09 Task 1: reskinned header actions ──────────────────────────────
describe("ScenarioBuilder header actions (Plan 51-09 Task 1)", () => {
  it('renders a "Scenarios /" link back to /scenarios', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const link = screen.getByRole("link", { name: "Scenarios /" });
    expect(link.getAttribute("href")).toBe("/scenarios");
  });

  it("an unknown scenario id shows a not-found message with a link back to the list (G28), not a blank builder", async () => {
    const { apiRequest } = await import("@/lib/queryClient");
    vi.mocked(apiRequest).mockImplementationOnce(async () => {
      throw new Error("404: Scenario not found");
    });

    renderBuilderEdit("does-not-exist");

    expect(await screen.findByRole("heading", { name: "Scenario not found" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Back to scenarios" });
    expect(link.getAttribute("href")).toBe("/scenarios");
    expect(screen.queryByRole("button", { name: "Run scenario" })).not.toBeInTheDocument();
  });

  it('clicking "Save Scenario" issues the save request and shows "Saving…" until it resolves', async () => {
    const user = userEvent.setup();
    // Plan 51-08 blank-scenario fixture has no model.nominal_voltage_v, which
    // is itself a required-field error (scenarioValidation.ts) — load a
    // zero-error scenario via edit mode instead so Save starts enabled.
    const yamlContent = `name: test-scenario
version: '1.0'
vcn_cohort:
  count: 1
model:
  nominal_voltage_v: 240
timeline: []
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-clean",
      yamlContent,
    };
    renderBuilderEdit("scn-clean");

    const { apiRequest } = await import("@/lib/queryClient");
    let resolveSave!: (value: Response) => void;
    const savePromise = new Promise<Response>((resolve) => {
      resolveSave = resolve;
    });
    vi.mocked(apiRequest).mockImplementationOnce(() => savePromise);

    const saveButton = await screen.findByRole("button", { name: "Save Scenario" });
    expect((saveButton as HTMLButtonElement).disabled).toBe(false);
    await user.click(saveButton);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
    });
    expect(
      (screen.getByRole("button", { name: "Saving…" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    resolveSave(new Response(JSON.stringify({ id: "scn-clean" }), { status: 200 }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save Scenario" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Saving…" })).toBeNull();
    });
  });

  it('opening the error panel and pressing "Show on timeline" ends coalescing, selects the erroring block, and opens the Inspector', async () => {
    const user = userEvent.setup();
    const yamlContent = `name: test-scenario
version: '1.0'
vcn_cohort:
  count: 1
model:
  nominal_voltage_v: 240
time:
  duration_ms: 7200000
timeline:
  - action: session.start
    target: vcn_0
    offset_ms: 0
    duration_ms: 1000000
  - action: session.start
    target: vcn_0
    offset_ms: 500000
    duration_ms: 1000000
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-overlap",
      yamlContent,
    };
    renderBuilderEdit("scn-overlap");

    const errorButton = await screen.findByRole("button", { name: "1 error" });
    await user.click(errorButton);
    expect(screen.getByText("Fix before running")).toBeTruthy();

    const showButton = screen.getByRole("button", { name: /show on timeline/i });
    await user.click(showButton);

    // Panel closes and the Inspector opens for the newly selected block.
    expect(screen.queryByText("Fix before running")).toBeNull();
    expect(inspectorAside()).toBeTruthy();
  });

  it('does not render "Show on timeline" when only a scenario-property error exists', async () => {
    const user = userEvent.setup();
    // vcn_cohort.count: 0 is out of range (1..2000) — the only error has
    // blockId "properties" (no timeline block it could resolve to).
    const yamlContent = `name: test-scenario
version: '1.0'
vcn_cohort:
  count: 0
model:
  nominal_voltage_v: 240
timeline: []
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-prop-error",
      yamlContent,
    };
    renderBuilderEdit("scn-prop-error");

    const errorButton = await screen.findByRole("button", { name: "1 error" });
    await user.click(errorButton);
    expect(screen.getByText("Fix before running")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /show on timeline/i })).toBeNull();
  });
});

// ── Plan 51-09 Task 2: KPI strip ─────────────────────────────────────────────
// Shares no fixtures with the BuilderHeaderActions tests above (review-round
// scope-isolation rule) — its own describe block, own afterEach resetting the
// useDemandEnvelope mock back to the real implementation.
describe("ScenarioBuilder KPI strip (Plan 51-09 Task 2)", () => {
  afterEach(() => {
    demandEnvelopeMock.fn.mockImplementation(demandEnvelopeMock.original);
  });

  it('blank scenario shows VCNs "1" and Site limit "None"', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    expect(within(strip).getByText("VCNs")).toBeTruthy();
    expect(within(strip).getByText("1")).toBeTruthy();
    expect(within(strip).getByText("Site limit")).toBeTruthy();
    const siteLimitTile = within(strip).getByText("Site limit").closest("div") as HTMLElement;
    expect(within(siteLimitTile).getByText("None")).toBeTruthy();
  });

  it('SB2/SB102: blank scenario (no control.envelope block) shows Envelope "None"', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const envelopeTile = within(strip).getByText("Envelope").closest("div") as HTMLElement;
    expect(within(envelopeTile).getByText("None")).toBeTruthy();
  });

  it("SB2/SB102: a control.envelope block in the loaded scenario shows its max_kw and window in the Envelope tile", async () => {
    const yamlContent = `name: test-scenario
version: '1.0'
vcn_cohort:
  count: 1
model:
  nominal_voltage_v: 240
timeline:
  - action: control.envelope
    target: all
    offset_ms: 180000
    duration_ms: 180000
    params:
      min_kw: 0
      max_kw: 165
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-envelope",
      yamlContent,
    };
    renderBuilderEdit("scn-envelope");

    const strip = await screen.findByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Envelope").closest("div") as HTMLElement;
    expect(within(tile).getByText("165")).toBeTruthy();
    expect(within(tile).getByText(/kW, 3:00–6:00/)).toBeTruthy();
  });

  it('adding a site limit via "+ Site limit" shows its kW in the Site limit tile', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addSiteLimit(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Site limit").closest("div") as HTMLElement;
    expect(within(tile).getByText("50")).toBeTruthy();
    expect(within(tile).getByText("kW")).toBeTruthy();
  });

  it("renders 5 columns at >=640px and 2 columns below 640px", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip") as HTMLElement;
    expect(strip.style.gridTemplateColumns).toBe("repeat(5,minmax(0,1fr))");

    setViewportWidth(500);
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(strip.style.gridTemplateColumns).toBe("repeat(2,minmax(0,1fr))");
    });
  });

  it('Peak demand shows the value with aria-busy="false" when not loading', async () => {
    demandEnvelopeMock.fn.mockImplementation(() => ({
      buckets: [{ t: 0, kw: 330 }],
      isLoading: false,
      error: null,
    }));
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(tile.getAttribute("aria-busy")).toBe("false");
    expect(within(tile).getByText("330")).toBeTruthy();
  });

  it('Peak demand keeps the previous value during a recompute, marked aria-busy="true" with an sr-only "(updating)"', async () => {
    demandEnvelopeMock.fn.mockImplementation(() => ({
      buckets: [{ t: 0, kw: 330 }],
      isLoading: true,
      error: null,
    }));
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(tile.getAttribute("aria-busy")).toBe("true");
    expect(within(tile).getByText("330")).toBeTruthy();
    expect(within(tile).getByText("(updating)")).toBeTruthy();
  });

  it("Peak demand shows an em dash before the first computation (empty buckets, isLoading true)", async () => {
    demandEnvelopeMock.fn.mockImplementation(() => ({
      buckets: [],
      isLoading: true,
      error: null,
    }));
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(within(tile).getByText("Not available")).toBeTruthy();
  });

  it("Peak demand shows an em dash when the envelope errors", async () => {
    demandEnvelopeMock.fn.mockImplementation(() => ({
      buckets: [],
      isLoading: false,
      error: "boom",
    }));
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    const tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(within(tile).getByText("Not available")).toBeTruthy();
  });

  it("Peak demand shows an em dash in CSMS injection mode (hook returns empty, not loading)", async () => {
    demandEnvelopeMock.fn.mockImplementation((...args: unknown[]) => {
      const enabled = args[3];
      if (!enabled) return { buckets: [], isLoading: false, error: null };
      return { buckets: [{ t: 0, kw: 330 }], isLoading: false, error: null };
    });
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const strip = screen.getByTestId("builder-kpi-strip");
    let tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(within(tile).getByText("330")).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "CSMS injection" }));

    tile = within(strip).getByText("Peak demand").closest("div") as HTMLElement;
    expect(within(tile).getByText("Not available")).toBeTruthy();
  });
});

// ── Plan 22-02: EV model YAML sync integration tests ─────────────────────────
// These tests verify that changes to the FleetEvModelPicker propagate into the
// generator-YAML textarea (D-01, D-02, D-03, D-05).
//
// Approach: render the builder in edit mode for a generator scenario
// (memoryLocation("/scenarios/scn-gen/edit")), wait for the YAML textarea to
// appear (generator banner), then drive picker changes and assert the textarea
// value updates.
//
// Note on Radix Select + jsdom: Radix Select uses pointer capture APIs
// (hasPointerCapture) that jsdom doesn't implement. We polyfill them here for
// the describe block. This is an accepted jsdom workaround for Radix components.
// See: https://github.com/radix-ui/primitives/issues/1520

describe("ScenarioBuilder ev-model YAML sync (Plan 22-02)", () => {
  // Polyfill browser APIs missing from jsdom — required for Radix Select.
  // Without these, Radix Select throws "target.hasPointerCapture is not a function"
  // and "candidate?.scrollIntoView is not a function" when the SelectTrigger is
  // clicked with userEvent.
  // See: https://github.com/radix-ui/primitives/issues/1520
  beforeEach(() => {
    if (!window.HTMLElement.prototype.hasPointerCapture) {
      window.HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!window.HTMLElement.prototype.setPointerCapture) {
      window.HTMLElement.prototype.setPointerCapture = () => {};
    }
    if (!window.HTMLElement.prototype.releasePointerCapture) {
      window.HTMLElement.prototype.releasePointerCapture = () => {};
    }
    if (!window.HTMLElement.prototype.scrollIntoView) {
      window.HTMLElement.prototype.scrollIntoView = () => {};
    }
  });

  /**
   * Render the builder in edit mode for the generator scenario.
   * The _genScenarioResponse globalThis slot must be set before calling this.
   *
   * NOTE: ScenarioBuilder uses useParams() which requires a <Route path="...">
   * wrapper to inject the :id param. Without it, useParams() returns {} and
   * editingId is undefined, causing the TemplateStartScreen to appear.
   */
  function renderBuilderGenEdit() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { hook } = memoryLocation({ path: "/scenarios/scn-gen/edit" });
    return render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <Route path="/scenarios/:id/edit" component={ScenarioBuilder} />
        </Router>
      </QueryClientProvider>,
    );
  }

  it("Test 5 (22-02): picker onChange -> ev_model + ev_model_overrides written into YAML (generator scenario)", async () => {
    // Plan 22-02 / D-01 / D-05: changing the cohort default via the picker
    // must update rawYamlEdit (shown in the generator YAML textarea) so that
    // ev_model: Volkswagen_ID4_2023 appears and ev_model: Chevy_Bolt_2017 is
    // replaced.

    // Set up the generator scenario fixture (no runDefaults — evModelConfig
    // starts at makeDefaultEvModelConfig() which is Chevy_Bolt_2017).
    (globalThis as Record<string, unknown>)._genScenarioResponse = {
      yamlContent: GEN_SCENARIO_YAML,
      runDefaults: null,
    };

    const user = userEvent.setup();
    renderBuilderGenEdit();

    // Wait for the generator YAML textarea to appear and contain the initial
    // ev_model. NOTE: there may be multiple textboxes in the DOM (e.g. the
    // FleetEvModelPicker's search input). We use a waitFor that checks ALL
    // textareas and finds the YAML one by its content.
    // Use HTMLTextAreaElement (not input) to target the textarea specifically.
    let yamlTextarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      const allTextareas = document.querySelectorAll("textarea");
      const found = Array.from(allTextareas).find(
        (t) => t.value.includes("generators:"),
      );
      expect(found).toBeTruthy();
      yamlTextarea = found as HTMLTextAreaElement;
    }, { timeout: 3000 });

    expect(yamlTextarea!.value).toContain("ev_model: Chevy_Bolt_2017");

    // Drive the cohort default Select: open the trigger, click Volkswagen.
    // The SelectTrigger has id="fleet-ev-cohort-default" and role="combobox".
    const trigger = screen.getByRole("combobox");
    await user.click(trigger);

    // After opening, Volkswagen ID4 2023 SelectItem should appear.
    const vwOption = await screen.findByRole("option", { name: /volkswagen id4 2023/i });
    await user.click(vwOption);

    // The sync useEffect fires and updates rawYamlEdit → textarea.
    await waitFor(() => {
      expect(yamlTextarea!.value).toContain("ev_model: Volkswagen_ID4_2023");
    });

    // Chevy_Bolt_2017 must no longer appear in an ev_model position.
    // (The YAML may contain "Chevy_Bolt_2017" in ev_model_overrides only if
    // VCNs were assigned; here no overrides, so it should be absent entirely.)
    expect(yamlTextarea!.value).not.toMatch(/ev_model:\s*Chevy_Bolt_2017/);

    // The string 'random' must never appear in an ev_model position (D-03).
    expect(yamlTextarea!.value).not.toMatch(/ev_model:\s*random/);
  });

  it("Test 6 (22-02): picker randomize -> ev_model_overrides written into YAML with concrete model names (no 'random' token)", async () => {
    // Plan 22-02 / D-03: clicking Randomize resolves per-VCN assignments
    // client-side and writes concrete model names into the YAML. The token
    // 'random' is never present in the synced YAML.

    (globalThis as Record<string, unknown>)._genScenarioResponse = {
      yamlContent: GEN_SCENARIO_YAML, // vcnCount: 3
      runDefaults: null,
    };

    const user = userEvent.setup();
    renderBuilderGenEdit();

    // Wait for the generator YAML textarea to appear.
    let yamlTextarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      const allTextareas = document.querySelectorAll("textarea");
      const found = Array.from(allTextareas).find(
        (t) => t.value.includes("generators:"),
      );
      expect(found).toBeTruthy();
      yamlTextarea = found as HTMLTextAreaElement;
    }, { timeout: 3000 });

    // Click the Randomize button (it is always rendered in the FleetEvModelPicker).
    const randomizeBtn = screen.getByRole("button", { name: /^randomize$/i });
    await user.click(randomizeBtn);

    // After randomize, the YAML should contain ev_model_overrides (vcnCount=3,
    // pool contains all models — at least some will differ from default unless
    // all happen to match, which is statistically unlikely with 3 models + 3 VCNs
    // but not guaranteed). We assert two things unconditionally:
    // (1) the 'random' token never appears in an ev_model position.
    // (2) the YAML still contains ev_model: (some concrete model).
    await waitFor(() => {
      // The concrete ev_model field must be present.
      expect(yamlTextarea!.value).toMatch(/ev_model:\s*\w/);
    });

    // D-03: 'random' must not appear in an ev_model position.
    expect(yamlTextarea!.value).not.toMatch(/ev_model:\s*random/);
    // ev_model_overrides key may or may not be present depending on PRNG,
    // but the values must never be 'random'.
    if (yamlTextarea!.value.includes("ev_model_overrides:")) {
      expect(yamlTextarea!.value).not.toContain("random");
    }
  });

  it("Test 7 (22-02): hydration from runDefaults.evModelConfig triggers YAML sync on load (D-02)", async () => {
    // Plan 22-02 / D-02: when a scenario loads with runDefaults.evModelConfig
    // that disagrees with the YAML ev_model field, evModelConfig wins and the
    // YAML is reconciled immediately so the textarea shows the picker's model.

    (globalThis as Record<string, unknown>)._genScenarioResponse = {
      yamlContent: GEN_SCENARIO_YAML, // YAML has ev_model: Chevy_Bolt_2017
      runDefaults: {
        evModelConfig: {
          default: "Volkswagen_ID4_2023",
          overrides: {},
          seed: null,
          pool: null,
        },
      },
    };

    renderBuilderGenEdit();

    // After hydration, the textarea must contain the evModelConfig default
    // (Volkswagen_ID4_2023), NOT the original YAML value (Chevy_Bolt_2017).
    // Use querySelectorAll("textarea") to find the YAML textarea specifically
    // (avoiding ambiguity with other textbox-role elements like the picker search).
    await waitFor(() => {
      const allTextareas = document.querySelectorAll("textarea");
      const found = Array.from(allTextareas).find(
        (t) => t.value.includes("ev_model: Volkswagen_ID4_2023"),
      );
      expect(found).toBeTruthy();
    }, { timeout: 3000 });

    const yamlTextarea = Array.from(document.querySelectorAll("textarea")).find(
      (t) => t.value.includes("generators:"),
    ) as HTMLTextAreaElement;
    // The raw YAML's Chevy_Bolt_2017 must have been replaced.
    expect(yamlTextarea.value).not.toMatch(/ev_model:\s*Chevy_Bolt_2017/);
    // D-03 sanity: no 'random' token in ev_model position.
    expect(yamlTextarea.value).not.toMatch(/ev_model:\s*random/);
  });
});

// ── Plan 29-03: PropertiesPanel + YamlViewerPanel integration tests ───────────
// Test 6: visual-builder view mounts PropertiesPanel between header and toolbar;
//         header no longer contains a VCN count number Input (D-07).
// Test 7: generator scenario does NOT render PropertiesPanel (D-08 isolation guard).
// Test 8 (YamlViewerPanel): YamlViewerPanel is rendered at bottom of builder.
//   When localStorage key is "true", viewer opens; default (no key) is collapsed.
// Test 9 (YamlViewerPanel): for visual-builder scenario, content uses builderStateToYaml;
//   for generator scenario, content uses rawYamlEdit.

describe("ScenarioBuilder PropertiesPanel + YamlViewerPanel (Plan 29-03)", () => {
  it("Test 6 (51-06): visual-builder mounts PropertiesPanel inside the Fleet tab; header has no VCN count number Input", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // The Fleet tab (active by default) shows PropertiesPanel's fields.
    await waitFor(() => {
      expect(screen.getByText(/vcn count/i)).toBeTruthy();
      expect(screen.getByText(/csms url/i)).toBeTruthy();
    });

    // D-07: no number Input should exist inside the header div that shows
    // the name + description (the old "VCNs:" + Input block is removed).
    expect(screen.queryByText(/^vcns:$/i)).toBeNull();
  });

  it("Test 7 (29-03): generator scenario does NOT render PropertiesPanel (D-08 isolation guard)", async () => {
    // Set up a generator scenario so rawYamlRef.current !== null.
    (globalThis as Record<string, unknown>)._genScenarioResponse = {
      yamlContent: GEN_SCENARIO_YAML,
      runDefaults: null,
    };

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { hook } = memoryLocation({ path: "/scenarios/scn-gen/edit" });
    render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <Route path="/scenarios/:id/edit" component={ScenarioBuilder} />
        </Router>
      </QueryClientProvider>,
    );

    // Wait for the generator YAML textarea to appear (signals the builder is loaded).
    await waitFor(() => {
      const allTextareas = document.querySelectorAll("textarea");
      const found = Array.from(allTextareas).find(
        (t) => t.value.includes("generators:"),
      );
      expect(found).toBeTruthy();
    }, { timeout: 3000 });

    // PropertiesPanel must NOT be rendered for generator scenarios (D-08).
    // The panel's labeled fields (VCN count, CSMS URL) must not appear in the DOM.
    expect(screen.queryByText(/^vcn count$/i)).toBeNull();
    expect(screen.queryByText(/^csms url$/i)).toBeNull();
  });

  it("Test 8 (51-06): localStorage vcn-bench.builder.activeTab = 'yaml' opens the YAML tab on mount", async () => {
    // Set the persisted active-tab key (PD-51-07) so the YAML tab is active on mount.
    localStorage.setItem("vcn-bench.builder.activeTab", "yaml");

    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /^yaml/i })).toHaveAttribute("aria-selected", "true");
      expect(document.querySelector('[data-testid="yaml-viewer-editor"]')).toBeTruthy();
    });

    localStorage.removeItem("vcn-bench.builder.activeTab");
  });

  it("Test 9 (51-06): with no activeTab key, Fleet tab is active and the YAML editor container is absent", async () => {
    localStorage.removeItem("vcn-bench.builder.activeTab");

    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /^fleet/i })).toHaveAttribute("aria-selected", "true");
    });

    // Editor container must NOT be present — the YAML tab is not active.
    expect(
      document.querySelector('[data-testid="yaml-viewer-editor"]'),
    ).toBeNull();
  });
});

// ── Plan 51-09 Task 3: every authoring entry point stays reachable ──────────
// Prohibition (must_haves): the reskin must not silently remove an authoring
// capability the Builder has today. Walks every entry point named in the
// plan's Task 3 behaviour list on the real, mounted page.
describe("ScenarioBuilder authoring entry-point reachability (Plan 51-09 Task 3)", () => {
  it('"+ Charging session" and "+ Site limit" are reachable in Fleet mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    expect(screen.getByRole("button", { name: /\+ charging session/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /\+ site limit/i })).toBeTruthy();
  });

  it("the CSMS palette (Session / Setpoint / Enroll) is reachable after switching mode", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("radio", { name: "CSMS injection" }));

    expect(screen.getByRole("button", { name: /^session$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^setpoint$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^enroll$/i })).toBeTruthy();
  });

  it('"Import YAML" opens its dialog', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Import YAML" }));
    expect(await screen.findByText("Import YAML Scenario")).toBeTruthy();
  });

  it('"Export YAML" opens its dialog', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Export YAML" }));
    expect(await screen.findByRole("heading", { name: "Export YAML" })).toBeTruthy();
  });

  it('"Injection limits from CSV" opens the disaggregation dialog', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("button", { name: "Injection limits from CSV" }));
    expect(await screen.findByText("CSMS Injection: Scheduled Setpoints")).toBeTruthy();
  });

  it('"Fleet from load profile" links to the standalone page', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const link = screen.getByRole("link", { name: /fleet from load profile/i });
    expect(link.getAttribute("href")).toBe("/scenarios/fleet-from-profile");
  });

  it("the generator raw-YAML textarea is reachable for a generator scenario", async () => {
    (globalThis as Record<string, unknown>)._genScenarioResponse = {
      yamlContent: GEN_SCENARIO_YAML,
      runDefaults: null,
    };
    renderBuilderEdit("scn-gen");

    await waitFor(() => {
      const found = Array.from(document.querySelectorAll("textarea")).find((t) =>
        t.value.includes("generators:"),
      );
      expect(found).toBeTruthy();
    });
  });

  it('the "EV models" and "Identities" tabs are reachable', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("tab", { name: /^ev models/i }));
    await waitFor(() => {
      expect(screen.getByText("Cohort default")).toBeTruthy();
    });

    await user.click(screen.getByRole("tab", { name: /^identities/i }));
    await waitFor(() => {
      expect(screen.getByText("Prefix")).toBeTruthy();
    });
  });

  it('"Run scenario" opens the run modal', async () => {
    const user = userEvent.setup();
    // scn-clean (model.nominal_voltage_v set) so Run scenario is enabled.
    const yamlContent = `name: test-scenario
version: '1.0'
vcn_cohort:
  count: 1
model:
  nominal_voltage_v: 240
timeline: []
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-run-reachable",
      yamlContent,
    };
    renderBuilderEdit("scn-run-reachable");

    const runButton = await screen.findByRole("button", { name: "Run scenario" });
    expect((runButton as HTMLButtonElement).disabled).toBe(false);
    await user.click(runButton);
    expect(await screen.findByText("Run Scenario")).toBeTruthy();
  });
});

// ── Plan 51-08 Task 1: select-only timeline → Inspector column (D-03) ────────
// Real Inspector + real SiteLimitBlockEditor/FleetSessionBlockEditor are
// mounted here — only ScenarioTimeline itself is stubbed (above), with the
// stub exposing one "select {label}" button per block so these tests can
// drive `onBlockClick` without the real drag/resize machinery. The REAL
// timeline → Inspector path (review finding 51-08 HIGH) is proven separately
// in builder.integration.test.tsx.
describe("ScenarioBuilder Inspector wiring (Plan 51-08 Task 1, D-03)", () => {

  it("selecting a site-limit block shows the Inspector with kind 'Site limit'; Save updates it; Close hides it; Delete removes it", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Nothing selected yet — the Inspector is not in the DOM at all.
    expect(screen.queryByRole("complementary", { name: /inspector/i })).toBeNull();

    // "+ Site limit" selects the new block itself (SB27) — no manual select needed.
    await addSiteLimit(user);
    await screen.findByRole("button", { name: /^select .*kW$/i });

    const aside = inspectorAside();
    expect(within(aside).getByText(/^site limit$/i)).toBeTruthy();

    // Change the limit via the Inspector's inline SiteLimitBlockEditor and Save.
    const kwField = within(aside).getByLabelText(/site limit \(kw\)/i);
    await user.clear(kwField);
    await user.type(kwField, "99");
    await user.click(within(aside).getByRole("button", { name: /^save$/i }));

    // The timeline stub's select button label reflects the updated block.
    expect(await screen.findByRole("button", { name: /^select 99 kW$/i })).toBeTruthy();

    // Close inspector.
    await user.click(within(inspectorAside()).getByRole("button", { name: /close inspector/i }));
    expect(screen.queryByRole("complementary", { name: /inspector/i })).toBeNull();

    // Re-select, then Delete removes the block and hides the Inspector.
    await user.click(screen.getByRole("button", { name: /^select 99 kW$/i }));
    await user.click(within(inspectorAside()).getByRole("button", { name: /^delete$/i }));

    expect(screen.queryByRole("complementary", { name: /inspector/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^select 99 kW$/i })).toBeNull();
  });

  it("the body grid gains a 340px Inspector track only at >= 1100px; nothing selected renders no Inspector", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const grid = document.querySelector(".grid.items-start.gap-5.pt-4") as HTMLElement;
    expect(grid).toBeTruthy();
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");
    expect(screen.queryByRole("complementary", { name: /inspector/i })).toBeNull();

    // "+ Site limit" selects the new block itself (SB27) — no manual select needed.
    await addSiteLimit(user);
    await screen.findByRole("button", { name: /^select .*kW$/i });

    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr) 340px");
    expect(screen.getByRole("complementary", { name: /inspector/i })).toBeTruthy();
  });

  it("below 1100px the grid collapses to a single track even with a block selected", async () => {
    setViewportWidth(1000);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await addSiteLimit(user);
    await screen.findByRole("button", { name: /^select .*kW$/i });

    const grid = document.querySelector(".grid.items-start.gap-5.pt-4") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");
  });

  it("handleUpdateBlock forwards opts: a 3-keystroke Inspector edit undoes in one step (F024)", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Switch to CSMS injection mode and add a Setpoint block (default kw: 10)
    // — a live-field (coalesced) Inspector branch, unlike the Save-gated
    // duration editors used above.
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    await user.click(screen.getByRole("button", { name: /^setpoint$/i }));

    // "+ Setpoint" selects the new block itself (same addBlock path as SB26/SB27)
    // — no manual select needed.
    await screen.findByRole("button", { name: /^select setpoint 10kw$/i });

    const aside = inspectorAside();
    const kwField = within(aside).getByLabelText(/^kw$/i) as HTMLInputElement;
    expect(kwField.value).toBe("10");

    await user.clear(kwField);
    await user.type(kwField, "1");
    await user.type(kwField, "2");
    await user.type(kwField, "3");
    await user.tab(); // blur -> onEndCoalesce

    await waitFor(() => {
      expect((within(inspectorAside()).getByLabelText(/^kw$/i) as HTMLInputElement).value).toBe("123");
    });

    // One Undo restores the pre-edit value — proving the coalesceKey opts
    // were forwarded all the way to useBuilderHistory's setState.
    await user.click(screen.getByRole("button", { name: /^undo/i }));

    await waitFor(() => {
      expect((within(inspectorAside()).getByLabelText(/^kw$/i) as HTMLInputElement).value).toBe("10");
    });
  });
});

// ── Plan 51-08 Task 2: Script panel + shared hover/pin/focus state (D-02) ────
// ScriptPanel is NOT mocked here — only ScenarioTimeline and DemandEnvelopeChart
// are (both record their latest props via mockCaptures), so these tests prove
// the real Script panel's hover/click events reach the shared handlers and are
// forwarded, unmodified in identity where relevant, to both consumers.
describe("ScenarioBuilder Script panel + shared hover/pin state (Plan 51-08 Task 2, D-02)", () => {
  function scriptRegion(): HTMLElement {
    return screen.getByRole("region", { name: /^script$/i });
  }

  it("the Script button (aria-pressed) opens the panel as the first 300px grid track at >=1100px; pressing again closes it", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const scriptBtn = screen.getByRole("button", { name: /^script$/i });
    expect(scriptBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(/every event in order/i)).toBeNull();

    const grid = document.querySelector(".grid.items-start.gap-5.pt-4") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");

    await user.click(scriptBtn);

    expect(scriptBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/every event in order/i)).toBeTruthy();
    expect(grid.style.gridTemplateColumns).toBe("300px minmax(0,1fr)");
    // The Script panel is the grid's first track.
    expect(grid.children[0].textContent).toContain("Every event in order");

    await user.click(scriptBtn);

    expect(scriptBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(/every event in order/i)).toBeNull();
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");
  });

  it("hovering a Script row sets hoverTimeMs on both ScenarioTimeline and DemandEnvelopeChart; a null hover clears it while unpinned", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addChargingSession(user);

    await user.click(screen.getByRole("button", { name: /^script$/i }));
    const row = within(scriptRegion()).getAllByRole("button")[0];

    fireEvent.mouseEnter(row);
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.hoverTimeMs).not.toBeNull();
    });
    expect(mockCaptures.chartProps?.hoverTimeMs).toBe(mockCaptures.timelineProps?.hoverTimeMs);

    fireEvent.mouseLeave(row);
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.hoverTimeMs).toBeNull();
    });
    expect(mockCaptures.chartProps?.hoverTimeMs).toBeNull();
  });

  it("clicking a Script row pins hoverTimeMs/focusTimeMs and selects its block (opens the Inspector); a later hover unpins and clears focusTimeMs", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addChargingSession(user);

    await user.click(screen.getByRole("button", { name: /^script$/i }));
    const row = within(scriptRegion()).getAllByRole("button")[0];

    await user.click(row);

    await waitFor(() => {
      expect(mockCaptures.timelineProps?.focusTimeMs).not.toBeNull();
    });
    expect(mockCaptures.timelineProps?.hoverTimeMs).toBe(mockCaptures.timelineProps?.focusTimeMs);
    expect(inspectorAside()).toBeTruthy();

    // A null hover (mouse leaving the pinned row) must NOT clear the pin.
    fireEvent.mouseLeave(row);
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.hoverTimeMs).not.toBeNull();
      expect(mockCaptures.timelineProps?.focusTimeMs).not.toBeNull();
    });

    // A later non-null hover (from the mocked timeline) unpins and clears focus.
    const hoverBtn = within(screen.getByTestId("scenario-timeline-stub")).getByRole("button", {
      name: /hover 5s/i,
    });
    await user.click(hoverBtn);

    await waitFor(() => {
      expect(mockCaptures.timelineProps?.focusTimeMs).toBeNull();
      expect(mockCaptures.timelineProps?.hoverTimeMs).toBe(5000);
    });
  });

  it("hovering and pinning a Script row creates no undo-able history entry", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Dismissing the template screen itself pushes one history entry (the
    // pre-select blank state). Drain to a canonical disabled baseline before
    // measuring, so later assertions aren't polluted by that unrelated entry.
    const undoBtn = () => screen.getByRole("button", { name: /^undo/i });
    while (!(undoBtn() as HTMLButtonElement).disabled) {
      await user.click(undoBtn());
    }
    expect(undoBtn()).toBeDisabled();

    await addChargingSession(user);
    expect(undoBtn()).toBeEnabled();

    await user.click(screen.getByRole("button", { name: /^script$/i }));
    const row = within(scriptRegion()).getAllByRole("button")[0];
    fireEvent.mouseEnter(row);
    await user.click(row);
    fireEvent.mouseLeave(row);

    // From the disabled baseline, adding one block is exactly one undo-able
    // step. A single Undo click returning to disabled proves the hover + pin
    // above added zero additional history entries (T-51-17: hover/pin never
    // touch useBuilderHistory's setState).
    await user.click(undoBtn());
    await waitFor(() => {
      expect(undoBtn()).toBeDisabled();
    });
  });

  it("ScenarioTimeline's overviewSeries is literally buildPreviewSeries(envelope.buckets, state.blocks, state.vcnCount)'s return value", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addChargingSession(user);

    // Poll until the tree settles: each retry re-reads the LAST
    // buildPreviewSeries call's return value, so a late re-render (e.g. the
    // /api/models fetch resolving) that produces a newer object doesn't race
    // a one-shot snapshot taken too early.
    await waitFor(() => {
      const lastResult = mockCaptures.buildPreviewSeries.mock.results.at(-1)?.value;
      expect(lastResult).toBeTruthy();
      expect(mockCaptures.timelineProps?.overviewSeries).toBe(lastResult);
    });
  });

  it("dedupe (review finding 51-08 LOW): the mocked timeline's 'hover 5s' button pressed twice re-renders once; pressing it after a pin still unpins", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    const hoverBtn = within(screen.getByTestId("scenario-timeline-stub")).getByRole("button", {
      name: /hover 5s/i,
    });

    const countBefore = mockCaptures.timelineRenderCount;
    await user.click(hoverBtn);
    const countAfterFirst = mockCaptures.timelineRenderCount;
    expect(countAfterFirst).toBe(countBefore + 1);

    // Same value (5000) while unpinned is a no-op — handleHoverTime's early
    // return means no setState call fires at all, so no re-render occurs.
    await user.click(hoverBtn);
    expect(mockCaptures.timelineRenderCount).toBe(countAfterFirst);

    // Pin via a real Script row, then press hover-5s again: must unpin
    // (focusTimeMs -> null) even though hoverTimeMs stays 5000.
    await addChargingSession(user);
    await user.click(screen.getByRole("button", { name: /^script$/i }));
    const row = within(scriptRegion()).getAllByRole("button")[0];
    await user.click(row);
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.focusTimeMs).not.toBeNull();
    });

    await user.click(hoverBtn);
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.focusTimeMs).toBeNull();
      expect(mockCaptures.timelineProps?.hoverTimeMs).toBe(5000);
    });
  });
});

// ── Plan 51-08 Task 3: responsive contract (label column, side-panel stack) ──
describe("ScenarioBuilder responsive contract (Plan 51-08 Task 3)", () => {
  function grid(): HTMLElement {
    return document.querySelector(".grid.items-start.gap-5.pt-4") as HTMLElement;
  }

  it("at >= SIDE_PANELS_STACK_BELOW with Script open and a block selected, the grid is '300px minmax(0,1fr) 340px'", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addSiteLimit(user);
    await screen.findByRole("button", { name: /^select .*kW$/i });
    await user.click(screen.getByRole("button", { name: /^script$/i }));

    expect(grid().style.gridTemplateColumns).toBe("300px minmax(0,1fr) 340px");
  });

  it("below SIDE_PANELS_STACK_BELOW the grid collapses to a single track with both panels open, in Script / timeline / Inspector DOM order", async () => {
    setViewportWidth(1000);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addSiteLimit(user);
    await screen.findByRole("button", { name: /^select .*kW$/i });
    await user.click(screen.getByRole("button", { name: /^script$/i }));

    const g = grid();
    expect(g.style.gridTemplateColumns).toBe("minmax(0,1fr)");
    expect(g.children).toHaveLength(3);
    expect(g.children[0].textContent).toContain("Every event in order");
    expect(
      within(g.children[1] as HTMLElement).getByTestId("scenario-timeline-stub"),
    ).toBeTruthy();
    expect(g.children[2]).toBe(screen.getByRole("complementary", { name: /inspector/i }));
  });

  it("below PHONE_BELOW (500px), the timeline and both charts receive labelWidth 112", async () => {
    setViewportWidth(500);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Fleet mode (default) mounts ScenarioTimeline + DemandEnvelopeChart.
    await waitFor(() => {
      expect(mockCaptures.timelineProps?.labelWidth).toBe(112);
      expect(mockCaptures.chartProps?.labelWidth).toBe(112);
    });

    // CSMS Injection mode mounts PhysicsPreviewChart instead.
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    await waitFor(() => {
      expect(mockCaptures.physicsPreviewProps?.labelWidth).toBe(112);
    });
  });

  it("at or above PHONE_BELOW (800px), the timeline and both charts receive labelWidth 190", async () => {
    setViewportWidth(800);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await waitFor(() => {
      expect(mockCaptures.timelineProps?.labelWidth).toBe(190);
      expect(mockCaptures.chartProps?.labelWidth).toBe(190);
    });

    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    await waitFor(() => {
      expect(mockCaptures.physicsPreviewProps?.labelWidth).toBe(190);
    });
  });

  it("a resize event re-computes both the grid columns and labelWidth (useViewportWidth listener)", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await waitFor(() => {
      expect(mockCaptures.timelineProps?.labelWidth).toBe(190);
    });
    expect(grid().style.gridTemplateColumns).toBe("minmax(0,1fr)");

    act(() => {
      setViewportWidth(500);
      window.dispatchEvent(new Event("resize"));
    });

    await waitFor(() => {
      expect(mockCaptures.timelineProps?.labelWidth).toBe(112);
    });
    expect(grid().style.gridTemplateColumns).toBe("minmax(0,1fr)");
  });
});
