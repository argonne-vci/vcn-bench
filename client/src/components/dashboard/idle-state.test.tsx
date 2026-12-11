// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { IdleState } from "./idle-state.js";

void React;

const navigate = vi.fn();

vi.mock("wouter", () => ({
  useLocation: () => ["/", navigate],
  Link: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={href as string} {...rest}>
      {children as React.ReactNode}
    </a>
  ),
}));

vi.mock("@/components/scenarios/RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string; evModelConfig?: unknown }) =>
    props.open ? (
      <div data-testid="run-modal" data-ev-model-config={JSON.stringify(props.evModelConfig ?? null)}>
        {props.scenarioName}
      </div>
    ) : null,
}));

beforeEach(() => {
  navigate.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderIdleState() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <IdleState />
    </QueryClientProvider>,
  );
}

const SAMPLE_RUN = {
  id: "60e84d4f-1b5e-45db-a7db-84de19673105",
  scenarioName: "DR Window, 240 VCN",
  status: "completed",
  vcnCount: 240,
  durationSeconds: 300,
  completedAt: new Date().toISOString(),
  scenarioId: null as string | null,
};

/** A saved evModelConfig — overrides make it non-default per isDefaultEvModelConfig. */
const SAMPLE_EV_MODEL_CONFIG = {
  default: "Chevy_Bolt_2017",
  overrides: { "0": "Toyota_Prius-Prime_2024" },
  seed: 676910,
  pool: null as string[] | null,
};

const SAMPLE_SCENARIO = {
  id: "scn-1",
  name: "DR Window Scenario",
  description: null,
  yamlContent: "vcn_cohort:\n  count: 240\n",
  runDefaults: null as { evModelConfig: typeof SAMPLE_EV_MODEL_CONFIG } | null,
};

const SAMPLE_SCENARIO_WITH_EV_MODEL = {
  ...SAMPLE_SCENARIO,
  id: "scn-ev-model",
  name: "Scenario With EV Model",
  runDefaults: { evModelConfig: SAMPLE_EV_MODEL_CONFIG },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A URL-routed fetch stub — a fresh Response per matching call, first match wins. */
function stubFetchRoutes(routes: Array<[(url: string) => boolean, () => Response]>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      for (const [match, makeResponse] of routes) {
        if (match(url)) return makeResponse();
      }
      throw new Error(`Unhandled fetch in test: ${url}`);
    }),
  );
}

function recentRunRoute(runs: (typeof SAMPLE_RUN)[], total: number): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/runs?"),
    () => jsonResponse({ runs, total, page: 1, limit: 1 }),
  ];
}

function templatesRoute(scenarios: (typeof SAMPLE_SCENARIO)[]): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/scenarios/db?isTemplate=true"),
    () => jsonResponse({ scenarios, total: scenarios.length }),
  ];
}

function chartDataRoute(runId: string): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes(`/api/runs/${runId}/chart-data`),
    () =>
      jsonResponse({
        physics: [],
        meter: [
          { t: 0, actual: 100, setpoint: 100 },
          { t: 150_000, actual: 150, setpoint: 100 },
          { t: 300_000, actual: 100, setpoint: 100 },
        ],
        physicsSampleCount: 0,
        meterSampleCount: 3,
        rawEventCount: 3,
        truncated: false,
      }),
  ];
}

function scenarioByIdRoute(scenario: typeof SAMPLE_SCENARIO): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes(`/api/scenarios/db/${scenario.id}`),
    () => jsonResponse(scenario),
  ];
}

