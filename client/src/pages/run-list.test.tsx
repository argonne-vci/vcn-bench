// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for RunList — Phase 50 Plan 03 Task 1 (RUNS-03/A11Y-01/RESP-02).
 *
 * Covers:
 * - Leftmost checkbox column (header + per-row) with proper aria-labels
 * - Clicking checkbox toggles selection without triggering row navigation
 * - Every row is a real link to /runs/:id (ResponsiveTable's stretched anchor,
 *   not an onClick handler) and the checkbox never nests inside that link
 * - CompareBar hidden at 0/1 selected, visible at >=2
 * - Select-all-on-page checkbox (current page only)
 * - Pagination persistence: selection survives page changes
 * - Compare button navigates to /runs/compare?ids=<click-order ids>
 * - Outer container gains extra bottom padding when the bar is visible (Pitfall #6)
 * - Declared label (sans) vs the always-present mono scenario+id line (RDECL-08)
 * - Filter bar (search/status/tags, all server-side) and sortable headers
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import {
  render,
  screen,
  cleanup,
  waitFor,
  within,
  act,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ─── Mock wouter: useLocation to capture navigation, Link as a real <a> ──────
const navigateMock = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/runs", navigateMock] as const,
  Link: ({
    href,
    children,
    className,
  }: {
    href: string;
    children?: React.ReactNode;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

// ─── Mock the toast hook so bulk-delete outcomes (Task 1) are assertable ─────
const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));

import RunList from "./run-list";

// ─── Test fixtures ────────────────────────────────────────────────────────────
const PAGE_LIMIT = 20;

function makeRun(id: string, scenarioName = `scenario-${id}`) {
  return {
    id,
    orgId: "org-1",
    scenarioName,
    vcnCount: 5,
    status: "completed" as const,
    score: 0.95,
    durationSeconds: 60,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
  };
}

// In-memory paged fixtures: 25 runs (covers 2 pages at PAGE_LIMIT=20)
const allRuns = Array.from({ length: 25 }, (_, i) =>
  makeRun(`run-${String(i + 1).padStart(2, "0")}`),
);

function setupFetch() {
  global.fetch = vi.fn((url: any) => {
    const u = new URL(String(url), "http://localhost");
    const page = Number(u.searchParams.get("page") ?? 1);
    const start = (page - 1) * PAGE_LIMIT;
    const slice = allRuns.slice(start, start + PAGE_LIMIT);
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({
          runs: slice,
          total: allRuns.length,
          page,
          limit: PAGE_LIMIT,
        }),
    } as Response);
  }) as any;
}

function renderRunList() {
  // gcTime 0 so returning to a previously-used filter combination re-requests
  // instead of silently serving the cache — otherwise a test that asserts on
  // "the last request made" would read a stale URL and prove nothing.
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <RunList />
    </QueryClientProvider>,
  );
}

async function waitForRunsLoaded() {
  await waitFor(() => {
    expect(screen.getByText("scenario-run-01")).toBeInTheDocument();
  });
}

/** The real anchor ResponsiveTable renders for a row's navigation link. */
function linkFor(runId: string): HTMLElement {
  const link = document.querySelector(`a[href="/runs/${runId}"]`);
  if (!link) throw new Error(`no link for ${runId}`);
  return link as HTMLElement;
}

beforeEach(() => {
  navigateMock.mockReset();
  toastMock.mockReset();
  setupFetch();
});

