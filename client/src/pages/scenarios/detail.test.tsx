// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for the Scenario Detail page tracer slice (Phase 50 Plan 01,
 * SCENDET-01). Covers: scenario name renders, the "Runs of this scenario"
 * request carries the exact-match scenarioId, a row link targets Run Detail,
 * and a 404 scenario fetch renders "Scenario not found".
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const SCEN_ID = "scen-123";

const navigateMock = vi.fn();
vi.mock("wouter", () => ({
  useParams: () => ({ id: SCEN_ID }),
  useLocation: () => ["/scenarios/" + SCEN_ID, navigateMock] as const,
  Link: ({ href, children, ...rest }: { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/components/scenarios/RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string }) =>
    props.open ? React.createElement("div", { "data-testid": "run-modal" }, props.scenarioName) : null,
}));

import ScenarioDetail from "./detail";

function makeScenario(overrides: Record<string, unknown> = {}) {
  return {
    id: SCEN_ID,
    name: "Peak Shaving Validation",
    description: null,
    yamlContent: "name: test\n",
    tags: null,
    isTemplate: false,
    orgId: "org-1",
    userId: "user-1",
    createdAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    updatedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    ...overrides,
  };
}

function makeRun(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    orgId: "org-1",
    scenarioName: "Peak Shaving Validation",
    scenarioId: SCEN_ID,
    status: "completed",
    vcnCount: 5,
    score: 0.9,
    durationSeconds: 120,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    label: null,
    metricsJson: null,
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  method: string;
  body?: string;
}

/** URL-routed fetch stub — a fresh Response-shaped object per call. */
function stubFetch(options: {
  scenario?: Record<string, unknown> | null;
  scenarioStatus?: number;
  runs?: Record<string, unknown>[];
  runsTotal?: number;
  deleteStatus?: number;
  deleteBody?: Record<string, unknown>;
  duplicateResponse?: Record<string, unknown>;
}) {
  const {
    scenario,
    scenarioStatus = 200,
    runs = [],
    runsTotal,
    deleteStatus = 200,
    deleteBody,
    duplicateResponse,
  } = options;
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body as string | undefined });

      if (url.includes("/api/scenarios/db/") && method === "DELETE") {
        return Promise.resolve({
          ok: deleteStatus >= 200 && deleteStatus < 300,
          status: deleteStatus,
          text: () => Promise.resolve(deleteBody ? JSON.stringify(deleteBody) : ""),
        });
      }
      if (url === "/api/scenarios/db" && method === "POST") {
        const created = duplicateResponse ?? { id: "scen-copy-1", name: "copy" };
        return Promise.resolve({
          ok: true,
          status: 201,
          text: () => Promise.resolve(JSON.stringify(created)),
          json: () => Promise.resolve(created),
        });
      }
      if (url.includes("/api/scenarios/db/")) {
        return Promise.resolve({
          ok: scenarioStatus >= 200 && scenarioStatus < 300,
          status: scenarioStatus,
          text: () => Promise.resolve(scenario ? JSON.stringify(scenario) : "Scenario not found"),
          json: () => Promise.resolve(scenario ?? {}),
        });
      }
      if (url.includes("/api/runs")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ runs, total: runsTotal ?? runs.length, page: 1, limit: 5 }),
        });
      }
      if (url.includes("/api/models")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ models: [] }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  navigateMock.mockReset();
  toastMock.mockReset();
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ScenarioDetail />
    </QueryClientProvider>,
  );
}

