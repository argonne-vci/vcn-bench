// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScenarioBuilder — real-component integration tests (Plan 51-08, review
 * finding 51-08 HIGH).
 *
 * builder.test.tsx mocks ScenarioTimeline, DemandEnvelopeChart and
 * PhysicsPreviewChart at file level, so its tests cannot prove the live
 * selection → Inspector or hover → chart paths actually work end to end.
 * This file renders the REAL ScenarioTimeline, Inspector, ScriptPanel,
 * DemandEnvelopeChart, BuilderTabs and TimelineToolbar. It stubs only:
 *   - dnd-timeline (the same TimelineContext/useTimelineContext mock
 *     ScenarioTimeline.test.tsx uses, copied verbatim)
 *   - useContainerWidth (DemandEnvelopeChart.test.tsx's fixed-800px pattern)
 *   - usePhysicsPreview (network) and use-toast
 *   - global.fetch (/api/models — same MODELS_RESPONSE as builder.test.tsx)
 *   - getBoundingClientRect, so the real timeline/track elements report
 *     non-zero geometry in jsdom
 *
 * It does NOT mock ScenarioTimeline, Inspector, ScriptPanel or
 * DemandEnvelopeChart — a failure anywhere in the real
 * click → onBlockClick → selectedBlockId → Inspector path, a missing `opts`
 * forward in handleUpdateBlock, or a broken hover → chart wire must turn
 * this file red even when builder.test.tsx's mocked tests stay green.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

void React;

// ── dnd-timeline (copied verbatim from ScenarioTimeline.test.tsx) ───────────
vi.mock("dnd-timeline", async () => {
  const ReactModule = await import("react");
  type Range = { start: number; end: number };
  const TimelineContextValue = ReactModule.createContext<{
    range: Range;
    setTimelineRef: (node: HTMLDivElement | null) => void;
  }>({
    range: { start: 0, end: 60_000 },
    setTimelineRef: () => undefined,
  });

  return {
    TimelineContext: ({
      range,
      children,
    }: {
      range: Range;
      children: React.ReactNode;
    }) => (
      <TimelineContextValue.Provider
        value={{ range, setTimelineRef: () => undefined }}
      >
        {children}
      </TimelineContextValue.Provider>
    ),
    useTimelineContext: () => ReactModule.useContext(TimelineContextValue),
  };
});

// useContainerWidth relies on ResizeObserver, which jsdom doesn't implement —
// same fixed-800px stub DemandEnvelopeChart.test.tsx uses.
vi.mock("@/components/scenarios/preview/useContainerWidth", () => ({
  useContainerWidth: () => [{ current: null }, 800],
}));

vi.mock("@/components/scenarios/preview/usePhysicsPreview", () => ({
  usePhysicsPreview: () => ({ points: [], isLoading: false, error: null }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

// Plan "Identities tab round-trip" regression test needs to load an existing
// non-generator scenario by id (GET) and then observe the body of the
// subsequent save (PUT) — `_customScenarioResponse`, same pattern as
// builder.test.tsx, keyed off a global so the module-level mock factory
// (hoisted above any per-test setup) can see it.
vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: vi.fn(async (method: string, url: string, _body?: unknown) => {
      const customResp = (globalThis as Record<string, unknown>)._customScenarioResponse as
        | { id: string; yamlContent: string }
        | undefined;
      if (method === "GET" && customResp && url === `/api/scenarios/db/${customResp.id}`) {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "scn-test" }), { status: 200 });
    }),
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
  ],
};

const { default: ScenarioBuilder } = await import("./builder.js");

beforeEach(() => {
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

  // jsdom reports every element's geometry as all-zero. The real timeline's
  // own hover/drag math needs the scroll area and the per-row track elements
  // to report real pixel geometry — labelWidth 190, track width 810.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function getRect(this: HTMLElement) {
      if (this.matches('[data-testid="timeline-scroll-area"]')) {
        return {
          x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 80,
          width: 1000, height: 80, toJSON: () => ({}),
        };
      }
      if (this.hasAttribute("data-timeline-track")) {
        return {
          x: 190, y: 0, left: 190, top: 0, right: 1000, bottom: 80,
          width: 810, height: 80, toJSON: () => ({}),
        };
      }
      return {
        x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0,
        width: 0, height: 0, toJSON: () => ({}),
      };
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem("vcn-bench.builder.activeTab");
});

function renderBuilder() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const { hook } = memoryLocation({ path: "/scenarios/new" });
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <ScenarioBuilder />
      </Router>
    </QueryClientProvider>,
  );
}

/** Edit-mode render — needs a real <Route :id> so useParams picks up editingId. */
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

async function dismissTemplateScreen(user: ReturnType<typeof userEvent.setup>) {
  const blank = await screen.findByText(/blank scenario/i);
  await user.click(blank);
}

function inspectorAside(): HTMLElement {
  return screen.getByRole("complementary", { name: /inspector/i });
}