afterEach(() => {
  cleanup();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("RunList multi-select", () => {
  it("renders leftmost select-all checkbox in header with aria-label", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const selectAll = screen.getByRole("checkbox", {
      name: /select all on this page/i,
    });
    expect(selectAll).toBeInTheDocument();
  });

  it("renders a per-row checkbox with aria-label per run id", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const cbRun01 = screen.getByRole("checkbox", { name: /select run run-01/i });
    expect(cbRun01).toBeInTheDocument();
  });

  it("clicking a row checkbox toggles selection (compare bar)", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();

    // 1 selected → bar renders (count >= 1), Compare not yet available (needs 2-4)
    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));
    expect(screen.getByRole("region", { name: /selection actions/i })).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();

    // 2 selected → still renders, now with 2 selected
    await user.click(screen.getByRole("checkbox", { name: /select run run-02/i }));
    expect(screen.getByRole("region", { name: /selection actions/i })).toBeInTheDocument();
    expect(screen.getByText("2 selected")).toBeInTheDocument();

    // Toggle off run-02 → back to 1 selected, bar still renders (count >= 1)
    await user.click(screen.getByRole("checkbox", { name: /select run run-02/i }));
    expect(screen.getByRole("region", { name: /selection actions/i })).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("checkbox cell click does NOT trigger row navigation", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("select-all-on-page checkbox selects ALL current-page rows", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("checkbox", { name: /select all on this page/i }),
    );

    // After select-all, label should reflect PAGE_LIMIT=20 selections
    await waitFor(() => {
      expect(screen.getByText("20 selected")).toBeInTheDocument();
    });

    // Click again → deselects all current-page rows, bar disappears entirely (count 0)
    await user.click(
      screen.getByRole("checkbox", { name: /select all on this page/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /selection actions/i })).toBeNull();
    });
  });

  it("selection persists across Load more (PD-50-06) — loaded pages accumulate, nothing unmounts", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();

    // Select run-01, run-02 on the first loaded page.
    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-02/i }));
    expect(screen.getByText("2 selected")).toBeInTheDocument();

    // Load more — the first page's rows stay mounted, run-21 appends.
    await user.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => {
      expect(screen.getByText("scenario-run-21")).toBeInTheDocument();
    });
    expect(screen.getByText("scenario-run-01")).toBeInTheDocument();

    // Bar still shows 2 selected.
    expect(screen.getByText("2 selected")).toBeInTheDocument();

    // Select run-21 from the newly loaded page.
    await user.click(screen.getByRole("checkbox", { name: /select run run-21/i }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();

    // The first page's checkboxes are still rendered and still checked.
    const cb01 = screen.getByRole("checkbox", { name: /select run run-01/i });
    expect(cb01).toHaveAttribute("data-state", "checked");
    const cb02 = screen.getByRole("checkbox", { name: /select run run-02/i });
    expect(cb02).toHaveAttribute("data-state", "checked");
  });

  it("Compare button navigates to /runs/compare?ids=<click-order>", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();

    // Click order: run-03 first, then run-01, then run-02
    await user.click(screen.getByRole("checkbox", { name: /select run run-03/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-02/i }));

    await user.click(screen.getByRole("button", { name: "Compare" }));

    expect(navigateMock).toHaveBeenCalledWith(
      "/runs/compare?ids=run-03%2Crun-01%2Crun-02",
    );
  });

  it("the bar renders after one selection (count >= 1, not >= 2)", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();

    expect(screen.queryByRole("region", { name: /selection actions/i })).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));

    expect(screen.getByRole("region", { name: /selection actions/i })).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("clicking Clear empties selection and the bar disappears", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();

    await user.click(screen.getByRole("checkbox", { name: /select run run-01/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-02/i }));
    expect(screen.getByRole("region", { name: /selection actions/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("region", { name: /selection actions/i })).toBeNull();
  });
});

// ─── Phase 50 Plan 03 Task 1 (RUNS-03/A11Y-01) ─────────────────────────────────
//
// Every run row is a real, stretched-anchor link to Run Detail (ResponsiveTable,
// Plan 50-01) — not a row-level onClick handler and not a separate in-row
// button. The leading checkbox column sits outside that link entirely.

