// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * MyScenariosTable.test.tsx — Phase 50 Plan 06 Task 1 (SCENDET-02 / SCEN-01).
 *
 * A row's link targets Scenario Detail (`/scenarios/:id`), never the builder
 * editor; the Run button sits outside that row link and opens the (mocked)
 * run modal; the per-row last-run badge reads "Never run" for a scenario
 * with no runs and the real Result vocabulary for a scored one.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MyScenariosTable } from "./MyScenariosTable";

vi.mock("wouter", () => ({
  Link: ({ href, children, ...rest }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("./RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string }) =>
    props.open ? <div data-testid="run-modal">{props.scenarioName}</div> : null,
}));

const MODELS_RESPONSE = { models: [] };

function neverRunResponse() {
  return { runs: [], total: 0, page: 1, limit: 1 };
}

function failedRunResponse(scenarioId: string) {
  return {
    runs: [
      {
        id: "run-abc-1",
        scenarioId,
        scenarioName: "Peak Shaving Test",
        label: null,
        status: "completed",
        score: 0.4,
        durationSeconds: 120,
        vcnCount: 2,
        startedAt: "2026-10-26T12:00:00.000Z",
        metricsJson: { overall: "FAIL", categories: {} },
      },
    ],
    total: 1,
    page: 1,
    limit: 1,
  };
}

function makeScenario(overrides: Record<string, unknown> = {}) {
  return {
    id: "scen-1",
    name: "Peak Shaving Test",
    description: "A test scenario description",
    yamlContent: "name: Peak Shaving Test\nversion: \"1.0\"\nvcn_cohort:\n  count: 1\n",
    tags: null,
    isTemplate: false,
    orgId: "org-1",
    userId: "user-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    runDefaults: null,
    ...overrides,
  };
}

/** Routes by URL: /api/models -> empty models; /api/runs?scenarioId=<id> -> per-id fixture. */
function mockFetchRouted(runsByScenarioId: Record<string, unknown>) {
  return vi.fn((input: unknown) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.includes("/api/models")) {
      return Promise.resolve({ ok: true, statusText: "OK", json: async () => MODELS_RESPONSE });
    }
    const match = url.match(/scenarioId=([^&]+)/);
    const scenarioId = match ? decodeURIComponent(match[1]) : "";
    const body = runsByScenarioId[scenarioId] ?? neverRunResponse();
    return Promise.resolve({ ok: true, statusText: "OK", json: async () => body });
  });
}

function renderTable(scenarios: ReturnType<typeof makeScenario>[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MyScenariosTable scenarios={scenarios} isLoading={false} emptyContent="No saved scenarios yet." />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MyScenariosTable", () => {
  it("a row's link targets Scenario Detail, not the builder editor; the Run button sits outside it", async () => {
    const scenario = makeScenario();
    globalThis.fetch = mockFetchRouted({}) as unknown as typeof fetch;

    renderTable([scenario]);

    const rowLink = await screen.findByRole("link", { name: /Peak Shaving Test/ });
    expect(rowLink.getAttribute("href")).toBe("/scenarios/scen-1");
    expect(rowLink.getAttribute("href")).not.toMatch(/\/edit$/);

    const runButton = screen.getByRole("button", { name: "Run" });
    // The Run button is not inside the row's navigation link.
    expect(within(rowLink).queryByRole("button", { name: "Run" })).toBeNull();

    const user = userEvent.setup();
    await user.click(runButton);
    const modal = await screen.findByTestId("run-modal");
    expect(modal).toHaveTextContent("Peak Shaving Test");
  });

  it('a scenario whose runs query returns total 0 shows "Never run"', async () => {
    const scenario = makeScenario({ id: "scen-never" });
    globalThis.fetch = mockFetchRouted({ "scen-never": neverRunResponse() }) as unknown as typeof fetch;

    renderTable([scenario]);

    expect(await screen.findByText("Never run")).toBeInTheDocument();
  });

  it('a scenario whose latest run is completed with overall FAIL shows "Failed"', async () => {
    const scenario = makeScenario({ id: "scen-failed" });
    globalThis.fetch = mockFetchRouted({
      "scen-failed": failedRunResponse("scen-failed"),
    }) as unknown as typeof fetch;

    renderTable([scenario]);

    expect(await screen.findByText("Failed")).toBeInTheDocument();
  });
});
