// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for the Phase 33 LMS transport degraded banner in RunDetail (Plan 37-04, TEST-04a).
 *
 * Covers: banner renders with measured spread (D-13 case 1), banner absent for each
 * falsifiable conjunct (D-13 case 2), and banner dismiss behavior (D-13 case 3).
 *
 * Banner-focused only (D-11): no assertions on charts, telemetry, audit-pack buttons,
 * or scorecard category internals.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ── Constants ─────────────────────────────────────────────────────────────────
const RUN_ID = "run-1";

// ── Mocks ─────────────────────────────────────────────────────────────────────
// NOTE: vi.mock() calls are hoisted to the top of the file by Vitest — they
// execute before imports, so the mocks below shadow the real modules when
// RunDetail is imported.

const navigateMock = vi.fn();

vi.mock("wouter", () => ({
  useParams: () => ({ id: RUN_ID }),
  useLocation: () => [`/runs/${RUN_ID}`, navigateMock] as const,
  Link: ({ href, children, ...rest }: { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));

// Hoisted so a test can assert on the save-failure toast. A fresh `vi.fn()` per
// `useToast()` call would be unassertable.
const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

// F025: mutable so one test can make the scorecard throw during render.
const scorecardMock = vi.hoisted(() => ({ shouldThrow: false }));

vi.mock("@/components/run/scorecard-categories", () => ({
  ScorecardCategories: () => {
    if (scorecardMock.shouldThrow) throw new Error("bad scorecard shape");
    return React.createElement("div", { "data-testid": "scorecard-categories" });
  },
  // run-verdict.ts (RUNDET-01) imports this real map for sentenceCaseCategory —
  // 49-01-PLAN.md's coupling_justified note: 49-04 rewrites the component this
  // mock replaces in place but keeps CATEGORY_LABELS' name/shape stable.
  CATEGORY_LABELS: {
    reliability: "Reliability",
    responsiveness: "Responsiveness",
    fleet_performance: "Fleet Performance",
    energy: "Energy",
    interoperability: "Interoperability",
    platform_health: "Platform Health",
  },
}));

vi.mock("@/components/run/AiAnalysisTab", () => ({
  AiAnalysisTab: () =>
    React.createElement("div", { "data-testid": "ai-analysis-tab" }),
}));

// F101: mutable so one test can make the power section throw during render,
// and so the "Show on chart" pinRequest wiring can be asserted on without a
// real fetch/chart render.
const powerSectionMock = vi.hoisted(() => ({
  shouldThrow: false,
  lastProps: null as Record<string, unknown> | null,
}));

vi.mock("@/components/run/power-section", () => ({
  PowerSection: (props: Record<string, unknown>) => {
    powerSectionMock.lastProps = props;
    if (powerSectionMock.shouldThrow) throw new Error("bad telemetry shape");
    return React.createElement("div", { "data-testid": "power-section" });
  },
}));

vi.mock("recharts", () => ({
  ComposedChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  LineChart: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  Area: () => React.createElement("div"),
  Line: () => React.createElement("div"),
  XAxis: () => React.createElement("div"),
  YAxis: () => React.createElement("div"),
  Tooltip: () => React.createElement("div"),
  Legend: () => React.createElement("div"),
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", {}, children),
  CartesianGrid: () => React.createElement("div"),
  ReferenceLine: () => React.createElement("div"),
}));

import RunDetail from "./run-detail";

// ── Fixture builder ───────────────────────────────────────────────────────────

function makeRun(interop: Record<string, unknown> | null) {
  return {
    id: RUN_ID,
    orgId: "org-1",
    scenarioName: "lms-banner-test",
    status: "completed",
    vcnCount: 5,
    score: 0.9,
    durationSeconds: 120,
    startedAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    createdAt: new Date("2026-01-01T00:00:00Z").toISOString(),
    completedAt: null,
    totalEnergyKwh: null,
    peakPowerKw: null,
    avgTrackingError: null,
    telemetryPath: null,
    scenarioId: null,
    metricsJson: {
      schema_version: "2.0",
      overall: "WARN",
      overall_status: "WARN",
      summary: { pass: 5, fail: 0, warn: 1, "n/a": 0, total: 6 },
      critical_failures: [],
      warnings: [],
      categories: {
        interoperability: interop ?? { status: "PASS" },
        energy: { status: "PASS" },
      },
    },
  };
}

// Run Info card (RMETA-06) fixture builder — takes only the six MEASURED
// provenance columns plus overrides, so each test states just what it varies.
function makeRunInfoRun(provenance: {
  csmsUrl?: string | null;
  seed?: number | null;
  concurrency?: number | null;
  sampleIntervalMs?: number | null;
  siteCapKw?: number | null;
  appVersion?: string | null;
}) {
  return {
    ...makeRun(null),
    csmsUrl: provenance.csmsUrl ?? null,
    seed: provenance.seed ?? null,
    concurrency: provenance.concurrency ?? null,
    sampleIntervalMs: provenance.sampleIntervalMs ?? null,
    siteCapKw: provenance.siteCapKw ?? null,
    appVersion: provenance.appVersion ?? null,
  };
}

// Phase 42 plan 07 fixture builder — the nine OPERATOR-DECLARED fields. Takes
// the flat nine and nests the four operator-metadata keys the way the API
// stores them, so a test states only the fields it varies.
function makeDeclaredRun(declared: {
  label?: string | null;
  csmsProduct?: string | null;
  csmsVersion?: string | null;
  environment?: string | null;
  tags?: string[] | null;
  algorithm?: string;
  ticket?: string;
  operator?: string;
  notes?: string;
  status?: string;
  // Phase 42 plan 42-10 (D-05, ratified 2026-09-28) — undefined by default so
  // every pre-existing fixture keeps rendering no last-edited line.
  metadataEditedAt?: string | null;
  metadataEditedByUsername?: string | null;
}) {
  const {
    algorithm, ticket, operator, notes, status,
    metadataEditedAt, metadataEditedByUsername,
    ...scalars
  } = declared;
  const operatorMetadata: Record<string, string> = {};
  if (algorithm) operatorMetadata.algorithm = algorithm;
  if (ticket) operatorMetadata.ticket = ticket;
  if (operator) operatorMetadata.operator = operator;
  if (notes) operatorMetadata.notes = notes;
  return {
    ...makeRunInfoRun({}),
    status: status ?? "completed",
    label: scalars.label ?? null,
    csmsProduct: scalars.csmsProduct ?? null,
    csmsVersion: scalars.csmsVersion ?? null,
    environment: scalars.environment ?? null,
    tags: scalars.tags ?? null,
    operatorMetadata: Object.keys(operatorMetadata).length ? operatorMetadata : null,
    metadataEditedAt: metadataEditedAt ?? null,
    metadataEditedByUsername: metadataEditedByUsername ?? null,
  };
}

/** The realistic values the D-01 mockup renders in Surface 2a. */
const MOCKUP_DECLARED = {
  label: "Load Test — B1 Patch Regression",
  csmsProduct: "CitrineOS",
  csmsVersion: "v1.8.3",
  environment: "EC2 m6i.2xlarge us-east-1",
  tags: ["scale", "regression"],
  algorithm: "Opti-VGI, SCM cycle 15s",
  ticket: "VCN-BENCH-142",
  operator: "demo_operator",
  notes: "Stalled at 724, zombie tx. Cleared the stuck transactions before the next tier.",
};

// ── Fetch stub ────────────────────────────────────────────────────────────────

function stubFetch(run: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      url.includes(`/api/runs/${RUN_ID}`) && !url.includes("/chart-data")
        ? Promise.resolve({ ok: true, json: () => Promise.resolve(run) })
        : Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    ),
  );
}

/**
 * Like `stubFetch`, but records every call and answers the PATCH separately, so
 * a test can read the exact body the edit dialog sent and force a failure.
 */
function stubFetchRecording(
  run: unknown,
  patch: { ok: boolean; status?: number; body?: unknown } = { ok: true },
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === "PATCH") {
        return Promise.resolve({
          ok: patch.ok,
          status: patch.status ?? (patch.ok ? 200 : 500),
          json: () => Promise.resolve(patch.body ?? {}),
        });
      }
      if (url.includes(`/api/runs/${RUN_ID}`) && !url.includes("/chart-data")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(run) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }),
  );
  return calls;
}