describe("RunList — row navigation via a real link (RUNS-03/A11Y-01)", () => {
  it("renders a real <a href> link to /runs/:id for each row", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const link = linkFor("run-01");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/runs/run-01");
  });

  it("the row checkbox is not nested inside the row's navigation link", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const cb = screen.getByRole("checkbox", { name: /select run run-01/i });
    const link = linkFor("run-01");
    expect(link.contains(cb)).toBe(false);
  });

  it("no row carries a click-to-navigate handler — there is no onClick navigation left", async () => {
    renderRunList();
    await waitForRunsLoaded();
    const user = userEvent.setup();
    // Clicking a cell that is NOT the link and NOT the checkbox (e.g. the
    // Score cell) must not call navigate() — only the real anchor does, and
    // jsdom does not execute anchor navigation, so navigateMock stays empty.
    const scoreCell = screen.getAllByText("95.0%")[0];
    await user.click(scoreCell);
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("RunList header copy (COPY-01)", () => {
  it("renders the 'Runs' title and '<total> runs' count", async () => {
    renderRunList();
    await waitForRunsLoaded();
    expect(screen.getByRole("heading", { name: "Runs" })).toBeInTheDocument();
    expect(screen.getByText("25 runs")).toBeInTheDocument();
  });
});

// ─── Phase 42 (RDECL-06 / RDECL-08), updated for the v3 Run column ────────────
//
// Runs v3.dc.html:51-52 — line 1 is the label, falling back to the scenario
// name (sans, never mono) when no label was declared; line 2 is ALWAYS the
// scenario name + short id, in mono — the system-recorded pair never
// disappears even when a declared label is shown above it.

const DECLARED_NULLS = {
  label: null as string | null,
  tags: null as string[] | null,
  csmsProduct: null as string | null,
  csmsVersion: null as string | null,
  csmsUrl: null as string | null,
};

function makeDeclaredRun(
  id: string,
  scenarioName: string,
  extra: Partial<typeof DECLARED_NULLS> = {},
) {
  return { ...makeRun(id, scenarioName), ...DECLARED_NULLS, ...extra };
}

/** One run of every kind the mockup's Surface 3a shows. */
const declaredRuns = [
  makeDeclaredRun("run-lab", "scale-500vcn-citrineos", {
    label: "Load Test — B1 Patch Regression",
    tags: ["scale", "regression"],
    csmsProduct: "CitrineOS",
    csmsVersion: "v1.8.3",
  }),
  makeDeclaredRun("run-nolabel", "scale-1000vcn-citrineos", {
    csmsUrl: "ws://csms.example-utility.invalid:8092/ocpp",
  }),
  makeDeclaredRun("run-bare", "smoke-6vcn-stub"),
];

/** Every `/api/runs` URL the component asked for, newest last. */
let fetchUrls: string[] = [];

function setupFetchWith(runs: unknown[]) {
  fetchUrls = [];
  global.fetch = vi.fn((url: any) => {
    fetchUrls.push(String(url));
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({ runs, total: runs.length, page: 1, limit: PAGE_LIMIT }),
    } as Response);
  }) as any;
}

function lastRunsQuery(): URLSearchParams {
  // Excludes the five per-status chip count requests (PD-50-05), which hit
  // the same endpoint with only `limit`/`status` and no `sortBy` — the list
  // request always carries sortBy/sortDir.
  const listCalls = fetchUrls.filter(u => u.startsWith("/api/runs?") && u.includes("sortBy="));
  if (listCalls.length === 0) throw new Error("no /api/runs list request was made");
  return new URL(listCalls[listCalls.length - 1], "http://localhost").searchParams;
}

function rowFor(runId: string): HTMLElement {
  const cb = screen.getByRole("checkbox", { name: new RegExp(`select run ${runId}`, "i") });
  const row = cb.closest("tr");
  if (!row) throw new Error(`no row for ${runId}`);
  return row as HTMLElement;
}

describe("RunList — declared label vs the always-present mono scenario/id line", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  it("renders a declared label in sans above the mono 'scenario, id' line", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("Load Test — B1 Patch Regression")).toBeInTheDocument();
    });

    const labelLine = screen.getByText("Load Test — B1 Patch Regression");
    expect(labelLine.className).toContain("text-text-1");
    expect(labelLine.className).not.toContain("font-mono");

    const systemLine = screen.getByText("scale-500vcn-citrineos, run-lab");
    expect(systemLine.className).toContain("font-mono");
    expect(systemLine.className).toContain("text-text-4");
  });

  it("renders a run with no declared label: the scenario name repeats as the sans primary line and the mono system line", async () => {
    renderRunList();
    await waitFor(() => {
      expect(
        screen.getByText("scale-1000vcn-citrineos, run-nola"),
      ).toBeInTheDocument();
    });

    // Sans fallback primary line — never bold, never mono.
    const primary = screen.getByText("scale-1000vcn-citrineos");
    expect(primary.className).toContain("text-text-2");
    expect(primary.className).not.toContain("font-mono");
    expect(primary.className).not.toContain("font-medium");

    // Mono system line — always present, carries the id too.
    const systemLine = screen.getByText("scale-1000vcn-citrineos, run-nola");
    expect(systemLine.className).toContain("font-mono");
    expect(systemLine.className).toContain("text-text-4");
  });

  it("renders a tag chip row only for runs that have tags", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });

    const tagged = rowFor("run-lab");
    expect(within(tagged).getByRole("button", { name: /^scale$/ })).toBeInTheDocument();
    expect(within(tagged).getByRole("button", { name: /^regression$/ })).toBeInTheDocument();

    const untagged = rowFor("run-nolabel");
    expect(within(untagged).queryByRole("button", { name: /^scale$/ })).toBeNull();
  });
});