function realBar(): HTMLElement {
  const bar = document.querySelector("[data-block-id]");
  if (!bar) throw new Error("No real [data-block-id] bar found in the DOM");
  return bar as HTMLElement;
}

describe("ScenarioBuilder real-component integration (Plan 51-08 Task 1, review finding 51-08 HIGH)", () => {
  it("Fleet flow: real bar select → Inspector Save moves the bar → Undo restores → Delete removes it", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    // Add a charging session via the REAL toolbar popover.
    await user.click(screen.getByRole("button", { name: /\+ charging session/i }));
    const addPopover = screen.getByText(/^add charging session$/i).parentElement as HTMLElement;
    await user.click(within(addPopover).getByRole("button", { name: /^save$/i }));

    // "+ Charging session" selects the new bar itself (SB26) — no manual click needed.
    await waitFor(() => expect(document.querySelector("[data-block-id]")).toBeTruthy());
    const beforeWidth = realBar().style.width;

    const aside = inspectorAside();
    expect(within(aside).getByText(/^charging session$/i)).toBeTruthy();

    const departureField = within(aside).getByLabelText(/departure \(min\)/i) as HTMLInputElement;
    expect(departureField.value).toBe("60");
    await user.clear(departureField);
    await user.type(departureField, "90");
    await user.click(within(aside).getByRole("button", { name: /^save$/i }));

    // The REAL bar's geometry changed, and the aside reflects the new value.
    await waitFor(() => {
      expect(realBar().style.width).not.toBe(beforeWidth);
    });
    expect(
      (within(inspectorAside()).getByLabelText(/departure \(min\)/i) as HTMLInputElement).value,
    ).toBe("90");

    // One Undo restores the original departure.
    await user.click(screen.getByRole("button", { name: /^undo/i }));
    await waitFor(() => {
      expect(
        (within(inspectorAside()).getByLabelText(/departure \(min\)/i) as HTMLInputElement).value,
      ).toBe("60");
    });

    // Delete removes the bar and closes the Inspector.
    await user.click(within(inspectorAside()).getByRole("button", { name: /^delete$/i }));
    expect(document.querySelector("[data-block-id]")).toBeNull();
    expect(screen.queryByRole("complementary", { name: /inspector/i })).toBeNull();
  });

  it("CSMS flow: real setpoint bar select → coalesced kW keystrokes undo in one step (51-04 opts coupling)", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);

    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    await user.click(screen.getByRole("button", { name: /^setpoint$/i }));

    // "+ Setpoint" selects the new bar itself (same addBlock path as SB26/SB27)
    // — no manual click needed.
    await waitFor(() => expect(document.querySelector("[data-block-id]")).toBeTruthy());

    const aside = inspectorAside();
    expect(within(aside).getByText(/^setpoint$/i)).toBeTruthy();

    const kwField = within(aside).getByLabelText(/^kw$/i) as HTMLInputElement;
    expect(kwField.value).toBe("10");

    await user.clear(kwField);
    await user.type(kwField, "1");
    await user.type(kwField, "2");
    await user.type(kwField, "3");
    await user.tab();

    await waitFor(() => {
      expect((within(inspectorAside()).getByLabelText(/^kw$/i) as HTMLInputElement).value).toBe("123");
    });

    // A single Undo reverts the whole coalesced run — proving builder.tsx
    // forwards Inspector's { coalesceKey } opts through to useBuilderHistory.
    await user.click(screen.getByRole("button", { name: /^undo/i }));
    await waitFor(() => {
      expect((within(inspectorAside()).getByLabelText(/^kw$/i) as HTMLInputElement).value).toBe("10");
    });
  });
});

/** Adds a fleet charging-session block via the REAL toolbar popover. */
async function addChargingSession(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /\+ charging session/i }));
  const popover = screen.getByText(/^add charging session$/i).parentElement as HTMLElement;
  await user.click(within(popover).getByRole("button", { name: /^save$/i }));
}

function powerPreviewHoverBox(): HTMLElement | null {
  return document.querySelector('[data-testid="power-preview-hover-box"]');
}