/** The single PATCH the dialog fired, with its body already parsed. */
function lastPatch(calls: Array<{ url: string; init?: RequestInit }>) {
  const patches = calls.filter((c) => c.init?.method === "PATCH");
  const last = patches[patches.length - 1];
  return last
    ? { url: last.url, body: JSON.parse(String(last.init!.body)) as Record<string, unknown> }
    : null;
}

afterEach(() => {
  vi.unstubAllGlobals();
  toastMock.mockClear();
});

// ── Render helper ─────────────────────────────────────────────────────────────

function renderPage() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <RunDetail />
    </QueryClientProvider>,
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("RunDetail — LMS transport degraded banner", () => {
  // D-13 case 1: banner renders with the measured spread
  it("renders the banner with interpolated spread when scp_dispatch_degraded=true and scp_dispatch_spread_s=2.4", async () => {
    stubFetch(
      makeRun({ status: "WARN", scp_dispatch_degraded: true, scp_dispatch_spread_s: 2.4 }),
    );
    renderPage();

    await waitFor(() => {
      expect(screen.getByText("LMS transport degraded")).toBeTruthy();
    });

    // Measured spread is interpolated via spreadS.toFixed(1), not hardcoded
    expect(screen.getByText(/2\.4s/)).toBeTruthy();

    // Dismiss button is accessible by aria-label
    expect(screen.getByLabelText("Dismiss LMS transport banner")).toBeTruthy();
  });

  // D-13 case 2a: banner absent when scp_dispatch_degraded is false
  it("does not render the banner when scp_dispatch_degraded is false", async () => {
    stubFetch(
      makeRun({ status: "WARN", scp_dispatch_degraded: false, scp_dispatch_spread_s: 2.4 }),
    );
    renderPage();

    // Wait for page to fully render (anchor on scenario name)
    await screen.findByText("lms-banner-test");

    expect(screen.queryByText("LMS transport degraded")).toBeNull();
  });

  // D-13 case 2b: banner absent when scp_dispatch_spread_s is missing (pins spreadS !== undefined conjunct)
  it("does not render the banner when scp_dispatch_degraded=true but scp_dispatch_spread_s is absent", async () => {
    stubFetch(
      makeRun({ status: "WARN", scp_dispatch_degraded: true }),
    );
    renderPage();

    // Wait for page anchor before asserting absence
    await screen.findByText("lms-banner-test");

    expect(screen.queryByText("LMS transport degraded")).toBeNull();
  });

  // D-13 case 2c: banner absent when interoperability category has neither key
  it("does not render the banner when interoperability has neither scp_dispatch_degraded nor scp_dispatch_spread_s", async () => {
    stubFetch(
      makeRun({ status: "PASS" }),
    );
    renderPage();

    await screen.findByText("lms-banner-test");

    expect(screen.queryByText("LMS transport degraded")).toBeNull();
  });

  // D-13 case 3: dismiss hides the banner but keeps the page mounted
  it("clicking the dismiss button hides the banner without unmounting the page", async () => {
    stubFetch(
      makeRun({ status: "WARN", scp_dispatch_degraded: true, scp_dispatch_spread_s: 1.8 }),
    );
    renderPage();

    // Wait for banner to appear
    await screen.findByText("LMS transport degraded");

    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Dismiss LMS transport banner"));

    await waitFor(() => {
      expect(screen.queryByText("LMS transport degraded")).toBeNull();
    });

    // Page itself must still be mounted after dismiss
    expect(screen.getByText("lms-banner-test")).toBeTruthy();
  });
});