// ─── Phase 42 (RDECL-06) — the filter bar ─────────────────────────────────────
//
// The point of these tests is that filtering reaches the SERVER. The list is
// paginated, so an array filter over the fetched page would search twenty rows
// and silently misreport the rest of the history.

describe("RunList filter bar — search, status and tags, all server-side", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  it("renders the search input with its locked placeholder and an accessible name", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const input = screen.getByPlaceholderText("Label, scenario, backend, run ID");
    expect(input).toBeInTheDocument();
    expect(screen.getByLabelText(/search runs/i)).toBe(input);
  });

  it("sends the typed search text to GET /api/runs rather than filtering the page", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.type(
      screen.getByPlaceholderText("Label, scenario, backend, run ID"),
      "citrine",
    );

    await waitFor(
      () => {
        expect(lastRunsQuery().get("search")).toBe("citrine");
      },
      { timeout: 3000 },
    );

    // The server is the only filter. Rows it returned that do NOT contain the
    // typed text must still render — if they vanish, a client-side array filter
    // has crept in and the list is lying about the pages it cannot see.
    expect(screen.getByText("smoke-6vcn-stub, run-bare")).toBeInTheDocument();
  });

  it("sends the chosen status to GET /api/runs via the status chips (PD-50-05)", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /^Errored/ }));

    await waitFor(() => {
      expect(lastRunsQuery().get("status")).toBe("failed");
    });
  });

  it("renders All/Running/Completed/Errored/Cancelled chips, All active by default, and clicking Errored flips the active chip", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    const all = screen.getByRole("button", { name: /^All/ });
    const errored = screen.getByRole("button", { name: /^Errored/ });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(errored).toHaveAttribute("aria-pressed", "false");

    await user.click(errored);
    await waitFor(() => {
      expect(errored).toHaveAttribute("aria-pressed", "true");
    });
    expect(all).toHaveAttribute("aria-pressed", "false");

    // Clicking All again removes the status param entirely.
    await user.click(all);
    await waitFor(() => {
      expect(lastRunsQuery().get("status")).toBeNull();
    });
    expect(all).toHaveAttribute("aria-pressed", "true");
  });

  it("clicking one row's tag chip activates that tag on every row and sends it to the server", async () => {
    const shared = [
      ...declaredRuns,
      makeDeclaredRun("run-other", "other-scenario", { tags: ["scale"] }),
    ];
    setupFetchWith(shared);

    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("other-scenario, run-othe")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    const chipInFirstRow = within(rowFor("run-lab")).getByRole("button", { name: /^scale$/ });
    expect(chipInFirstRow).toHaveAttribute("aria-pressed", "false");
    await user.click(chipInFirstRow);

    // Every chip carrying that tag flips, not only the one that was clicked.
    await waitFor(() => {
      const chips = screen.getAllByRole("button", { name: /^scale$/ });
      expect(chips).toHaveLength(2); // run-lab and run-other both carry "scale"
      expect(chips.every(b => b.getAttribute("aria-pressed") === "true")).toBe(true);
    });

    // The filter-bar chip's accessible name is its remove action, by design.
    expect(
      screen.getByRole("button", { name: /remove tag filter scale/i }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(lastRunsQuery().getAll("tags")).toContain("scale");
    });
  });

  it("clicking the active filter-bar chip removes the filter and reverts every chip", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(within(rowFor("run-lab")).getByRole("button", { name: /^scale$/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /remove tag filter scale/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /remove tag filter scale/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /remove tag filter scale/i }),
      ).toBeNull();
      expect(lastRunsQuery().getAll("tags")).toHaveLength(0);
    });
    expect(within(rowFor("run-lab")).getByRole("button", { name: /^scale$/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("shows the zero-results state with the filter bar still visible, and clears in one action", async () => {
    setupFetchWith(declaredRuns);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    // From here the server matches nothing.
    setupFetchWith([]);
    await user.type(
      screen.getByPlaceholderText("Label, scenario, backend, run ID"),
      "zzz-no-match",
    );

    await waitFor(
      () => {
        expect(screen.getByText("No runs match these filters.")).toBeInTheDocument();
      },
      { timeout: 3000 },
    );

    // The filter bar is how the operator gets back — it must survive.
    expect(
      screen.getByPlaceholderText("Label, scenario, backend, run ID"),
    ).toBeInTheDocument();
    // The "no runs at all" copy must not appear when filters are what emptied it.
    expect(screen.queryByText(/No runs yet/i)).toBeNull();

    setupFetchWith(declaredRuns);
    await user.click(screen.getByRole("button", { name: /clear filters/i }));

    await waitFor(
      () => {
        expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
    const q = lastRunsQuery();
    expect(q.get("search")).toBeNull();
    expect(q.get("status")).toBeNull();
    expect(q.getAll("tags")).toHaveLength(0);
  });

  it("still shows the original empty copy when nothing is filtered", async () => {
    setupFetchWith([]);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText(/No runs yet/i)).toBeInTheDocument();
    });
    expect(screen.queryByText("No runs match these filters.")).toBeNull();
  });
});

