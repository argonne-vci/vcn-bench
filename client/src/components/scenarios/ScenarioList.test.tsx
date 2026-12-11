// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScenarioList.test.tsx — Phase 50 Plan 06 (SCEN-01 / SCENDET-02 / RESP-02).
 *
 * The v3 Scenarios list: one search + tag-chip row filters both the
 * Templates card grid (client-side, by name/tag) and the My-scenarios table
 * (server-side search, client-side tag filter — PD-50-22); the Templates
 * section hides entirely when nothing matches; My-scenarios collapses to
 * stacked records below 760px; the sort control sends sortBy/sortDir
 * unchanged from before this phase (PD-50-23).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ScenarioList from "./ScenarioList";
import ScenarioListPage from "@/pages/scenarios/index";
import { builderStateToYaml, type BuilderState } from "@/lib/scenarioBuilder";

const navigateMock = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/scenarios", navigateMock] as const,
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

// Phase 50 Plan 06 Task 3 (PD-50-12) — the page's Import YAML flow.
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

const importState = vi.hoisted(() => ({ current: null as BuilderState | null }));
vi.mock("@/components/scenarios/YamlImportExportDialog", () => ({
  YamlImportDialog: ({ open, onImport }: { open: boolean; onImport: (state: BuilderState) => void }) =>
    open ? (
      <button type="button" onClick={() => onImport(importState.current!)}>
        import
      </button>
    ) : null,
}));

function makeBuilderState(overrides: Partial<BuilderState> = {}): BuilderState {
  return {
    name: "",
    description: "",
    vcnCount: 1,
    startTime: 0,
    mode: "fleet",
    blocks: [],
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
    physicsSampleIntervalMs: 50,
    siteCapKw: null,
    skipScpWait: false,
    perVcnIdTag: false,
    authBasic: false,
    nominalVoltageV: 240,
    cbidPrefix: "VCN-BENCH",
    cbidOverrides: {},
    ...overrides,
  };
}

function setInnerWidth(value: number) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value });
}

interface Fixture {
  id: string;
  name: string;
  description?: string | null;
  tags?: string[] | null;
}

function toScenario(f: Fixture) {
  return {
    id: f.id,
    name: f.name,
    description: f.description ?? null,
    yamlContent: "vcns: 1",
    tags: f.tags ?? null,
    isTemplate: false,
    orgId: "org-1",
    userId: "user-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    runDefaults: null,
  };
}

/** Routes by URL: /api/models, /api/runs, isTemplate=true vs isTemplate=false. */
function makeFetch(opts: { templates?: Fixture[]; userScenarios?: Fixture[] }) {
  const templates = opts.templates ?? [];
  const userScenarios = opts.userScenarios ?? [];
  return vi.fn((input: unknown) => {
    const url = typeof input === "string" ? input : String(input);
    if (url.includes("/api/models")) {
      return Promise.resolve({ ok: true, statusText: "OK", json: async () => ({ models: [] }) });
    }
    if (url.includes("/api/runs")) {
      return Promise.resolve({
        ok: true,
        statusText: "OK",
        json: async () => ({ runs: [], total: 0, page: 1, limit: 1 }),
      });
    }
    if (url.includes("isTemplate=true")) {
      return Promise.resolve({
        ok: true,
        statusText: "OK",
        json: async () => ({ scenarios: templates.map(toScenario), total: templates.length }),
      });
    }
    return Promise.resolve({
      ok: true,
      statusText: "OK",
      json: async () => ({ scenarios: userScenarios.map(toScenario), total: userScenarios.length }),
    });
  });
}

function renderList() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ScenarioList />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  navigateMock.mockReset();
  toastMock.mockClear();
  importState.current = null;
  setInnerWidth(1024);
});