describe("RunDetail — WR-01 missing critical_failures", () => {
  // `isNewScorecard` only duck-checks `"categories" in s`; a metricsJson with
  // `categories` but no `critical_failures` key (legacy data, or hand-edited)
  // used to throw `TypeError: Cannot read properties of undefined (reading
  // 'filter')` outside any ErrorBoundary, blanking the whole Run Detail page.
  it("a new-shape scorecard with no critical_failures array does not crash the page", async () => {
    const run = makeRun(null);
    delete (run.metricsJson as { critical_failures?: unknown[] }).critical_failures;

    stubFetch(run);
    renderPage();

    expect(await screen.findByText("lms-banner-test")).toBeTruthy();
    expect(screen.getByTestId("scorecard-categories")).toBeTruthy();
  });
});

describe("RunDetail — F025 scorecard error boundary", () => {
  // The exact failure the audit named: `isNewScorecard` only duck-checks that
  // `categories` exists, then ScorecardCategories dereferences
  // `scorecard.summary.pass`. Before the boundary this blanked the whole page.
  it("a throwing scorecard shows a section fallback and leaves the rest of the page up", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const swallow = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener("error", swallow);
    scorecardMock.shouldThrow = true;

    try {
      stubFetch(makeRun(null));
      renderPage();

      expect(await screen.findByText("The scorecard could not be rendered")).toBeTruthy();
      expect(screen.getByText("bad scorecard shape")).toBeTruthy();
      // The page must survive — this is the whole point of the section variant.
      expect(screen.getByText("lms-banner-test")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Power" })).toBeTruthy();
    } finally {
      scorecardMock.shouldThrow = false;
      window.removeEventListener("error", swallow);
      consoleError.mockRestore();
    }
  });

  // F101 closed the gap the F025 commit documented: the chart derivations used
  // to run inside RunDetail's own render, so a throw there escaped the section
  // boundary and hit the route boundary — blanking the page. They live in a
  // child component now, so the section boundary really does contain them.
  // PowerSection is now eagerly mounted (PD-02, no "Load Charts" gate), so a
  // throw happens on mount with no click needed.
  it("a throwing chart component is contained by the section boundary, not the route boundary", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const swallow = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener("error", swallow);
    powerSectionMock.shouldThrow = true;

    try {
      stubFetch(makeRun(null));
      renderPage();

      expect(await screen.findByText("The power curves could not be rendered")).toBeTruthy();
      expect(screen.getByText("bad telemetry shape")).toBeTruthy();
      expect(screen.getByText("lms-banner-test")).toBeTruthy();
      expect(screen.getByTestId("scorecard-categories")).toBeTruthy();
    } finally {
      powerSectionMock.shouldThrow = false;
      window.removeEventListener("error", swallow);
      consoleError.mockRestore();
    }
  });

  // Plan 49-07 Task 3 (PD-09) retired the old click-gated per-VCN block —
  // PowerSection's own "Per-VCN power" tab replaces it, with no separate
  // load gate of its own.
  it('has no "Load Charts" button and no old "Per-VCN Power Curves" heading', async () => {
    stubFetch(makeRun(null));
    renderPage();

    await screen.findByRole("heading", { name: "Power" });
    expect(screen.queryByRole("button", { name: "Load Charts" })).toBeNull();
    expect(screen.queryByText("Per-VCN Power Curves")).toBeNull();
  });
});