// ─── Phase 50 Plan 03 Task 2 — Backend column, Run actions, stacked view ──────

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

describe("RunList — Backend column (PD-50-07)", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  afterEach(() => {
    act(() => setViewportWidth(1024));
  });

  it("renders the three mutually exclusive Backend cases at wide width", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("CitrineOS v1.8.3")).toBeInTheDocument();
    });

    // Declared: plain sans, no monospace.
    const declared = screen.getByText("CitrineOS v1.8.3");
    expect(declared.className).not.toContain("font-mono");

    // Measured fallback: "Not declared" plus the host, muted monospace.
    expect(screen.getByText("Not declared")).toBeInTheDocument();
    const fallbackHost = screen.getByText("csms.example-utility.invalid:8092");
    expect(fallbackHost.className).toContain("font-mono");

    // Neither declared nor measured: the shared missing-value em dash.
    const bareRow = rowFor("run-bare");
    expect(within(bareRow).getByText("Not available")).toBeInTheDocument();
  });

  it("hides the Backend column below 1024px (TABLET_BELOW)", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("CitrineOS v1.8.3")).toBeInTheDocument();
    });

    act(() => setViewportWidth(900));

    await waitFor(() => {
      expect(screen.queryByText("CitrineOS v1.8.3")).toBeNull();
    });
  });
});

describe("RunList — Power vs limit sparkline column (PD-50-26)", () => {
  function setupFetchWithChartData(runs: unknown[]) {
    fetchUrls = [];
    global.fetch = vi.fn((url: any) => {
      const u = String(url);
      fetchUrls.push(u);
      if (u.includes("/chart-data")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              physics: [],
              meter: [
                { t: 0, actual: 5, setpoint: 10 },
                { t: 60000, actual: 8, setpoint: 10 },
              ],
            }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ runs, total: runs.length, page: 1, limit: PAGE_LIMIT }),
      } as Response);
    }) as any;
  }

  afterEach(() => {
    act(() => setViewportWidth(1024));
  });

  it("at 1200px renders the 'Power vs limit' header and footer legend, with one chart-data request per completed run", async () => {
    setupFetchWithChartData(declaredRuns);
    act(() => setViewportWidth(1200));
    renderRunList();

    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    expect(screen.getByRole("columnheader", { name: "Power vs limit" })).toBeInTheDocument();
    expect(screen.getByText("Limit")).toBeInTheDocument();
    expect(screen.getByText("Metered")).toBeInTheDocument();
    expect(screen.getByText("Run stopped early")).toBeInTheDocument();

    await waitFor(() => {
      const chartDataCalls = fetchUrls.filter(u => u.includes("/chart-data"));
      expect(chartDataCalls).toHaveLength(declaredRuns.length);
    });
  });

  it("at 1100px renders neither the header nor the legend, and makes no chart-data request", async () => {
    setupFetchWithChartData(declaredRuns);
    act(() => setViewportWidth(1100));
    renderRunList();

    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    expect(screen.queryByRole("columnheader", { name: "Power vs limit" })).toBeNull();
    expect(screen.queryByText("Run stopped early")).toBeNull();
    expect(fetchUrls.some(u => u.includes("/chart-data"))).toBe(false);
  });
});

describe("RunList — Run actions menu (T-50-06)", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  it("a non-active run's Run actions menu opens Delete, which opens the confirm dialog and sends DELETE", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(within(rowFor("run-lab")).getByRole("button", { name: /run actions/i }));
    const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
    await user.click(deleteItem);

    expect(await screen.findByText("Delete run?")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/runs/run-lab",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
  });

  it("a running run's Run actions menu has no Delete item", async () => {
    setupFetchWith([{ ...makeRun("run-active"), status: "running" }]);
    renderRunList();
    await waitFor(() => {
      expect(screen.getAllByText(/scenario-run-active/).length).toBeGreaterThan(0);
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /run actions/i }));
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });
});