describe("ScenarioList — shared search + tag filter (Phase 50 Plan 06)", () => {
  it("typing in the search box sends a debounced search= request and hides non-matching template cards", async () => {
    const fetchMock = makeFetch({
      templates: [{ id: "t1", name: "Drive Test" }, { id: "t2", name: "Scale Ramp" }],
      userScenarios: [],
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderList();
    await screen.findByText("Drive Test");
    await screen.findByText("Scale Ramp");

    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "Search scenarios" });
    await user.type(input, "dr");

    // Client-side: non-matching template card disappears immediately.
    await screen.findByText("Drive Test");
    expect(screen.queryByText("Scale Ramp")).toBeNull();

    // Server-side: the My-scenarios request includes search=dr once debounced.
    await act(async () => {
      await new Promise((res) => setTimeout(res, 400));
    });
    const searchCalls = (fetchMock.mock.calls as unknown[][]).filter(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("search=dr"),
    );
    expect(searchCalls.length).toBeGreaterThan(0);
  });

  it('the chip row offers "All" plus every tag sorted; choosing one filters both sections, "All" clears it', async () => {
    const fetchMock = makeFetch({
      templates: [{ id: "t1", name: "Template Scale", tags: ["scale"] }],
      userScenarios: [
        { id: "s1", name: "Fleet Scale", tags: ["scale"] },
        { id: "s2", name: "Fleet Dev", tags: ["dev"] },
      ],
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderList();
    await screen.findByText("Fleet Scale");
    await screen.findByText("Fleet Dev");

    const allChip = screen.getByRole("button", { name: "All" });
    expect(allChip.getAttribute("aria-pressed")).toBe("true");

    const user = userEvent.setup();
    const scaleChip = screen.getByRole("button", { name: "scale" });
    expect(scaleChip.getAttribute("aria-pressed")).toBe("false");
    await user.click(scaleChip);

    expect(scaleChip.getAttribute("aria-pressed")).toBe("true");
    expect(allChip.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Fleet Scale")).toBeInTheDocument();
    expect(screen.queryByText("Fleet Dev")).toBeNull();
    expect(screen.getByText("Template Scale")).toBeInTheDocument();

    await user.click(allChip);
    expect(allChip.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Fleet Dev")).toBeInTheDocument();
  });

  it("hides the Templates heading entirely when no template matches the filter", async () => {
    const fetchMock = makeFetch({ templates: [{ id: "t1", name: "Only Template" }], userScenarios: [] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderList();
    await screen.findByText("Only Template");
    expect(screen.getByRole("heading", { name: "Templates" })).toBeInTheDocument();

    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "Search scenarios" });
    await user.type(input, "zzz-no-match");

    expect(await screen.findByText("No saved scenarios match this search.")).toBeInTheDocument();
    expect(screen.queryByText("Only Template")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Templates" })).toBeNull();
  });

  it('shows "No saved scenarios match this search." with an active filter and zero matches, "No saved scenarios yet." with none at all', async () => {
    const fetchMock = makeFetch({ templates: [], userScenarios: [] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderList();
    await screen.findByText("No saved scenarios yet.");

    const user = userEvent.setup();
    const input = screen.getByRole("textbox", { name: "Search scenarios" });
    await user.type(input, "anything");

    expect(await screen.findByText("No saved scenarios match this search.")).toBeInTheDocument();
  });

  it("the template grid renders 1 column at 600px, 2 at 900px, and 3 at 1200px", async () => {
    const fetchMock = makeFetch({ templates: [{ id: "t1", name: "Grid Template" }], userScenarios: [] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    setInnerWidth(600);
    const { container } = renderList();
    await screen.findByText("Grid Template");
    let grid = container.querySelector(".grid.gap-4") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");

    act(() => {
      setInnerWidth(900);
      window.dispatchEvent(new Event("resize"));
    });
    grid = container.querySelector(".grid.gap-4") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("repeat(2,minmax(0,1fr))");

    act(() => {
      setInnerWidth(1200);
      window.dispatchEvent(new Event("resize"));
    });
    grid = container.querySelector(".grid.gap-4") as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("repeat(3,minmax(0,1fr))");
  });

  it("at 700px each saved scenario renders as a stacked record with its summary line and Run button, no table", async () => {
    const fetchMock = makeFetch({ templates: [], userScenarios: [{ id: "s1", name: "Stacked Fleet" }] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    setInnerWidth(700);
    renderList();

    await screen.findByText("Stacked Fleet");
    expect(screen.getByText(/VCNs,.*peak/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it('the sort select (aria-label "Sort scenarios") offers the three options and sends sortBy on change', async () => {
    const fetchMock = makeFetch({ templates: [], userScenarios: [] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderList();
    await screen.findByText("No saved scenarios yet.");

    const sortSelect = screen.getByRole("combobox", { name: "Sort scenarios" }) as HTMLSelectElement;
    expect(within(sortSelect).getByText("Last modified")).toBeInTheDocument();
    expect(within(sortSelect).getByText("Name A–Z")).toBeInTheDocument();
    expect(within(sortSelect).getByText("VCN count")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.selectOptions(sortSelect, "name");

    await act(async () => {
      await new Promise((res) => setTimeout(res, 50));
    });

    const sortCalls = (fetchMock.mock.calls as unknown[][]).filter(
      (args) => typeof args[0] === "string" && (args[0] as string).includes("sortBy=name"),
    );
    expect(sortCalls.length).toBeGreaterThan(0);
  });
});

// ---- Plan 47-06 Task 1 / Plan 50-06 (A11Y-01 / COPY-01 / SCENDET-02) ---------

describe("ScenarioList A11Y-01/COPY-01/SCENDET-02", () => {
  it("each saved scenario row exposes a real link to Scenario Detail (SCENDET-02); no role=button anywhere in the tree", async () => {
    const fetchMock = makeFetch({ templates: [], userScenarios: [{ id: "scen-42", name: "Peak Shaving Test" }] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ScenarioList />
      </QueryClientProvider>,
    );

    const rowLink = await screen.findByRole("link", { name: /Peak Shaving Test/ });
    expect(rowLink.tagName).toBe("A");
    expect(rowLink.getAttribute("href")).toBe("/scenarios/scen-42");

    expect(container.querySelector('[role="button"]')).toBeNull();
  });

  it('empty state reads exactly "No saved scenarios yet." with no instruction sentence', async () => {
    const fetchMock = makeFetch({ templates: [], userScenarios: [] });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ScenarioList />
      </QueryClientProvider>,
    );

    await screen.findByText("No saved scenarios yet.");
    expect(screen.queryByText(/click "new scenario"/i)).toBeNull();
  });
});

// ---- Phase 50 Plan 06 Task 3 (PD-50-12) — the page header and Import YAML flow ----

/** Same routing as makeFetch, plus a POST /api/scenarios/db branch for the import mutation. */
function makePageFetch(opts: { postStatus?: number; postBody?: unknown } = {}) {
  const listFetch = makeFetch({ templates: [], userScenarios: [] });
  return vi.fn((input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    if (url === "/api/scenarios/db" && init?.method === "POST") {
      const status = opts.postStatus ?? 201;
      if (status >= 400) {
        return Promise.resolve({
          ok: false,
          status,
          statusText: "Bad Request",
          text: async () =>
            JSON.stringify({ error: { code: "INVALID_INPUT", message: "name must be 1-100 characters" } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status,
        statusText: "Created",
        json: async () => opts.postBody ?? { id: "new-scen-1", name: "x" },
      });
    }
    return listFetch(input);
  });
}

function findPostCall(fetchMock: ReturnType<typeof makePageFetch>) {
  const call = (fetchMock.mock.calls as unknown[][]).find(
    (args) => args[0] === "/api/scenarios/db" && (args[1] as RequestInit | undefined)?.method === "POST",
  );
  if (!call) throw new Error("no POST /api/scenarios/db call recorded");
  return JSON.parse((call[1] as RequestInit).body as string) as Record<string, unknown>;
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } } });
  return render(
    <QueryClientProvider client={qc}>
      <ScenarioListPage />
    </QueryClientProvider>,
  );
}

describe("ScenarioListPage — header and Import YAML (Phase 50 Plan 06 Task 3)", () => {
  it('renders the h2 "Scenarios", an "Import YAML" button, and a "New scenario" link to /scenarios/new', async () => {
    globalThis.fetch = makeFetch({ templates: [], userScenarios: [] }) as unknown as typeof fetch;

    renderPage();

    expect(screen.getByRole("heading", { name: "Scenarios" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import YAML" })).toBeInTheDocument();
    const newLink = screen.getByRole("link", { name: "New scenario" });
    expect(newLink.getAttribute("href")).toBe("/scenarios/new");
  });

  it('Import YAML -> onImport("imported_fleet") POSTs the scenario and navigates to its new Scenario Detail page', async () => {
    importState.current = makeBuilderState({ name: "imported_fleet", description: "desc" });
    const fetchMock = makePageFetch({ postBody: { id: "scen-99", name: "imported_fleet" } });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPage();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Import YAML" }));
    await user.click(await screen.findByRole("button", { name: "import" }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/scenarios/scen-99"));

    const body = findPostCall(fetchMock);
    expect(body.name).toBe("imported_fleet");
    expect(body.isTemplate).toBeUndefined();
    expect(body.yamlContent).toBe(builderStateToYaml(importState.current));
  });

  it('an empty import name posts "Imported scenario"; a 400 toasts "Import failed" and does not navigate', async () => {
    importState.current = makeBuilderState({ name: "   " });
    const fetchMock = makePageFetch({ postStatus: 400 });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPage();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Import YAML" }));
    await user.click(await screen.findByRole("button", { name: "import" }));

    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    expect(toastMock.mock.calls[0][0]).toMatchObject({ title: "Import failed" });
    expect(navigateMock).not.toHaveBeenCalled();

    const body = findPostCall(fetchMock);
    expect(body.name).toBe("Imported scenario");
  });
});