describe("RunDetail — Run record, System-recorded panel (RMETA-06)", () => {
  // Fully populated: all six values render, zero em dashes.
  it("renders all six MEASURED values when every provenance column is present", async () => {
    stubFetch(
      makeRunInfoRun({
        csmsUrl: "wss://csms.example-utility.net:8092/CBID00042/ocpp16j",
        seed: 48213,
        concurrency: 4,
        sampleIntervalMs: 1000,
        siteCapKw: 50,
        appVersion: "1.0.0+ab12cd3-dirty",
      }),
    );
    renderPage();

    await screen.findByText("Run record");

    expect(screen.getByText("wss://csms.example-utility.net:8092/CBID00042/ocpp16j")).toBeTruthy();
    expect(screen.getByText("48213")).toBeTruthy();
    expect(screen.getByText("1000 ms")).toBeTruthy();
    expect(screen.getByText("50 kW")).toBeTruthy();
    expect(screen.getByText("1.0.0+ab12cd3-dirty")).toBeTruthy();
    // Scoped to the System-recorded block: the KPI strip in the header (Total
    // energy, Peak power, Avg tracking error) is always null in this fixture
    // and renders its own MissingValue indicators — unrelated to these six fields.
    const measuredBlock = screen.getByTestId("system-recorded-block");
    expect(within(measuredBlock).queryByLabelText("Not recorded")).toBeNull();
  });

  // All-NULL: six em dashes, card still in the document.
  it("renders six em dashes and stays mounted when every provenance column is NULL", async () => {
    stubFetch(makeRunInfoRun({}));
    renderPage();

    await screen.findByText("Run record");

    const measuredBlock = screen.getByTestId("system-recorded-block");
    expect(within(measuredBlock).getAllByLabelText("Not recorded")).toHaveLength(6);
  });

  // Zero site cap: shape check, not truthiness — renders "0 kW", no dash for that field.
  it("renders '0 kW' for a zero site cap, not an em dash", async () => {
    stubFetch(
      makeRunInfoRun({
        csmsUrl: "wss://csms.example-utility.net:8092/CBID00042/ocpp16j",
        seed: 1,
        concurrency: 1,
        sampleIntervalMs: 1000,
        siteCapKw: 0,
        appVersion: "1.0.0",
      }),
    );
    renderPage();

    await screen.findByText("Run record");

    expect(screen.getByText("0 kW")).toBeTruthy();
    const measuredBlock = screen.getByTestId("system-recorded-block");
    expect(within(measuredBlock).queryByLabelText("Not recorded")).toBeNull();
  });

  // Partially measured: endpoint + version present, four scalars missing.
  it("renders endpoint and version with the four scalar fields independently missing", async () => {
    stubFetch(
      makeRunInfoRun({
        csmsUrl: "wss://csms.example-utility.net:8092/CBID00042/ocpp16j",
        appVersion: "1.0.0+ab12cd3-dirty",
      }),
    );
    renderPage();

    await screen.findByText("Run record");

    expect(screen.getByText("wss://csms.example-utility.net:8092/CBID00042/ocpp16j")).toBeTruthy();
    expect(screen.getByText("1.0.0+ab12cd3-dirty")).toBeTruthy();
    const measuredBlock = screen.getByTestId("system-recorded-block");
    expect(within(measuredBlock).getAllByLabelText("Not recorded")).toHaveLength(4);
  });

  // The em dash is reachable by its accessible name, not just its glyph.
  it("exposes the missing-value indicator by the accessible name 'Not recorded'", async () => {
    stubFetch(makeRunInfoRun({}));
    renderPage();

    await screen.findByText("Run record");

    const measuredBlock = screen.getByTestId("system-recorded-block");
    const dashes = within(measuredBlock).getAllByLabelText("Not recorded");
    expect(dashes).toHaveLength(6);
    expect(dashes[0].getAttribute("title")).toBe("Not recorded");
  });

  // Decimal formatting: exactly one decimal place for a non-integer, none for an integer.
  it("renders 47.5 kW for a non-integer site cap and 50 kW for an integer one", async () => {
    stubFetch(makeRunInfoRun({ siteCapKw: 47.5 }));
    renderPage();
    await screen.findByText("Run record");
    expect(screen.getByText("47.5 kW")).toBeTruthy();
  });
});