describe("RunList — stacked view below 760px (RESP-02)", () => {
  afterEach(() => {
    act(() => setViewportWidth(1024));
  });

  it("stacks into label/value records with no <table>, Result badge and score trailing", async () => {
    setupFetchWith(declaredRuns);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });

    act(() => setViewportWidth(700));

    await waitFor(() => {
      expect(document.querySelector("table")).toBeNull();
    });

    const stackedRecord = screen.getByText("Load Test — B1 Patch Regression").closest("li");
    expect(stackedRecord).toBeTruthy();
    const within_ = within(stackedRecord as HTMLElement);
    expect(within_.getByText(/5 VCNs/)).toBeInTheDocument();
    // completed with no metricsJson -> "Not scored" (never fabricates "Passed").
    expect(within_.getByText("Not scored")).toBeInTheDocument();
  });
});

// ─── Phase 50 Plan 03 Task 3 — Load more footer (PD-50-06) ────────────────────

function setupFetchPaged(total: number) {
  global.fetch = vi.fn((url: any) => {
    const u = new URL(String(url), "http://localhost");
    if (!u.searchParams.has("sortBy")) {
      // One of the five per-status count requests (PD-50-05) — limit=1, no
      // sortBy — distinct from the paginated list request below.
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ runs: [], total, page: 1, limit: 1 }),
      } as Response);
    }
    const page = Number(u.searchParams.get("page") ?? 1);
    const limit = Number(u.searchParams.get("limit") ?? 20);
    const start = (page - 1) * limit;
    const count = Math.max(0, Math.min(limit, total - start));
    const runs = Array.from({ length: count }, (_, i) => makeRun(`run-p${page}-${i}`));
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ runs, total, page, limit }),
    } as Response);
  }) as any;
}