// ── Plan 51-08 Task 2: real hover/Script → real Power preview chart ─────────
// These flows prove the shared hoverTimeMs/focusTimeMs wiring end to end with
// NOTHING mocked between the event source and the chart: the real
// ScenarioTimeline (or real ScriptPanel) → builder.tsx's handleHoverTime/
// handlePin → the real DemandEnvelopeChart. The chart's hover box is driven
// purely by its externally-lifted `hoverTimeMs` prop (DemandEnvelopeChart.tsx
// D-02), so these tests never depend on Recharts' own onMouseMove computing
// anything inside jsdom's unlaid-out SVG.
describe("ScenarioBuilder real hover/Script -> real Power preview chart (Plan 51-08 Task 2)", () => {
  it("Hover flow: a real mousemove on the timeline track sets hoverTimeMs that the real DemandEnvelopeChart renders as its hover box", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addChargingSession(user);

    // The hover box only renders once the chart has left its empty-state
    // placeholder (DemandEnvelopeChart.tsx: hasBuckets && containerWidth>0).
    await waitFor(() => {
      expect(screen.queryByText(/add charging sessions to preview demand/i)).toBeNull();
    });

    const scrollArea = screen.getByTestId("timeline-scroll-area");
    // handleBodyMouseMove/handleBodyMouseLeave are attached to the scroll
    // area's own parent (ScenarioTimeline.tsx); mousemove bubbles so firing
    // on the scroll area itself reaches it, but mouseleave does NOT bubble —
    // fire both on the actual listening element to avoid relying on bubbling
    // semantics for the non-bubbling event.
    const timelinePanel = scrollArea.parentElement as HTMLElement;

    // trackLeft = scrollArea.rect.left(0) + labelWidth(190) = 190;
    // trackWidth = scrollArea.rect.width(1000) - 190 = 810. clientX at the
    // track's midpoint (fraction 0.5).
    fireEvent.mouseMove(timelinePanel, { clientX: 190 + 0.5 * 810 });

    await waitFor(() => {
      const hoverBox = powerPreviewHoverBox();
      expect(hoverBox).toBeTruthy();
      expect(within(hoverBox as HTMLElement).getByText("Active sessions")).toBeTruthy();
    });

    fireEvent.mouseLeave(timelinePanel);
    await waitFor(() => {
      expect(powerPreviewHoverBox()).toBeNull();
    });
  });

  it("Script flow: hovering a real Script row shows the Power preview hover box; clicking pins it, opens the Inspector, and the pin survives mouseLeave", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await dismissTemplateScreen(user);
    await addChargingSession(user);

    await waitFor(() => {
      expect(screen.queryByText(/add charging sessions to preview demand/i)).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: /^script$/i }));
    const region = screen.getByRole("region", { name: /^script$/i });
    const row = within(region).getAllByRole("button")[0];

    fireEvent.mouseEnter(row);
    await waitFor(() => {
      expect(powerPreviewHoverBox()).toBeTruthy();
    });

    await user.click(row);
    expect(inspectorAside()).toBeTruthy();

    // The pin survives the pointer leaving the row — the hover box stays.
    fireEvent.mouseLeave(row);
    await waitFor(() => {
      expect(powerPreviewHoverBox()).toBeTruthy();
    });
  });
});

// ── Identities tab round-trip regression (partner CSMS smoke-test incident) ─
// Per-VCN charge box identity overrides set in the Identities tab only
// persisted for generator scenarios (saved via raw YAML). A plain hand-built
// scenario (no `generators:` key, like the partner CSMS smoke test) had its edits
// silently discarded on Save, because BuilderState carried no field for them
// — the partner CSMS then rejected the run's charge box identities as unregistered.
// cbidOverrides is now a first-class BuilderState field (scenarioBuilder.ts)
// so builderStateToYaml actually emits it; this test drives the real
// FleetCbidPicker UI and asserts the saved payload.
describe("ScenarioBuilder Identities tab -> Save (non-generator scenario round-trip)", () => {
  it("setting a per-VCN override in the Identities tab survives Save for a hand-built scenario", async () => {
    const user = userEvent.setup();
    const yamlContent = `name: test-scenario
version: '1.0'
adapter:
  type: ocpp16j
  options:
    csms_url: ws://localhost:9000
vcn_cohort:
  count: 2
model:
  nominal_voltage_v: 240
timeline: []
`;
    (globalThis as Record<string, unknown>)._customScenarioResponse = {
      id: "scn-cbid",
      yamlContent,
    };
    renderBuilderEdit("scn-cbid");

    const identitiesTab = await screen.findByRole("tab", { name: /^identities/i });
    await user.click(identitiesTab);

    const identityInput = (await screen.findByLabelText(
      "Charge box identity for VCN 0",
    )) as HTMLInputElement;
    await user.clear(identityInput);
    await user.type(identityInput, "PARTNER_CSMS_REAL_001");
    await user.tab();

    const saveButton = await screen.findByRole("button", { name: "Save Scenario" });
    await waitFor(() => expect((saveButton as HTMLButtonElement).disabled).toBe(false));
    await user.click(saveButton);

    const { apiRequest } = await import("@/lib/queryClient");
    await waitFor(() => {
      const saveCall = vi
        .mocked(apiRequest)
        .mock.calls.find(
          ([method, url]) => method === "PUT" && url === "/api/scenarios/db/scn-cbid",
        );
      expect(saveCall).toBeTruthy();
    });

    const saveCall = vi
      .mocked(apiRequest)
      .mock.calls.find(
        ([method, url]) => method === "PUT" && url === "/api/scenarios/db/scn-cbid",
      )!;
    const payload = saveCall[2] as { yamlContent: string };
    expect(payload.yamlContent).toContain("cbid_overrides");
    expect(payload.yamlContent).toContain("vcn_0");
    expect(payload.yamlContent).toContain("PARTNER_CSMS_REAL_001");
  });
});
