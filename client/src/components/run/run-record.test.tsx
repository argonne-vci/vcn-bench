// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Phase 49 plan 05 — `RunRecord`, the standalone "Run record" block lifted out
 * of `run-detail.tsx` (Run Detail v8.dc.html lines 144-163). Mounted by Plan
 * 49-07; this file tests the component on its own.
 *
 * Covers: the System-recorded panel (six MEASURED values), the
 * Operator-declared panel (nine declared fields + empty state, ratified Phase
 * 42 behaviour), the edit dialog's PATCH mutation, and the EV models
 * disclosure (task 2).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, waitFor, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Run } from "@shared/schema";
import { RunRecord, buildMetadataPatchBody, runToFormValue } from "./run-record";

void React;

const RUN_ID = "run-1";

// TagInput self-fetches org tags via apiJson when RunRecord renders
// RunMetadataForm without a `suggestions` prop (parity with run-detail.tsx's
// existing usage) — stub it so that is never a live call.
vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiJson: vi.fn(async () => ({ tags: [] })),
  };
});

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toastMock.mockClear();
});

type TestRun = Run & { metadataEditedByUsername: string | null };

function makeRun(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: RUN_ID,
    scenarioName: "run-record-test",
    vcnCount: 5,
    status: "completed",
    score: 0.9,
    telemetryPath: null,
    totalEnergyKwh: null,
    peakPowerKw: null,
    durationSeconds: 120,
    avgTrackingError: null,
    userId: "user-1",
    orgId: "org-1",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    completedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    loadType: "EVSE/EV",
    protocol: "OCPP 1.6J",
    evModelConfig: null,
    metricsJson: null,
    scenarioId: null,
    csmsUrl: null,
    seed: null,
    concurrency: null,
    sampleIntervalMs: null,
    siteCapKw: null,
    appVersion: null,
    label: null,
    csmsProduct: null,
    csmsVersion: null,
    environment: null,
    tags: null,
    operatorMetadata: null,
    metadataEditedAt: null,
    metadataEditedBy: null,
    metadataEditedByUsername: null,
    ...overrides,
  } as TestRun;
}

/** The realistic values the D-01 mockup renders — same fixture run-detail.test.tsx uses. */
const MOCKUP_DECLARED = {
  label: "Load Test — B1 Patch Regression",
  csmsProduct: "CitrineOS",
  csmsVersion: "v1.8.3",
  environment: "EC2 m6i.2xlarge us-east-1",
  tags: ["scale", "regression"],
  operatorMetadata: {
    algorithm: "Opti-VGI, SCM cycle 15s",
    ticket: "VCN-BENCH-142",
    operator: "demo_operator",
    notes: "Stalled at 724, zombie tx. Cleared the stuck transactions before the next tier.",
  },
};

function stubFetch(patch: { ok: boolean; status?: number; body?: unknown } = { ok: true }) {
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
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }),
  );
  return calls;
}

function lastPatch(calls: Array<{ url: string; init?: RequestInit }>) {
  const patches = calls.filter((c) => c.init?.method === "PATCH");
  const last = patches[patches.length - 1];
  return last
    ? { url: last.url, body: JSON.parse(String(last.init!.body)) as Record<string, unknown> }
    : null;
}

function renderRecord(run: TestRun) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RunRecord run={run} />
    </QueryClientProvider>,
  );
}

async function openEditDialog() {
  const block = await screen.findByTestId("operator-declared-block");
  const user = userEvent.setup();
  await user.click(within(block).getByRole("button", { name: "Edit run metadata" }));
  return { user, dialog: await screen.findByRole("dialog") };
}

// ── buildMetadataPatchBody / runToFormValue — pure helpers ──────────────────