describe("RunList — Load more footer (PD-50-06)", () => {
  it('reads "Showing 20 of 45 runs" with a Load more button, appends to 40 then 45, and the button disappears at 45 of 45', async () => {
    setupFetchPaged(45);
    renderRunList();

    await waitFor(() => {
      expect(screen.getByText("Showing 20 of 45 runs")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => {
      expect(screen.getByText("Showing 40 of 45 runs")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /load more/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => {
      expect(screen.getByText("Showing 45 of 45 runs")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
  });

  it("changing the search resets the loaded list to page 1 — the infinite query key includes every filter parameter", async () => {
    setupFetchPaged(45);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("Showing 20 of 45 runs")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => {
      expect(screen.getByText("Showing 40 of 45 runs")).toBeInTheDocument();
    });

    await user.type(screen.getByPlaceholderText("Label, scenario, backend, run ID"), "x");

    await waitFor(() => {
      const text = screen.getByText(/^Showing \d+ of 45 runs$/).textContent ?? "";
      const shown = Number(/^Showing (\d+) of 45 runs$/.exec(text)?.[1] ?? "99");
      // A brand-new filter is a brand-new query key starting at page 1 — the
      // loaded count can never still reflect the pre-filter 40 rows.
      expect(shown).toBeLessThanOrEqual(20);
    });
  });
});

// ─── Phase 42 (RDECL-06) — sortable headers ───────────────────────────────────
//
// Four columns only, and each one a real button so it is reachable from the
// keyboard. The Result and Run headers plainly are not clickable.

const SORTABLE_HEADERS = ["Started", "Score", "VCNs", "Duration"];

function headerCellFor(name: string): HTMLElement {
  const btn = screen.getByRole("button", { name: new RegExp(`^sort by ${name}`, "i") });
  const th = btn.closest("th");
  if (!th) throw new Error(`no header cell for ${name}`);
  return th as HTMLElement;
}

describe("RunList sortable headers", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  it("renders a button for exactly the four sortable headers and none elsewhere", async () => {
    const { container } = renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });

    // Excludes the select-all Checkbox, which Radix renders as a <button>.
    const headerButtons = container.querySelectorAll(
      'thead th button:not([role="checkbox"])',
    );
    expect(headerButtons).toHaveLength(SORTABLE_HEADERS.length);

    for (const name of SORTABLE_HEADERS) {
      expect(
        screen.getByRole("button", { name: new RegExp(`^sort by ${name}`, "i") }),
      ).toBeInTheDocument();
    }
  });

  it("leaves the Result and Run headers inert — no button, no aria-sort", async () => {
    const { container } = renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });

    const headers = Array.from(container.querySelectorAll("thead th"));
    const resultTh = headers.find(th => th.textContent?.trim() === "Result")!;
    const runTh = headers.find(th => th.textContent?.trim() === "Run")!;

    for (const th of [resultTh, runTh]) {
      expect(th.querySelector("button")).toBeNull();
      expect(th.getAttribute("aria-sort")).toBeNull();
    }
  });

  it("defaults to Started descending and reports sort state on the header cell only", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });

    expect(headerCellFor("Started")).toHaveAttribute("aria-sort", "descending");
    for (const name of ["Score", "VCNs", "Duration"]) {
      expect(headerCellFor(name)).toHaveAttribute("aria-sort", "none");
    }

    const q = lastRunsQuery();
    expect(q.get("sortBy")).toBe("startedAt");
    expect(q.get("sortDir")).toBe("desc");
  });

  it("clicking the same header twice reverses the direction", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /^sort by started/i }));
    await waitFor(() => {
      expect(lastRunsQuery().get("sortDir")).toBe("asc");
    });
    expect(headerCellFor("Started")).toHaveAttribute("aria-sort", "ascending");

    await user.click(screen.getByRole("button", { name: /^sort by started/i }));
    await waitFor(() => {
      expect(lastRunsQuery().get("sortDir")).toBe("desc");
    });
    expect(headerCellFor("Started")).toHaveAttribute("aria-sort", "descending");
  });

  it("clicking a different header moves the sort and shows only one chevron", async () => {
    const { container } = renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /^sort by score/i }));

    await waitFor(() => {
      expect(lastRunsQuery().get("sortBy")).toBe("score");
    });
    expect(headerCellFor("Score")).toHaveAttribute("aria-sort", "descending");
    expect(headerCellFor("Started")).toHaveAttribute("aria-sort", "none");

    // Exactly one header cell reports a direction at a time.
    const sorted = Array.from(container.querySelectorAll("thead th[aria-sort]")).filter(
      th => th.getAttribute("aria-sort") !== "none",
    );
    expect(sorted).toHaveLength(1);
  });

  it("is operable from the keyboard alone", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    const durationBtn = screen.getByRole("button", { name: /^sort by duration/i });
    durationBtn.focus();
    expect(durationBtn).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(lastRunsQuery().get("sortBy")).toBe("durationSeconds");
    });
  });

  it("only ever sends a sortBy the server's four-value allow-list accepts", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();
    const allowed = new Set(["startedAt", "score", "vcnCount", "durationSeconds"]);

    for (const name of SORTABLE_HEADERS) {
      await user.click(screen.getByRole("button", { name: new RegExp(`^sort by ${name}`, "i") }));
      await waitFor(() => {
        expect(allowed.has(lastRunsQuery().get("sortBy") ?? "")).toBe(true);
      });
    }
  });
});

// ─── Phase 50 Plan 09 Task 1 — bulk delete from the selection bar ─────────────
//
// T-50-23/T-50-24: no new bulk endpoint — the fan-out goes through the
// existing per-run DELETE /api/runs/:id, one request per selected id, with a
// confirm dialog gating anything destructive.