describe("ScenarioDetail", () => {
  it("renders the scenario name", async () => {
    stubFetch({ scenario: makeScenario(), runs: [] });
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Peak Shaving Validation")).toBeInTheDocument();
    });
  });

  it("requests runs filtered by the exact scenarioId", async () => {
    const calls = stubFetch({ scenario: makeScenario(), runs: [makeRun("run-abc-123")] });
    renderPage();
    await waitFor(() => {
      const runsCall = calls.find((c) => c.url.includes("/api/runs"));
      expect(runsCall).toBeDefined();
      expect(runsCall?.url).toContain(`scenarioId=${SCEN_ID}`);
    });
  });

  it("renders a row link to the run's detail page", async () => {
    stubFetch({ scenario: makeScenario(), runs: [makeRun("run-abc-123")] });
    renderPage();
    await waitFor(() => {
      const links = screen.getAllByRole("link");
      const runLink = links.find((l) => l.getAttribute("href") === "/runs/run-abc-123");
      expect(runLink).toBeDefined();
    });
  });

  it("renders 'Scenario not found' when the scenario fetch 404s", async () => {
    stubFetch({ scenario: null, scenarioStatus: 404 });
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Scenario not found")).toBeInTheDocument();
    });
  });

  it("at width 1024 shows the full five-column header row", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1024 });
    stubFetch({ scenario: makeScenario(), runs: [makeRun("run-abc-123")] });
    renderPage();
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: "Result" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "Run" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "Score" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "Duration" })).toBeInTheDocument();
      expect(screen.getByRole("columnheader", { name: "Started" })).toBeInTheDocument();
    });
  });

  it("at width 700 each row shows a single 'Score, duration, started' secondary line", async () => {
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 700 });
    stubFetch({
      scenario: makeScenario(),
      runs: [makeRun("run-abc-123", { score: 0.9, durationSeconds: 120 })],
    });
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/^Score 90\.0%, 2 min 00 s, /)).toBeInTheDocument();
    });
  });

  // Phase 50 Plan 07 Task 1 — header actions wired end to end.
  describe("header actions", () => {
    it("the Edit link points at /scenarios/<id>/edit", async () => {
      stubFetch({ scenario: makeScenario(), runs: [] });
      renderPage();
      const editLink = await screen.findByRole("link", { name: "Edit" });
      expect(editLink.getAttribute("href")).toBe(`/scenarios/${SCEN_ID}/edit`);
    });

    it("Duplicate POSTs the copy and navigates to the new scenario's detail page", async () => {
      const created = { id: "scen-copy-99", name: "Peak Shaving Validation (copy)" };
      const calls = stubFetch({ scenario: makeScenario(), runs: [], duplicateResponse: created });
      renderPage();
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Duplicate" }));

      await waitFor(() => {
        const dupCall = calls.find((c) => c.url === "/api/scenarios/db" && c.method === "POST");
        expect(dupCall).toBeDefined();
        expect(JSON.parse(dupCall!.body!)).toMatchObject({
          name: "Peak Shaving Validation (copy)",
        });
      });
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/scenarios/${created.id}`));
    });

    it("Delete opens the confirm dialog; confirming DELETEs and navigates to /scenarios", async () => {
      const calls = stubFetch({ scenario: makeScenario(), runs: [] });
      renderPage();
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Delete" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText("Delete scenario?")).toBeInTheDocument();

      await user.click(within(dialog).getByRole("button", { name: "Delete" }));

      await waitFor(() => {
        const deleteCall = calls.find(
          (c) => c.url === `/api/scenarios/db/${SCEN_ID}` && c.method === "DELETE",
        );
        expect(deleteCall).toBeDefined();
      });
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/scenarios"));
    });

    it("a 409 delete response keeps the user on the page and toasts 'Delete failed'", async () => {
      stubFetch({
        scenario: makeScenario(),
        runs: [],
        deleteStatus: 409,
        deleteBody: { error: { code: "SCENARIO_HAS_RUNS", message: "has runs" } },
      });
      renderPage();
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Delete" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Delete" }));

      await waitFor(() => {
        expect(toastMock).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Delete failed" }),
        );
      });
      expect(navigateMock).not.toHaveBeenCalledWith("/scenarios");
    });

    it("Run scenario opens the RunFromBuilderModal stub", async () => {
      // A non-empty runs list keeps the Runs section's own empty-state
      // "Run scenario" CTA (Task 3) from colliding with the header's.
      stubFetch({ scenario: makeScenario(), runs: [makeRun("run-xyz-1")] });
      renderPage();
      const user = userEvent.setup();

      await user.click(await screen.findByRole("button", { name: "Run scenario" }));

      const modal = await screen.findByTestId("run-modal");
      expect(modal).toHaveTextContent("Peak Shaving Validation");
    });
  });

  // Phase 50 Plan 07 Task 2 — KPI strip and the Expected power forecast chart.
  describe("KPI strip and Expected power", () => {
    const YAML_WITH_SESSION = `
name: Peak Shaving Validation
version: "1.0"
vcn_cohort:
  count: 1
adapter:
  options:
    csms_url: ws://localhost:9000/
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
    duration_ms: 219000
`;

    it("KPI tiles render in order VCNs, Length, Peak demand, Backend with live values", async () => {
      stubFetch({
        scenario: makeScenario({ yamlContent: YAML_WITH_SESSION }),
        runs: [],
      });
      renderPage();

      const strip = await screen.findByTestId("scenario-kpi-strip");
      const labels = within(strip).getAllByText(/VCNs|Length|Peak demand|Backend/);
      expect(labels.map((el) => el.textContent)).toEqual([
        "VCNs",
        "Length",
        "Peak demand",
        "Backend",
      ]);

      await waitFor(() => {
        expect(within(strip).getByText("1")).toBeInTheDocument(); // VCNs
        expect(within(strip).getByText("3")).toBeInTheDocument(); // Length value
        expect(within(strip).getByText("min 39 s")).toBeInTheDocument(); // Length unit
        expect(within(strip).getByText("50")).toBeInTheDocument(); // Peak demand value
        expect(within(strip).getByText("localhost:9000")).toBeInTheDocument(); // Backend
      });
    });

    it("Backend shows the declared host with the full URL as title", async () => {
      stubFetch({
        scenario: makeScenario({ yamlContent: YAML_WITH_SESSION }),
        runs: [],
      });
      renderPage();

      const strip = await screen.findByTestId("scenario-kpi-strip");
      await waitFor(() => {
        const backend = within(strip).getByText("localhost:9000");
        expect(backend.getAttribute("title")).toBe("ws://localhost:9000/");
      });
    });

    it("Backend shows the em dash for a YAML with no adapter block (D-03)", async () => {
      // makeScenario()'s default yamlContent ("name: test\n") has no adapter block.
      stubFetch({ scenario: makeScenario(), runs: [] });
      renderPage();

      const strip = await screen.findByTestId("scenario-kpi-strip");
      await waitFor(() => {
        const backendLabel = within(strip).getByText("Backend");
        const backendTile = backendLabel.parentElement!;
        expect(within(backendTile).getByText("Not available")).toBeInTheDocument();
      });
    });

    it("the KPI grid uses 4 columns at 1024px and 2 columns at 600px", async () => {
      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1024 });
      stubFetch({ scenario: makeScenario(), runs: [] });
      const { unmount } = renderPage();
      const stripWide = await screen.findByTestId("scenario-kpi-strip");
      expect(stripWide.style.gridTemplateColumns).toBe("repeat(4,minmax(0,1fr))");
      unmount();

      Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 600 });
      stubFetch({ scenario: makeScenario(), runs: [] });
      renderPage();
      const stripNarrow = await screen.findByTestId("scenario-kpi-strip");
      expect(stripNarrow.style.gridTemplateColumns).toBe("repeat(2,minmax(0,1fr))");
    });

    it("renders the Expected power chart for a scenario whose runs query returns total 0 (D-02)", async () => {
      stubFetch({
        scenario: makeScenario({ yamlContent: YAML_WITH_SESSION }),
        runs: [],
        runsTotal: 0,
      });
      renderPage();

      expect(await screen.findByText("Expected power")).toBeInTheDocument();
      expect(await screen.findByText("Uncurtailed demand")).toBeInTheDocument();
    });
  });

  // Phase 50 Plan 07 Task 3 — Runs empty/overflow states and the Definition section.
  describe("Runs empty/overflow and Definition", () => {
    it("a scenario with zero runs shows the empty-state copy and a Run scenario CTA that opens the modal", async () => {
      stubFetch({ scenario: makeScenario(), runs: [], runsTotal: 0 });
      renderPage();

      expect(await screen.findByText("No runs yet for this scenario.")).toBeInTheDocument();
      const runsSection = screen.getByText("Runs of this scenario").closest("section")!;
      const user = userEvent.setup();
      await user.click(within(runsSection).getByRole("button", { name: "Run scenario" }));

      const modal = await screen.findByTestId("run-modal");
      expect(modal).toHaveTextContent("Peak Shaving Validation");
    });

    it("total 12 with 5 returned shows the 'Showing 5 of 12 runs' footer", async () => {
      const runs = Array.from({ length: 5 }, (_, i) => makeRun(`run-${i}`));
      stubFetch({ scenario: makeScenario(), runs, runsTotal: 12 });
      renderPage();

      expect(await screen.findByText("Showing 5 of 12 runs")).toBeInTheDocument();
    });

    it("total 3 with 3 returned shows no footer", async () => {
      const runs = Array.from({ length: 3 }, (_, i) => makeRun(`run-${i}`));
      stubFetch({ scenario: makeScenario(), runs, runsTotal: 3 });
      renderPage();

      await waitFor(() => {
        expect(screen.getAllByRole("link").length).toBeGreaterThan(0);
      });
      expect(screen.queryByText(/^Showing /)).toBeNull();
    });

    it("Show YAML / Hide YAML toggles the raw YAML <pre>, with aria-expanded reflecting state", async () => {
      stubFetch({ scenario: makeScenario({ yamlContent: "name: test\nfoo: bar\n" }), runs: [] });
      renderPage();

      const toggle = await screen.findByRole("button", { name: "Show YAML" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText(/foo: bar/)).toBeNull();

      const user = userEvent.setup();
      await user.click(toggle);

      const hideButton = await screen.findByRole("button", { name: "Hide YAML" });
      expect(hideButton.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByText(/foo: bar/)).toBeInTheDocument();
    });

    it("Download YAML creates a text/yaml Blob named after the sanitised scenario name and triggers a download", async () => {
      stubFetch({
        scenario: makeScenario({ name: 'Weird / Name "50"', yamlContent: "name: test\n" }),
        runs: [],
      });
      renderPage();

      const createObjectURLMock = vi.fn().mockReturnValue("blob:mock-url");
      const revokeObjectURLMock = vi.fn();
      vi.stubGlobal("URL", { ...URL, createObjectURL: createObjectURLMock, revokeObjectURL: revokeObjectURLMock });
      const clickMock = vi.fn();
      const originalCreateElement = document.createElement.bind(document);
      const createElementSpy = vi
        .spyOn(document, "createElement")
        .mockImplementation((tag: string) => {
          const el = originalCreateElement(tag);
          if (tag === "a") el.click = clickMock;
          return el;
        });

      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Download YAML" }));

      expect(createObjectURLMock).toHaveBeenCalledTimes(1);
      const blobArg = createObjectURLMock.mock.calls[0][0] as Blob;
      expect(blobArg.type).toBe("text/yaml");
      expect(clickMock).toHaveBeenCalledTimes(1);
      expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:mock-url");

      createElementSpy.mockRestore();
    });

    it("exactly one h1 carries the scenario name", async () => {
      stubFetch({ scenario: makeScenario(), runs: [] });
      renderPage();

      await waitFor(() => {
        const headings = screen.getAllByRole("heading", { level: 1 });
        const nameHeadings = headings.filter((h) => h.textContent === "Peak Shaving Validation");
        expect(nameHeadings).toHaveLength(1);
      });
    });
  });
});