describe("buildMetadataPatchBody", () => {
  it("sends all nine keys, nesting the four operator keys under operatorMetadata", () => {
    const body = buildMetadataPatchBody({
      label: "L",
      csmsProduct: "P",
      csmsVersion: "V",
      environment: "E",
      tags: ["a"],
      algorithm: "Alg",
      ticket: "T",
      operator: "O",
      notes: "N",
    });
    expect(body).toEqual({
      label: "L",
      csmsProduct: "P",
      csmsVersion: "V",
      environment: "E",
      tags: ["a"],
      operatorMetadata: { algorithm: "Alg", ticket: "T", operator: "O", notes: "N" },
    });
  });

  it("sends an empty string for every omitted key — never drops an emptied field", () => {
    const body = buildMetadataPatchBody({});
    expect(body).toEqual({
      label: "",
      csmsProduct: "",
      csmsVersion: "",
      environment: "",
      tags: [],
      operatorMetadata: { algorithm: "", ticket: "", operator: "", notes: "" },
    });
  });
});

describe("runToFormValue", () => {
  it("flattens the nested operatorMetadata into the flat form shape", () => {
    const run = makeRun(MOCKUP_DECLARED);
    expect(runToFormValue(run)).toEqual({
      label: MOCKUP_DECLARED.label,
      csmsProduct: MOCKUP_DECLARED.csmsProduct,
      csmsVersion: MOCKUP_DECLARED.csmsVersion,
      environment: MOCKUP_DECLARED.environment,
      tags: MOCKUP_DECLARED.tags,
      algorithm: MOCKUP_DECLARED.operatorMetadata.algorithm,
      ticket: MOCKUP_DECLARED.operatorMetadata.ticket,
      operator: MOCKUP_DECLARED.operatorMetadata.operator,
      notes: MOCKUP_DECLARED.operatorMetadata.notes,
    });
  });

  it("omits keys the run never declared", () => {
    expect(runToFormValue(makeRun())).toEqual({});
  });
});

// ── System-recorded panel ────────────────────────────────────────────────────

describe("RunRecord — System-recorded panel", () => {
  it("renders all six MEASURED values when present", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        csmsUrl: "wss://csms.example-utility.net:8092/CBID00042/ocpp16j",
        seed: 48213,
        concurrency: 4,
        sampleIntervalMs: 1000,
        siteCapKw: 50,
        appVersion: "1.0.0+ab12cd3-dirty",
      }),
    );
    const block = await screen.findByTestId("system-recorded-block");
    const q = within(block);

    expect(q.getByText("wss://csms.example-utility.net:8092/CBID00042/ocpp16j")).toBeTruthy();
    expect(q.getByText("48213")).toBeTruthy();
    expect(q.getByText("1000 ms")).toBeTruthy();
    expect(q.getByText("50 kW")).toBeTruthy();
    expect(q.getByText("1.0.0+ab12cd3-dirty")).toBeTruthy();
    expect(q.queryByLabelText("Not recorded")).toBeNull();
  });

  it("renders six 'Not recorded' em dashes when every provenance column is null", async () => {
    stubFetch();
    renderRecord(makeRun());
    const block = await screen.findByTestId("system-recorded-block");
    expect(within(block).getAllByLabelText("Not recorded")).toHaveLength(6);
  });

  it("renders '0 kW' for a zero site limit, not an em dash", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        csmsUrl: "wss://csms.example-utility.net:8092/CBID00042/ocpp16j",
        seed: 1,
        concurrency: 1,
        sampleIntervalMs: 1000,
        siteCapKw: 0,
        appVersion: "1.0.0",
      }),
    );
    const block = await screen.findByTestId("system-recorded-block");
    expect(within(block).getByText("0 kW")).toBeTruthy();
    expect(within(block).queryByLabelText("Not recorded")).toBeNull();
  });

  it("renders 47.5 kW for a non-integer site limit", async () => {
    stubFetch();
    renderRecord(makeRun({ siteCapKw: 47.5 }));
    const block = await screen.findByTestId("system-recorded-block");
    expect(within(block).getByText("47.5 kW")).toBeTruthy();
  });
});