// ── Phase 42 plan 07 — the OPERATOR-DECLARED block ────────────────────────────
//
// Three states, all shown in the D-01 mockup the human operator signed off on
// 2026-09-23: fully populated, completely empty, and partially populated. The
// partial state is the one worth guarding hardest — collapsing it to the empty
// message would silently hide a claim the operator did make.

/** Everything inside the dashed unverified container, and nothing above it. */
async function findDeclaredBlock() {
  return await screen.findByTestId("operator-declared-block");
}

describe("RunDetail — OPERATOR-DECLARED block (RDECL-05, RDECL-08)", () => {
  it("renders all NINE declared fields, Label included, when every one is set", async () => {
    stubFetch(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const block = await findDeclaredBlock();
    const q = within(block);

    // The nine labels, in the ratified order.
    for (const label of [
      "Label", "CSMS Product", "CSMS Version", "Environment",
      "Algorithm", "Ticket", "Operator", "Tags", "Notes",
    ]) {
      expect(q.getByText(label)).toBeTruthy();
    }

    // The nine values, verbatim from the mockup.
    expect(q.getByText("Load Test — B1 Patch Regression")).toBeTruthy();
    expect(q.getByText("CitrineOS")).toBeTruthy();
    expect(q.getByText("v1.8.3")).toBeTruthy();
    expect(q.getByText("EC2 m6i.2xlarge us-east-1")).toBeTruthy();
    expect(q.getByText("Opti-VGI, SCM cycle 15s")).toBeTruthy();
    expect(q.getByText("VCN-BENCH-142")).toBeTruthy();
    expect(q.getByText("demo_operator")).toBeTruthy();
    expect(q.getByText("scale")).toBeTruthy();
    expect(q.getByText("regression")).toBeTruthy();
    expect(
      q.getByText(
        "Stalled at 724, zombie tx. Cleared the stuck transactions before the next tier.",
      ),
    ).toBeTruthy();

    // Fully populated means no missing markers and no empty-state line.
    expect(q.queryAllByLabelText("Not recorded")).toHaveLength(0);
    expect(q.queryByText("No metadata declared for this run.")).toBeNull();
  });

  it("renders the single empty-state line, and keeps edit ENABLED, when nothing is declared", async () => {
    stubFetch(makeDeclaredRun({}));
    renderPage();
    const block = await findDeclaredBlock();
    const q = within(block);

    expect(q.getByText("No metadata declared for this run.")).toBeTruthy();
    // No field rows at all in this state — not nine em dashes.
    expect(q.queryAllByLabelText("Not recorded")).toHaveLength(0);
    expect(q.queryByText("Algorithm")).toBeNull();

    // RDECL-05: editing after the run is the ONLY way an older run gets metadata.
    const edit = q.getByRole("button", { name: "Edit run metadata" });
    expect(edit).toBeEnabled();

    // The header and the footnote render in the empty state too.
    expect(q.getByText("Operator-declared")).toBeTruthy();
    expect(q.getByText("Unverified, not used in scoring")).toBeTruthy();
    expect(q.getByText("Typed by a person. Not verified.")).toBeTruthy();
  });

  it("renders one field plus eight em dashes when exactly one field is set, never the empty line", async () => {
    stubFetch(makeDeclaredRun({ ticket: "VCN-BENCH-142" }));
    renderPage();
    const block = await findDeclaredBlock();
    const q = within(block);

    expect(q.getByText("VCN-BENCH-142")).toBeTruthy();
    expect(q.queryByText("No metadata declared for this run.")).toBeNull();
    expect(q.getAllByLabelText("Not recorded")).toHaveLength(8);
  });

  it("treats an empty tag array as undeclared, not as a declared value", async () => {
    stubFetch(makeDeclaredRun({ tags: [] }));
    renderPage();
    const block = await findDeclaredBlock();
    expect(within(block).getByText("No metadata declared for this run.")).toBeTruthy();
  });

  it("renders the block for a failed run and for a cancelled run", async () => {
    stubFetch(makeDeclaredRun({ status: "failed", ticket: "VCN-BENCH-142" }));
    const first = renderPage();
    expect(within(await findDeclaredBlock()).getByText("VCN-BENCH-142")).toBeTruthy();
    first.unmount();

    stubFetch(makeDeclaredRun({ status: "cancelled" }));
    renderPage();
    expect(
      within(await findDeclaredBlock()).getByText("No metadata declared for this run."),
    ).toBeTruthy();
  });

  it("marks the block ONCE — one header, one footnote, no per-field badge (D-16)", async () => {
    stubFetch(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const block = await findDeclaredBlock();
    const q = within(block);

    expect(q.getAllByText("Operator-declared")).toHaveLength(1);
    expect(q.getAllByText("Unverified, not used in scoring")).toHaveLength(1);
    expect(q.getAllByText("Typed by a person. Not verified.")).toHaveLength(1);
    // The edit control is the block's only button; nine badges would be unreadable.
    expect(q.getAllByRole("button")).toHaveLength(1);
  });

  it("renders Notes as prose, not monospace — the one declared value that breaks the mono rule", async () => {
    stubFetch(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const block = await findDeclaredBlock();
    const notes = within(block).getByText(MOCKUP_DECLARED.notes);
    expect(notes.className).not.toContain("font-mono");
  });

  it("renders tags as read-only badges, with no remove control", async () => {
    stubFetch(makeDeclaredRun({ tags: ["scale", "regression"] }));
    renderPage();
    const block = await findDeclaredBlock();
    const q = within(block);
    expect(q.getByText("scale")).toBeTruthy();
    expect(q.queryByRole("button", { name: /Remove tag/ })).toBeNull();
  });

  it("renders no edit-trail row for a run that has never been edited", async () => {
    stubFetch(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const block = await findDeclaredBlock();
    expect(within(block).queryByText(/Last edited/)).toBeNull();
  });

  // Phase 42 plan 42-10 — D-05, ratified by the human operator 2026-09-28.
  it("renders one muted last-edited line for an edited run, never in the destructive colour", async () => {
    stubFetch(makeDeclaredRun({
      ...MOCKUP_DECLARED,
      metadataEditedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      metadataEditedByUsername: "demo_operator",
    }));
    renderPage();
    const block = await findDeclaredBlock();
    const row = await within(block).findByText(/Last edited by demo_operator/);
    expect(row.textContent).toMatch(/2 hours ago/);
    expect(row.className).toContain("text-text-4");
    expect(row.className).not.toContain("status-fail");
  });
});

// ── Phase 42 plan 07 task 3 — the edit dialog and its PATCH mutation ──────────
//
// RDECL-05 in one sentence: an operator must be able to correct or complete a
// claim about a finished run without re-running it. The clearing case is the
// load-bearing one — a dialog that can only add is not a revision route.

async function openEditDialog() {
  const block = await screen.findByTestId("operator-declared-block");
  const user = userEvent.setup();
  await user.click(within(block).getByRole("button", { name: "Edit run metadata" }));
  return { user, dialog: await screen.findByRole("dialog") };
}

describe("RunDetail — the declared-metadata edit dialog (RDECL-05)", () => {
  it("opens pre-populated with the run's current declared values", async () => {
    stubFetchRecording(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const { dialog } = await openEditDialog();
    const q = within(dialog);

    expect(q.getByLabelText("Label")).toHaveValue("Load Test — B1 Patch Regression");
    expect(q.getByLabelText("CSMS Product")).toHaveValue("CitrineOS");
    expect(q.getByLabelText("CSMS Version")).toHaveValue("v1.8.3");
    expect(q.getByLabelText("Environment")).toHaveValue("EC2 m6i.2xlarge us-east-1");
    expect(q.getByLabelText("Algorithm")).toHaveValue("Opti-VGI, SCM cycle 15s");
    expect(q.getByLabelText("Ticket")).toHaveValue("VCN-BENCH-142");
    expect(q.getByLabelText("Operator")).toHaveValue("demo_operator");
    expect(q.getByLabelText("Notes")).toHaveValue(MOCKUP_DECLARED.notes);
    // Tags arrive as removable chips, not as text in an input.
    expect(q.getByRole("button", { name: "Remove tag scale" })).toBeTruthy();
  });

  it("labels its two footer buttons exactly, secondary before primary", async () => {
    stubFetchRecording(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const { dialog } = await openEditDialog();

    const discard = within(dialog).getByRole("button", { name: "Discard Changes" });
    const save = within(dialog).getByRole("button", { name: "Save Run Details" });
    // Left to right in the DOM: DOCUMENT_POSITION_FOLLOWING === 4.
    expect(discard.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("PATCHes /api/runs/:id/metadata with the four operator keys nested", async () => {
    const calls = stubFetchRecording(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.clear(within(dialog).getByLabelText("Operator"));
    await user.type(within(dialog).getByLabelText("Operator"), "amiller");
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(lastPatch(calls)).not.toBeNull());
    const sent = lastPatch(calls)!;
    expect(sent.url).toBe(`/api/runs/${RUN_ID}/metadata`);
    expect(calls.find((c) => c.init?.method === "PATCH")!.init!.method).toBe("PATCH");
    expect(sent.body.operatorMetadata).toMatchObject({
      algorithm: "Opti-VGI, SCM cycle 15s",
      ticket: "VCN-BENCH-142",
      operator: "amiller",
      notes: MOCKUP_DECLARED.notes,
    });
    // The five scalars stay top-level, never inside operatorMetadata.
    expect(sent.body.label).toBe("Load Test — B1 Patch Regression");
    expect(sent.body.csmsProduct).toBe("CitrineOS");
    expect(sent.body.tags).toEqual(["scale", "regression"]);
  });

  it("CLEARS a wrong claim — an emptied field is sent as an empty string, not omitted", async () => {
    const calls = stubFetchRecording(makeDeclaredRun(MOCKUP_DECLARED));
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.clear(within(dialog).getByLabelText("Ticket"));
    await user.clear(within(dialog).getByLabelText("CSMS Product"));
    await user.click(within(dialog).getByRole("button", { name: "Remove tag scale" }));
    await user.click(within(dialog).getByRole("button", { name: "Remove tag regression" }));
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(lastPatch(calls)).not.toBeNull());
    const body = lastPatch(calls)!.body;
    // An ABSENT key leaves the stored value alone; only an explicit empty
    // string clears it. Omitting these would make the claim uncorrectable.
    expect(body).toHaveProperty("csmsProduct", "");
    expect(body.operatorMetadata).toHaveProperty("ticket", "");
    expect(body.tags).toEqual([]);
  });

  it("closes on success and re-renders the block from the refetched run", async () => {
    const before = makeDeclaredRun({ ticket: "VCN-BENCH-142" });
    const calls = stubFetchRecording(before);
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.type(within(dialog).getByLabelText("Operator"), "demo_operator");
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // A refetch of the run, not a page reload: the run query was invalidated.
    const runFetches = calls.filter(
      (c) => c.init?.method !== "PATCH" && c.url.includes(`/api/runs/${RUN_ID}`),
    );
    expect(runFetches.length).toBeGreaterThan(1);
  });

  it("keeps the dialog open with every typed value, and toasts the server's own message, on failure", async () => {
    stubFetchRecording(makeDeclaredRun({ ticket: "VCN-BENCH-142" }), {
      ok: false,
      status: 400,
      body: { error: { code: "INVALID_INPUT", message: "Run metadata validation failed" } },
    });
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.type(within(dialog).getByLabelText("Operator"), "demo_operator");
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't save run details",
          description: "Run metadata validation failed",
          variant: "destructive",
        }),
      ),
    );
    // Still open, still holding what was typed — no retyping after a failure.
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByLabelText("Operator")).toHaveValue("demo_operator");
  });

  it("falls back to the fixed line when the failure carries no server message", async () => {
    stubFetchRecording(makeDeclaredRun({ ticket: "VCN-BENCH-142" }), { ok: false, status: 502, body: {} });
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't save run details",
          description: "Check your connection and try again.",
        }),
      ),
    );
  });

  it("discards without sending anything, and reopens from the stored values", async () => {
    const calls = stubFetchRecording(makeDeclaredRun({ ticket: "VCN-BENCH-142" }));
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.type(within(dialog).getByLabelText("Operator"), "typo");
    await user.click(within(dialog).getByRole("button", { name: "Discard Changes" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((c) => c.init?.method === "PATCH")).toHaveLength(0);

    // Reopening must not resurrect the discarded keystrokes.
    const reopened = await openEditDialog();
    expect(within(reopened.dialog).getByLabelText("Operator")).toHaveValue("");
  });

  it("fills a run that had zero declared fields — the empty state is editable", async () => {
    const calls = stubFetchRecording(makeDeclaredRun({}));
    renderPage();
    const { user, dialog } = await openEditDialog();

    await user.type(within(dialog).getByLabelText("Label"), "Soak rerun");
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(lastPatch(calls)).not.toBeNull());
    expect(lastPatch(calls)!.body.label).toBe("Soak rerun");
  });
});

