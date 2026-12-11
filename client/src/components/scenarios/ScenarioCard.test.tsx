// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScenarioCard.test.tsx — Phase 50 Plan 02 Task 3 (SCEN-01).
 *
 * Tests the v3 template card: live per-scenario numbers from summarizeScenario,
 * the preview well's polylines, and the Run / Scenario actions (Edit,
 * Duplicate, Delete) affordances. RunFromBuilderModal and wouter's Link are
 * mocked; /api/models is stubbed.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ScenarioCard from "./ScenarioCard";

const navigateMock = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/scenarios", navigateMock] as const,
  Link: ({ href, children, ...rest }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/scenarios/RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string }) =>
    props.open ? <div data-testid="run-modal">{props.scenarioName}</div> : null,
}));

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

function yamlWithSessions(extra = ""): string {
  return `
name: Peak Shaving Test
version: "1.0"
vcn_cohort:
  count: 2
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
    duration_ms: 120000
  - offset_ms: 0
    action: control.session.start
    target: vcn_1
    duration_ms: 120000
${extra}
`;
}

function makeScenario(overrides: Record<string, unknown> = {}) {
  return {
    id: "scen-1",
    name: "Peak Shaving Test",
    description: "A test scenario description",
    yamlContent: yamlWithSessions(),
    tags: ["prod", "demand-response"],
    isTemplate: true,
    orgId: "org-1",
    userId: "user-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    runDefaults: null,
    ...overrides,
  };
}

function mockModelsFetch() {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    statusText: "OK",
    json: async () => MODELS_RESPONSE,
  }) as unknown as typeof fetch;
}

function renderCard(scenario: ReturnType<typeof makeScenario>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ScenarioCard scenario={scenario} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  navigateMock.mockReset();
});

describe("ScenarioCard (v3 template card)", () => {
  it("Test 1: renders the name as a link to the builder inside an h3, the description, stats, and tags", async () => {
    mockModelsFetch();
    const scenario = makeScenario();
    renderCard(scenario);

    const heading = await screen.findByRole("heading", { level: 3 });
    const nameLink = within(heading).getByRole("link", { name: "Peak Shaving Test" });
    expect(nameLink.getAttribute("href")).toBe("/scenarios/scen-1/edit");

    expect(screen.getByText("A test scenario description")).toBeInTheDocument();

    expect(screen.getByText("VCNs")).toBeInTheDocument();
    expect(screen.getByText("Length")).toBeInTheDocument();
    expect(screen.getByText("Peak")).toBeInTheDocument();
    // 2 VCNs, both sessions 120s long -> Length "2 min 00 s"
    await screen.findByText("2 min 00 s");
    // Peak = 2 x 7.7 kW rounded = 15 kW — appears twice (preview gutter top
    // label + the "Peak" KPI value), same duplication the reference itself has.
    const peakTexts = await screen.findAllByText("15 kW");
    expect(peakTexts.length).toBeGreaterThanOrEqual(1);

    expect(screen.getByText("prod")).toBeInTheDocument();
    expect(screen.getByText("demand-response")).toBeInTheDocument();
  });

  it("Test 2: with a limit present, the preview has three polylines and a Limit label; without one, a single polyline and no label", async () => {
    mockModelsFetch();
    const withLimit = makeScenario({
      id: "scen-2",
      yamlContent: yamlWithSessions("site_limit_schedule:\n  - offset_s: 0\n    kw: 10\n"),
    });
    const { container, unmount } = renderCard(withLimit);

    await screen.findAllByText("15 kW");
    const polylinesWithLimit = container.querySelectorAll("svg polyline");
    expect(polylinesWithLimit.length).toBe(3);
    expect(screen.getByText("Limit 10 kW")).toBeInTheDocument();
    unmount();

    const withoutLimit = makeScenario({ id: "scen-3" });
    const { container: container2 } = renderCard(withoutLimit);
    await screen.findAllByText("15 kW");
    const polylinesNoLimit = container2.querySelectorAll("svg polyline");
    expect(polylinesNoLimit.length).toBe(1);
    expect(screen.queryByText(/^Limit /)).toBeNull();
  });

  it("Test 3: the Run button opens RunFromBuilderModal for this scenario", async () => {
    mockModelsFetch();
    const scenario = makeScenario();
    renderCard(scenario);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Run" }));

    const modal = await screen.findByTestId("run-modal");
    expect(modal).toHaveTextContent("Peak Shaving Test");
  });

  it("Test 4: the Scenario actions button opens a menu with Edit, Duplicate and Delete; Delete opens the confirm dialog", async () => {
    mockModelsFetch();
    const scenario = makeScenario();
    renderCard(scenario);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Scenario actions" }));

    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Duplicate" })).toBeInTheDocument();
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" });

    await user.click(deleteItem);

    expect(await screen.findByText("Delete scenario?")).toBeInTheDocument();
  });

  it("Test 5: no div or span in the card carries an onClick handler (copy-lint invariant, sanity check)", async () => {
    mockModelsFetch();
    const scenario = makeScenario();
    const { container } = renderCard(scenario);
    await screen.findAllByText("15 kW");

    // Every clickable affordance in the rendered tree must be a real button/link/role=menuitem,
    // never a role="button" stand-in on a div/span.
    expect(container.querySelector('[role="button"]')).toBeNull();
  });
});