// ── Operator-declared panel ──────────────────────────────────────────────────

describe("RunRecord — Operator-declared panel", () => {
  it("renders all nine declared labels and values when every one is set", async () => {
    stubFetch();
    renderRecord(makeRun(MOCKUP_DECLARED));
    const block = await screen.findByTestId("operator-declared-block");
    const q = within(block);

    for (const label of [
      "Label", "CSMS Product", "CSMS Version", "Environment",
      "Algorithm", "Ticket", "Operator", "Tags", "Notes",
    ]) {
      expect(q.getByText(label)).toBeTruthy();
    }
    expect(q.getByText(MOCKUP_DECLARED.label)).toBeTruthy();
    expect(q.getByText(MOCKUP_DECLARED.operatorMetadata.notes)).toBeTruthy();
    expect(q.queryByText("No metadata declared for this run.")).toBeNull();
  });

  it("renders the single empty-state line, with Edit enabled, when nothing is declared", async () => {
    stubFetch();
    renderRecord(makeRun());
    const block = await screen.findByTestId("operator-declared-block");
    const q = within(block);

    expect(q.getByText("No metadata declared for this run.")).toBeTruthy();
    const edit = q.getByRole("button", { name: "Edit run metadata" });
    expect(edit).toBeEnabled();
  });

  it("renders the footnote once, and the last-edited line only when metadataEditedAt is set", async () => {
    stubFetch();
    renderRecord(makeRun());
    let block = await screen.findByTestId("operator-declared-block");
    expect(within(block).getByText("Typed by a person. Not verified.")).toBeTruthy();
    expect(within(block).queryByText(/Last edited/)).toBeNull();
    cleanup();

    stubFetch();
    renderRecord(makeRun({
      metadataEditedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      metadataEditedByUsername: "demo_operator",
    }));
    block = await screen.findByTestId("operator-declared-block");
    const row = await within(block).findByText(/Last edited by demo_operator/);
    expect(row.textContent).toMatch(/2 hours ago/);
  });
});

// ── Edit dialog + PATCH mutation ─────────────────────────────────────────────

describe("RunRecord — the declared-metadata edit dialog", () => {
  it("opens a dialog titled 'Run details', pre-populated with the run's values", async () => {
    stubFetch();
    renderRecord(makeRun(MOCKUP_DECLARED));
    const { dialog } = await openEditDialog();
    expect(within(dialog).getByText("Run details")).toBeTruthy();
    expect(within(dialog).getByLabelText("Label")).toHaveValue(MOCKUP_DECLARED.label);
    expect(within(dialog).getByLabelText("Operator")).toHaveValue(MOCKUP_DECLARED.operatorMetadata.operator);
  });

  it("PATCHes /api/runs/run-1/metadata with all nine keys, operator keys nested", async () => {
    const calls = stubFetch();
    renderRecord(makeRun(MOCKUP_DECLARED));
    const { user, dialog } = await openEditDialog();

    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(lastPatch(calls)).not.toBeNull());
    const sent = lastPatch(calls)!;
    expect(sent.url).toBe(`/api/runs/${RUN_ID}/metadata`);
    expect(sent.body.operatorMetadata).toMatchObject(MOCKUP_DECLARED.operatorMetadata);
    expect(sent.body.label).toBe(MOCKUP_DECLARED.label);
    expect(sent.body.tags).toEqual(MOCKUP_DECLARED.tags);
  });

  it("CLEARS a field — an emptied field is sent as an empty string, not omitted", async () => {
    const calls = stubFetch();
    renderRecord(makeRun(MOCKUP_DECLARED));
    const { user, dialog } = await openEditDialog();

    await user.clear(within(dialog).getByLabelText("Ticket"));
    await user.click(within(dialog).getByRole("button", { name: "Save Run Details" }));

    await waitFor(() => expect(lastPatch(calls)).not.toBeNull());
    expect(lastPatch(calls)!.body.operatorMetadata).toHaveProperty("ticket", "");
  });

  it("keeps the dialog open and toasts the server's message on a failed save", async () => {
    stubFetch({
      ok: false,
      status: 400,
      body: { error: { code: "INVALID_INPUT", message: "Run metadata validation failed" } },
    });
    renderRecord(makeRun(MOCKUP_DECLARED));
    const { user, dialog } = await openEditDialog();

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
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

// ── EV models disclosure (task 2) ────────────────────────────────────────────

function makePool(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `Model_${i}_2024`);
}

function makeOverrides(n: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) out[String(i)] = `Tesla_Model3_2024`;
  return out;
}

function makeVcnIds(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `vcn_${String(i).padStart(4, "0")}`);
}