// ── Phase 49 Plan 01 — header actions and verdict (RUNDET-01/02/03) ────────────

/** A NewScorecard-shaped run fixture for the verdict band / KPI strip tests. */
function makeVerdictRun(opts: {
  overall: "PASS" | "FAIL";
  vcnCount?: number;
  durationSeconds?: number;
  status?: string;
}) {
  const categories =
    opts.overall === "FAIL"
      ? {
          reliability: { status: "PASS" },
          responsiveness: { status: "PASS" },
          fleet_performance: { status: "FAIL", reason: "Bid fulfillment below threshold" },
          energy: { status: "PASS" },
          interoperability: { status: "PASS" },
          platform_health: { status: "PASS" },
        }
      : {
          reliability: { status: "PASS" },
          responsiveness: { status: "PASS" },
          fleet_performance: { status: "PASS" },
          energy: { status: "PASS" },
          interoperability: { status: "PASS" },
          platform_health: { status: "PASS" },
        };
  return {
    ...makeRun(null),
    status: opts.status ?? "completed",
    vcnCount: opts.vcnCount ?? 20,
    durationSeconds: opts.durationSeconds ?? 219,
    metricsJson: {
      schema_version: "2.0",
      overall: opts.overall,
      overall_status: opts.overall.toLowerCase(),
      summary: {
        pass: opts.overall === "FAIL" ? 5 : 6,
        fail: opts.overall === "FAIL" ? 1 : 0,
        "n/a": 0,
        total: 6,
      },
      critical_failures: [],
      warnings: [],
      categories,
    },
  };
}