describe("RunList — bulk delete (T-50-23/T-50-24)", () => {
  beforeEach(() => {
    setupFetchWith(declaredRuns);
  });

  it('selecting two non-running runs and confirming Delete sends exactly two DELETE requests, toasts "Deleted 2 runs", and the bar disappears', async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("checkbox", { name: /select run run-lab/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-nolabel/i }));

    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete 2 runs?")).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "This will permanently delete the selected runs and all associated telemetry, metrics, and audit pack files. This cannot be undone.",
      ),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/runs/run-lab",
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/runs/run-nolabel",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Deleted 2 runs" }));
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /selection actions/i })).toBeNull();
    });
  });

  it("Cancel in the confirm dialog sends no DELETE request", async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("checkbox", { name: /select run run-lab/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-nolabel/i }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/runs/run-lab"),
      expect.objectContaining({ method: "DELETE" }),
    );
    // Selection survives a cancelled dialog.
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });

  it('one success and one failure toasts "Deleted 1 of 2 runs" / "1 could not be deleted." (destructive), and the failed id stays selected', async () => {
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    global.fetch = vi.fn((url: any, init?: any) => {
      if (init?.method === "DELETE") {
        if (String(url).endsWith("/run-lab")) {
          return Promise.resolve({ ok: true, status: 204 } as Response);
        }
        return Promise.resolve({ ok: false, status: 500, statusText: "Internal Server Error" } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ runs: declaredRuns, total: declaredRuns.length, page: 1, limit: PAGE_LIMIT }),
      } as Response);
    }) as any;

    await user.click(screen.getByRole("checkbox", { name: /select run run-lab/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-nolabel/i }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Deleted 1 of 2 runs",
          description: "1 could not be deleted.",
          variant: "destructive",
        }),
      );
    });

    // The failed id (run-nolabel) stays selected; the succeeded one (run-lab) is removed.
    await waitFor(() => {
      expect(screen.getByText("1 selected")).toBeInTheDocument();
    });
    expect(screen.getByRole("checkbox", { name: /select run run-nolabel/i })).toHaveAttribute(
      "data-state",
      "checked",
    );
  });

  it('a selection containing a running run shows "Running runs are skipped." and sends no DELETE for it', async () => {
    setupFetchWith([...declaredRuns, { ...makeRun("run-live"), status: "running" }]);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("checkbox", { name: /select run run-lab/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-live/i }));
    await user.click(screen.getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Running runs are skipped\./)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/runs/run-lab",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    expect(global.fetch).not.toHaveBeenCalledWith(
      "/api/runs/run-live",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("Compare is disabled and the note reads \"Running runs can't be compared\" when the selection includes an active run", async () => {
    setupFetchWith([...declaredRuns, { ...makeRun("run-live"), status: "running" }]);
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("checkbox", { name: /select run run-lab/i }));
    await user.click(screen.getByRole("checkbox", { name: /select run run-live/i }));

    expect(screen.getByText("Running runs can't be compared")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compare" })).toBeDisabled();
  });
});

// ─── Phase 50 Plan 09 Task 3 — the running-run banner ─────────────────────────

function setupFetchWithActiveRun(opts: {
  active: { runId: string } | null;
  runDetail?: Record<string, unknown>;
}) {
  fetchUrls = [];
  global.fetch = vi.fn((url: any) => {
    const u = String(url);
    fetchUrls.push(u);
    if (u === "/api/runs/active") {
      if (!opts.active) {
        return Promise.resolve({ ok: false, status: 404 } as Response);
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(opts.active) } as Response);
    }
    if (opts.active && u === `/api/runs/${opts.active.runId}`) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(opts.runDetail) } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({ runs: declaredRuns, total: declaredRuns.length, page: 1, limit: PAGE_LIMIT }),
    } as Response);
  }) as any;
}

describe("RunList — running-run banner (PD-50-27)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders no banner when GET /api/runs/active 404s", async () => {
    setupFetchWithActiveRun({ active: null });
    renderRunList();
    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    expect(screen.queryByText("Open live dashboard")).toBeNull();
    expect(screen.queryByRole("link", { name: /open live dashboard/i })).toBeNull();
  });

  it("renders the badge, scenario name, VCNs/Started/elapsed/id8, and the live dashboard link; elapsed ticks after 1s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = Date.now();
    const startedAt = new Date(now - 134_000).toISOString(); // 2 min 14 s ago
    setupFetchWithActiveRun({
      active: { runId: "run-live12345" },
      runDetail: {
        id: "run-live12345",
        scenarioName: "peak-shaving",
        status: "running",
        startedAt,
        vcnCount: 12,
      },
    });
    renderRunList();

    await waitFor(() => {
      expect(screen.getByText("scale-500vcn-citrineos, run-lab")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("peak-shaving")).toBeInTheDocument();
    });

    expect(screen.getAllByText("Running").length).toBeGreaterThan(0);
    expect(screen.getByText(/12 VCNs, started/)).toBeInTheDocument();
    expect(screen.getByText(/2 min 1[4-9] s/)).toBeInTheDocument();
    expect(screen.getByText("run-live")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Open live dashboard" });
    expect(link).toHaveAttribute("href", "/");

    const metaBefore = screen.getByText(/^12 VCNs, started/).textContent ?? "";
    const secondsBefore = Number(/2 min (\d+) s/.exec(metaBefore)?.[1] ?? "0");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    await waitFor(() => {
      const metaAfter = screen.getByText(/^12 VCNs, started/).textContent ?? "";
      const secondsAfter = Number(/(\d+) min (\d+) s/.exec(metaAfter)?.[2] ?? "-1");
      expect(secondsAfter).toBeGreaterThan(secondsBefore);
    });
  });
});