describe("RunRecord — EV models disclosure", () => {
  it("renders a collapsed summary with 'Show' and aria-expanded=false", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        evModelConfig: {
          default: "Chevy_Bolt_2017",
          pool: makePool(25),
          overrides: makeOverrides(20),
          vcnIds: makeVcnIds(20),
        },
      }),
    );
    const summary = await screen.findByText(
      "25 models in pool, default Chevy Bolt 2017, 20 per-VCN overrides",
    );
    const button = summary.closest("button") as HTMLElement;
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(within(button).getByText("Show")).toBeTruthy();
  });

  it("expands to show 25 pool chips and 20 override lines on click, flipping to 'Hide'", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        evModelConfig: {
          default: "Chevy_Bolt_2017",
          pool: makePool(25),
          overrides: makeOverrides(20),
          vcnIds: makeVcnIds(20),
        },
      }),
    );
    const summary = await screen.findByText(
      "25 models in pool, default Chevy Bolt 2017, 20 per-VCN overrides",
    );
    const button = summary.closest("button") as HTMLElement;
    const user = userEvent.setup();
    await user.click(button);

    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(within(button).getByText("Hide")).toBeTruthy();
    expect(screen.getByText("Model 0 2024")).toBeTruthy();
    expect(screen.getByText("Model 24 2024")).toBeTruthy();
    expect(screen.getByText("vcn_0000")).toBeTruthy();
    expect(screen.getByText("vcn_0019")).toBeTruthy();
    expect(screen.getAllByText("Tesla Model3 2024")).toHaveLength(20);
  });

  it("renders 'no per-VCN overrides' and omits the overrides grid when overrides is empty", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        evModelConfig: { default: "Chevy_Bolt_2017", pool: makePool(5), overrides: {}, vcnIds: [] },
      }),
    );
    const summary = await screen.findByText(
      "5 models in pool, default Chevy Bolt 2017, no per-VCN overrides",
    );
    const button = summary.closest("button") as HTMLElement;
    const user = userEvent.setup();
    await user.click(button);
    expect(screen.getByText("Model 0 2024")).toBeTruthy();
    expect(screen.queryByText(/uses/)).toBeNull();
  });

  it("omits the pool clause when there is no pool", async () => {
    stubFetch();
    renderRecord(
      makeRun({
        evModelConfig: { default: "Chevy_Bolt_2017", pool: null, overrides: {}, vcnIds: [] },
      }),
    );
    expect(
      await screen.findByText("default Chevy Bolt 2017, no per-VCN overrides"),
    ).toBeTruthy();
  });

  it("renders no EV models block at all when evModelConfig is absent or has no default", async () => {
    stubFetch();
    renderRecord(makeRun({ evModelConfig: null }));
    await screen.findByTestId("system-recorded-block");
    expect(screen.queryByText("EV models")).toBeNull();
    cleanup();

    stubFetch();
    renderRecord(makeRun({ evModelConfig: { overrides: {}, pool: null } }));
    await screen.findByTestId("system-recorded-block");
    expect(screen.queryByText("EV models")).toBeNull();
  });
});