describe("IdleState", () => {
  it("renders the idle headline and the most recent run's name", async () => {
    stubFetchRoutes([
      recentRunRoute([SAMPLE_RUN], 1),
      templatesRoute([]),
      chartDataRoute(SAMPLE_RUN.id),
    ]);

    renderIdleState();

    expect(screen.getByText("No run in progress")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("DR Window, 240 VCN")).toBeInTheDocument());
  });

  it("navigates to the most recent run's detail page on Open run detail (DASH-02)", async () => {
    stubFetchRoutes([
      recentRunRoute([SAMPLE_RUN], 1),
      templatesRoute([]),
      chartDataRoute(SAMPLE_RUN.id),
    ]);

    renderIdleState();

    const openButton = await screen.findByText("Open run detail");
    openButton.click();

    expect(navigate).toHaveBeenCalledWith(`/runs/${SAMPLE_RUN.id}`);
  });

  it("hides the Last-run panel and keeps the template list when there is zero run history (backstop)", async () => {
    stubFetchRoutes([
      recentRunRoute([], 0),
      templatesRoute([SAMPLE_SCENARIO]),
    ]);

    renderIdleState();

    await waitFor(() => expect(screen.getByText("DR Window Scenario")).toBeInTheDocument());

    expect(screen.queryByText("Last run")).not.toBeInTheDocument();
    expect(screen.queryByText("Open run detail")).not.toBeInTheDocument();
    expect(screen.getByText("The bench is idle.")).toBeInTheDocument();
  });

  it("renders the finished-at subline and the Last-run meta line for a completed run", async () => {
    const completedAt = new Date();
    completedAt.setHours(9, 26, 0, 0);
    const run = { ...SAMPLE_RUN, completedAt: completedAt.toISOString() };

    stubFetchRoutes([
      recentRunRoute([run], 1),
      templatesRoute([]),
      chartDataRoute(run.id),
    ]);

    renderIdleState();

    await waitFor(() =>
      expect(
        screen.getByText("The bench is idle. The last run finished today at 09:26."),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText("Completed today at 09:26 with 240 VCNs over 5 min 00 s"),
    ).toBeInTheDocument();
  });

  it("exposes 'Not recorded' as the accessible name for Faults and Profile rejections", async () => {
    stubFetchRoutes([
      recentRunRoute([SAMPLE_RUN], 1),
      templatesRoute([]),
      chartDataRoute(SAMPLE_RUN.id),
    ]);

    renderIdleState();

    await waitFor(() => expect(screen.getAllByLabelText("Not recorded").length).toBeGreaterThanOrEqual(2));
  });

  it("does not render Run again when the last run has no scenarioId", async () => {
    stubFetchRoutes([
      recentRunRoute([SAMPLE_RUN], 1),
      templatesRoute([]),
      chartDataRoute(SAMPLE_RUN.id),
    ]);

    renderIdleState();

    await screen.findByText("Open run detail");
    expect(screen.queryByText("Run again")).not.toBeInTheDocument();
  });

  it("opens the run modal for the last run's scenario when Run again is clicked", async () => {
    const run = { ...SAMPLE_RUN, scenarioId: SAMPLE_SCENARIO.id };
    stubFetchRoutes([
      recentRunRoute([run], 1),
      templatesRoute([]),
      chartDataRoute(run.id),
      scenarioByIdRoute(SAMPLE_SCENARIO),
    ]);

    renderIdleState();

    const runAgainButton = await screen.findByText("Run again");
    runAgainButton.click();

    await waitFor(() =>
      expect(within(screen.getByTestId("run-modal")).getByText(SAMPLE_SCENARIO.name)).toBeInTheDocument(),
    );
  });

  // Regression for: "Run again" silently dropped a scenario's saved per-VCN EV
  // model selection because the modal only reads evModelConfig from a PROP,
  // never from initialRunDefaults — fixed 2026-12-07.
  it("forwards the scenario's saved evModelConfig to the run modal when Run again is clicked", async () => {
    const run = { ...SAMPLE_RUN, scenarioId: SAMPLE_SCENARIO_WITH_EV_MODEL.id };
    stubFetchRoutes([
      recentRunRoute([run], 1),
      templatesRoute([]),
      chartDataRoute(run.id),
      scenarioByIdRoute(SAMPLE_SCENARIO_WITH_EV_MODEL),
    ]);

    renderIdleState();

    const runAgainButton = await screen.findByText("Run again");
    runAgainButton.click();

    await waitFor(() => {
      const modal = screen.getByTestId("run-modal");
      expect(JSON.parse(modal.getAttribute("data-ev-model-config")!)).toEqual(SAMPLE_EV_MODEL_CONFIG);
    });
  });

  it("renders exactly 6 template rows with Run buttons and opens the modal for the clicked one", async () => {
    const templates = Array.from({ length: 7 }, (_, i) => ({
      ...SAMPLE_SCENARIO,
      id: `scn-${i}`,
      name: `Template ${i}`,
    }));

    stubFetchRoutes([
      recentRunRoute([], 0),
      templatesRoute(templates),
    ]);

    renderIdleState();

    const runButtons = await screen.findAllByText("Run");
    expect(runButtons).toHaveLength(6);

    runButtons[0].click();

    await waitFor(() => expect(screen.getByTestId("run-modal")).toBeInTheDocument());
  });

  // Regression for the same drop as "Run again", via the "Start a scenario"
  // template list's Run button (openTemplateRun) — fixed 2026-12-07.
  it("forwards a template's saved evModelConfig to the run modal when its Run button is clicked", async () => {
    stubFetchRoutes([
      recentRunRoute([], 0),
      templatesRoute([SAMPLE_SCENARIO_WITH_EV_MODEL]),
    ]);

    renderIdleState();

    const runButton = await screen.findByText("Run");
    runButton.click();

    await waitFor(() => {
      const modal = screen.getByTestId("run-modal");
      expect(JSON.parse(modal.getAttribute("data-ev-model-config")!)).toEqual(SAMPLE_EV_MODEL_CONFIG);
    });
  });
});
