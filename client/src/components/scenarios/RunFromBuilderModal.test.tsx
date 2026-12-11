// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * RunFromBuilderModal — slim run-launch dialog tests.
 *
 * CSMS URL, meter interval, seed, and VCN count are authored in the Properties
 * panel and shown read-only in this modal. The only editable fields here are
 * Handshake Concurrency and Site Cap (kW).
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunFromBuilderModal } from "./RunFromBuilderModal.js";
import { apiRequest } from "@/lib/queryClient";

void React;

vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: vi.fn(async () => new Response(JSON.stringify({ id: "stub-run-id" }), { status: 200 })),
    // TagInput self-fetches the org's tags when no `suggestions` prop is given,
    // which is exactly how this modal renders it. Stub it so the suggestion
    // request is not a live call in these tests.
    apiJson: vi.fn(async () => ({ tags: [] })),
  };
});

vi.mock("wouter", async () => {
  const actual = await vi.importActual<typeof import("wouter")>("wouter");
  return {
    ...actual,
    useLocation: () => ["/", vi.fn()] as const,
  };
});

afterEach(cleanup);

/**
 * Phase 42: the modal fetches `GET /api/runs/last-declared` on open, with raw
 * `fetch`. Stub it per-test — `null` means "no prior run" (the endpoint's
 * `200 {}`), an object means the operator has one.
 */
function stubLastDeclared(body: unknown | null) {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify(body ?? {}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The body of the `POST /api/runs` call the mocked `apiRequest` received. */
function lastRunPostBody(): Record<string, unknown> {
  const calls = vi.mocked(apiRequest).mock.calls;
  const post = [...calls].reverse().find((c) => c[0] === "POST" && c[1] === "/api/runs");
  if (!post) throw new Error("no POST /api/runs call was made");
  return post[2] as Record<string, unknown>;
}

/** Open the collapsed Run details (optional) section. */
async function expandRunDetails(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /run details \(optional\)/i }));
  await screen.findByLabelText("Label");
}

function renderModal(overrides: Partial<React.ComponentProps<typeof RunFromBuilderModal>> = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const props: React.ComponentProps<typeof RunFromBuilderModal> = {
    open: true,
    onClose: vi.fn(),
    scenarioId: "scn-1",
    scenarioName: "Test Scenario",
    vcnCount: 4,
    csmsUrl: "ws://localhost:9000",
    seed: null,
    sampleIntervalMs: 1000,
    siteCapKw: null,
    onSaveFirst: vi.fn(async () => "scn-1"),
    initialRunDefaults: null,
    ...overrides,
  };
  const utils = render(
    <QueryClientProvider client={qc}>
      <RunFromBuilderModal {...props} />
    </QueryClientProvider>,
  );
  return { ...utils, props };
}

describe("RunFromBuilderModal (slim run-launch dialog)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows read-only summary of properties-panel values", () => {
    renderModal({ vcnCount: 7, csmsUrl: "ws://my-csms:9000", seed: 42, sampleIntervalMs: 5000 });
    expect(screen.getByText("ws://my-csms:9000")).toBeTruthy();
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("5 s")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
  });

  it("shows 'random' for seed when null", () => {
    renderModal({ seed: null });
    expect(screen.getByText("random")).toBeTruthy();
  });

  // ─── COPY-01: Site Limit (Plan 47-07) ───────────────────────────────────

  it("Site Limit: shows 'Site Limit' with the kW value when set", () => {
    renderModal({ siteCapKw: 75 });
    expect(screen.getByText("Site Limit")).toBeTruthy();
    expect(screen.getByText("75 kW")).toBeTruthy();
  });

  it("Site Limit: shows the MissingValue sr-only text when not set", () => {
    renderModal({ siteCapKw: null });
    expect(screen.getByText("Site Limit")).toBeTruthy();
    expect(screen.getByText("Not available")).toBeTruthy();
  });

  it("Site Limit: subline describes rather than instructs", () => {
    renderModal();
    expect(screen.getByText("Set in the Properties panel.")).toBeTruthy();
    expect(screen.queryByText(/edit these in the properties panel/i)).toBeNull();
  });

  it("renders Handshake Concurrency as the only editable input", () => {
    renderModal();
    expect(screen.getByLabelText(/handshake concurrency/i)).toBeTruthy();
  });

  it("does NOT render editable CSMS URL, seed, or meter interval inputs", () => {
    renderModal();
    expect(screen.queryByLabelText(/csms.*url/i)).toBeNull();
    expect(screen.queryByLabelText(/seed/i)).toBeNull();
    expect(screen.queryByLabelText(/meter.*interval|sample.*interval/i)).toBeNull();
  });

  it("does NOT render EV model picker section", () => {
    renderModal();
    expect(screen.queryByText(/cohort default/i)).toBeNull();
    expect(screen.queryByText(/model browser/i)).toBeNull();
    expect(screen.queryByText(/bulk randomize/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /^EV Model$/i })).toBeNull();
  });
});