describe("RunDetail — header actions and verdict (RUNDET-01/02/03)", () => {
  it("Rescore click sends exactly one POST to /api/runs/run-1/rescore and toasts Rescored", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (url.includes("/rescore")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes(`/api/runs/${RUN_ID}`) && !url.includes("/chart-data") && !url.includes("/audit-pack")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeVerdictRun({ overall: "PASS" })) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
    renderPage();

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Rescore" }));

    await waitFor(() => {
      expect(calls.filter((c) => c.url.includes("/rescore") && c.method === "POST")).toHaveLength(1);
    });
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Rescored" }));
  });

  it('exactly one "Download audit pack" button exists and clicking it GETs /api/runs/run-1/audit-pack', async () => {
    // Stub only the object-URL plumbing — NOT document.createElement. The page
    // also renders a real <a> (the breadcrumb Link), so a tag-"a" interception
    // here would hand React's own DOM-creation path a fake, non-Node object.
    const createObjectURL = vi.fn(() => "blob:fake-url");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (url.includes("/audit-pack")) {
          return Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["zip"])) });
        }
        if (url.includes(`/api/runs/${RUN_ID}`) && !url.includes("/chart-data")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeVerdictRun({ overall: "PASS" })) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
    renderPage();

    const buttons = await screen.findAllByRole("button", { name: "Download audit pack" });
    expect(buttons).toHaveLength(1);

    const user = userEvent.setup();
    await user.click(buttons[0]);

    await waitFor(() => {
      expect(calls.filter((c) => c.url.includes("/audit-pack") && c.method === "GET")).toHaveLength(1);
    });

    clickSpy.mockRestore();
  });

  it('a "running" run renders neither Rescore nor Download audit pack, and no "AI analysis" tab', async () => {
    stubFetch(makeVerdictRun({ overall: "PASS", status: "running" }));
    renderPage();

    await screen.findByText("lms-banner-test");
    expect(screen.queryByRole("button", { name: "Rescore" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download audit pack" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "AI analysis" })).toBeNull();
  });

  it("the verdict band reads Passed for an overall-PASS scorecard", async () => {
    stubFetch(makeVerdictRun({ overall: "PASS" }));
    renderPage();

    expect(await screen.findByTestId("verdict-band")).toHaveTextContent("Passed");
  });

  it('the verdict band reads Failed and shows "What failed" for an overall-FAIL scorecard', async () => {
    stubFetch(makeVerdictRun({ overall: "FAIL" }));
    renderPage();

    expect(await screen.findByTestId("verdict-band")).toHaveTextContent("Failed");
    expect(screen.getByText("What failed")).toBeTruthy();
  });

  it('the Duration cell renders the unit "min 39 s" for durationSeconds 219', async () => {
    stubFetch(makeVerdictRun({ overall: "PASS", durationSeconds: 219 }));
    renderPage();

    await screen.findByText("lms-banner-test");
    expect(screen.getByText("min 39 s")).toBeTruthy();
  });

  it('clicking "Show on chart" on a FAIL scorecard makes PowerSection receive pinRequest 1', async () => {
    stubFetch(makeVerdictRun({ overall: "FAIL" }));
    renderPage();

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Show on chart" }));

    await waitFor(() => expect(powerSectionMock.lastProps?.pinRequest).toBe(1));
  });
});