/**
 * Phase 42 RDECL-03 / RDECL-04 — the operator-declared `Run details (optional)`
 * section and its prefill chip.
 *
 * The point of these is the launch flow's invariants, not the field widgets:
 * `RunMetadataForm` and `TagInput` own their own tests (plan 42-05). What is
 * guarded here is what only this modal can get wrong — the collapsed default,
 * the fact that nothing in the section can block a launch, the flat→nested
 * mapping at the save site, and the prefill's never-touch-the-label rule.
 */
describe("RunFromBuilderModal — Run details (optional)", () => {
  const LAST_DECLARED = {
    csmsProduct: "CitrineOS",
    csmsVersion: "v1.8.3",
    environment: "EC2 m6i.2xlarge us-east-1",
    tags: ["scale", "regression"],
    operatorMetadata: {
      algorithm: "Opti-VGI, SCM cycle 15s",
      ticket: "VCN-BENCH-142",
      operator: "demo_operator",
      notes: "Zombie transactions cleared first.",
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the section collapsed on open, with no declared field visible", () => {
    stubLastDeclared(null);
    renderModal();

    const trigger = screen.getByRole("button", { name: /run details \(optional\)/i });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    // None of the nine fields is mounted while the section is closed.
    expect(screen.queryByLabelText("Label")).toBeNull();
    expect(screen.queryByLabelText("CSMS Product")).toBeNull();
    expect(screen.queryByLabelText("Notes")).toBeNull();
  });

  it("re-collapses on every open — expanding, closing and reopening starts closed", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const props = {
      onClose: vi.fn(),
      scenarioId: "scn-1",
      scenarioName: "Test Scenario",
      vcnCount: 4,
      csmsUrl: "ws://localhost:9000",
      seed: null,
      sampleIntervalMs: 1000,
      siteCapKw: null,
      onSaveFirst: vi.fn(async () => "scn-1"),
      initialRunDefaults: null,
    };
    const tree = (open: boolean) => (
      <QueryClientProvider client={qc}>
        <RunFromBuilderModal open={open} {...props} />
      </QueryClientProvider>
    );

    const { rerender } = render(tree(true));
    await expandRunDetails(user);
    expect(screen.getByLabelText("Label")).toBeTruthy();

    rerender(tree(false));
    rerender(tree(true));

    expect(
      screen
        .getByRole("button", { name: /run details \(optional\)/i })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByLabelText("Label")).toBeNull();
  });

  it("renders the unverified footnote verbatim when expanded", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    expect(screen.getByText("Typed by a person. Not verified.")).toBeTruthy();
  });

  it("marks no declared field as required", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    for (const name of ["Label", "CSMS Product", "Environment", "Notes"]) {
      const field = screen.getByLabelText(name) as HTMLInputElement;
      expect(field.required).toBe(false);
    }
  });

  it("launches a run with no declared keys when the section is never opened", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();

    const runButton = screen.getByRole("button", { name: /^run$/i });
    expect(runButton.hasAttribute("disabled")).toBe(false);
    await user.click(runButton);

    await waitFor(() => expect(lastRunPostBody()).toBeTruthy());
    const body = lastRunPostBody();
    for (const key of [
      "label",
      "csmsProduct",
      "csmsVersion",
      "environment",
      "tags",
      "operatorMetadata",
    ]) {
      expect(body).not.toHaveProperty(key);
    }
    // The pre-Phase-42 keys are untouched.
    expect(body.scenarioId).toBe("scn-1");
    expect(body.vcnCount).toBe(4);
  });

  it("nests algorithm/ticket/operator/notes under operatorMetadata and leaves the rest top-level", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    await user.type(screen.getByLabelText("Label"), "500 VCN after B1 patch");
    await user.type(screen.getByLabelText("CSMS Product"), "CitrineOS");
    await user.type(screen.getByLabelText("Ticket"), "VCN-BENCH-142");
    await user.type(screen.getByLabelText("Operator"), "demo_operator");

    await user.click(screen.getByRole("button", { name: /^run$/i }));
    await waitFor(() => expect(lastRunPostBody()).toBeTruthy());
    const body = lastRunPostBody();

    expect(body.label).toBe("500 VCN after B1 patch");
    expect(body.csmsProduct).toBe("CitrineOS");
    expect(body.operatorMetadata).toEqual({
      ticket: "VCN-BENCH-142",
      operator: "demo_operator",
    });
    // Empty operator-metadata keys are omitted, not sent as "".
    expect(body.operatorMetadata).not.toHaveProperty("algorithm");
    expect(body.operatorMetadata).not.toHaveProperty("notes");
  });

  it("omits operatorMetadata entirely when all four of its fields are empty", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    await user.type(screen.getByLabelText("Label"), "just a label");
    await user.click(screen.getByRole("button", { name: /^run$/i }));

    await waitFor(() => expect(lastRunPostBody()).toBeTruthy());
    expect(lastRunPostBody()).not.toHaveProperty("operatorMetadata");
  });

  it("shows the prefill chip disabled with a reason when there is no prior run", async () => {
    stubLastDeclared(null);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    const chip = await screen.findByRole("button", { name: /same as last run/i });
    // Visible, not hidden — a hidden control teaches nobody that prefill exists.
    expect(chip).toBeTruthy();
    expect((chip as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("No previous run to copy from yet")).toBeTruthy();
  });

  it("leaves the chip disabled and the run launchable when the prefill fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    const chip = await screen.findByRole("button", { name: /same as last run/i });
    await waitFor(() => expect((chip as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByText("No previous run to copy from yet")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^run$/i }));
    await waitFor(() => expect(lastRunPostBody()).toBeTruthy());
  });

  it("fills the eight fields from the last run and never touches Label", async () => {
    stubLastDeclared(LAST_DECLARED);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    // Type a run-specific label first — the chip must not overwrite it.
    await user.type(screen.getByLabelText("Label"), "tier-500 rerun");
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("tier-500 rerun");

    const chip = await screen.findByRole("button", { name: /same as last run/i });
    await waitFor(() => expect((chip as HTMLButtonElement).disabled).toBe(false));
    await user.click(chip);

    await waitFor(() =>
      expect((screen.getByLabelText("CSMS Product") as HTMLInputElement).value).toBe("CitrineOS"),
    );
    expect((screen.getByLabelText("CSMS Version") as HTMLInputElement).value).toBe("v1.8.3");
    expect((screen.getByLabelText("Environment") as HTMLInputElement).value).toBe(
      "EC2 m6i.2xlarge us-east-1",
    );
    expect((screen.getByLabelText("Algorithm") as HTMLInputElement).value).toBe(
      "Opti-VGI, SCM cycle 15s",
    );
    expect((screen.getByLabelText("Ticket") as HTMLInputElement).value).toBe("VCN-BENCH-142");
    expect((screen.getByLabelText("Operator") as HTMLInputElement).value).toBe("demo_operator");
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe(
      "Zombie transactions cleared first.",
    );
    // Tags came across as chips, each with its own remove control.
    expect(screen.getByRole("button", { name: "Remove tag scale" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove tag regression" })).toBeTruthy();

    // The label is exactly what the operator typed — the whole point of D-07.
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("tier-500 rerun");
  });

  it("overwrites an already-typed field rather than merging", async () => {
    stubLastDeclared(LAST_DECLARED);
    const user = userEvent.setup();
    renderModal();
    await expandRunDetails(user);

    await user.type(screen.getByLabelText("CSMS Product"), "SteVe");
    const chip = await screen.findByRole("button", { name: /same as last run/i });
    await waitFor(() => expect((chip as HTMLButtonElement).disabled).toBe(false));
    await user.click(chip);

    await waitFor(() =>
      expect((screen.getByLabelText("CSMS Product") as HTMLInputElement).value).toBe("CitrineOS"),
    );
  });
});
