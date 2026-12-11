// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * audit-packs.test.tsx — v3 reskin, Phase 50 Plan 08 (AUDIT-01, RESP-02).
 *
 * RTL coverage for the reskinned AuditPacksPage, covering every state named
 * in the plan: empty/error/checking, intact/modified, "This pack"/Scenario
 * panels, and the pre-request client-side upload checks.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

void React;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeZipFile(name = "pack.zip", size = 1024): File {
  const file = new File(["PK\x03\x04"], name, { type: "application/zip" });
  Object.defineProperty(file, "size", { value: size, configurable: true });
  return file;
}

/** Render AuditPacksPage in a memory router so wouter useLocation works. */
async function renderPage(initialPath = "/audit-packs") {
  const { hook } = memoryLocation({ path: initialPath, record: true });
  const navigateMock = vi.fn();

  // Wrap hook to intercept navigate calls
  const hookedLocation = function (...args: Parameters<typeof hook>) {
    const [loc, nav] = hook(...args);
    // Patch the navigate function so tests can inspect calls
    const patchedNav = (to: string) => {
      navigateMock(to);
      nav(to);
    };
    return [loc, patchedNav] as ReturnType<typeof hook>;
  };

  const { default: AuditPacksPage } = await import("./audit-packs.js");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={qc}>
      <Router hook={hookedLocation}>
        <AuditPacksPage />
      </Router>
    </QueryClientProvider>,
  );
  return { ...rendered, navigateMock };
}

/** Fire a file change event on the hidden file input inside the drop zone. */
function dropFile(file: File) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement | null;
  if (!input) throw new Error("No file input found");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
}

/** Build a mock Response with a given status and JSON body. */
function mockResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * URL-routed fetch stub — robust against the extra `GET /api/runs/:id`
 * "does this run exist" check the page fires whenever a `pack.runId` is
 * present (queryKey-driven, not sequence-driven, so a plain
 * `mockResolvedValueOnce` chain desyncs the moment that query fires).
 */
function stubFetch(routes: {
  verify?: Response;
  runExists?: Response;
  findByHash?: Response;
  createScenario?: Response;
}) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (typeof url === "string" && url.includes("/api/audit-packs/verify")) {
        return Promise.resolve(routes.verify ?? mockResponse(500, {}));
      }
      if (typeof url === "string" && url.includes("find-by-hash")) {
        return Promise.resolve(routes.findByHash ?? mockResponse(404, { error: { code: "NOT_FOUND" } }));
      }
      if (typeof url === "string" && url === "/api/scenarios/db") {
        return Promise.resolve(routes.createScenario ?? mockResponse(500, {}));
      }
      if (typeof url === "string" && url.startsWith("/api/runs/")) {
        return Promise.resolve(routes.runExists ?? mockResponse(404, { error: { code: "NOT_FOUND" } }));
      }
      return Promise.resolve(mockResponse(500, {}));
    }),
  );
}

// ─── Verify response fixtures ─────────────────────────────────────────────────

const MATCH_VERIFY_RESPONSE = {
  files: [{ path: "scenario.yaml", expected: "abcdef123456", actual: "abcdef123456", match: true, size: 1024 }],
  yamlContent: "name: test\n",
  yamlHash: "a".repeat(64),
  pack: {
    runId: "00d3c47b-8cbd-4455-8880-2fbeebb68102",
    runLabel: "phase44-plan01-dress-rehearsal",
    scenarioName: "partner_csms_fleet_20vcn_rehearsal",
    runStatus: "completed",
    endedAt: "2026-09-28T20:09:02.000Z",
    appVersion: "1.0.0+cb98d2d",
    manifestMatch: true,
  },
  uncovered: [],
};

const NULL_YAML_VERIFY_RESPONSE = {
  files: [{ path: "run_manifest.json", expected: "abcdef123456", actual: "abcdef123456", match: true, size: 512 }],
  yamlContent: null,
  yamlHash: null,
  pack: null,
  uncovered: [],
};

const MISMATCH_VERIFY_RESPONSE = {
  files: [{ path: "scenario.yaml", expected: "aaabbbccc111", actual: "zzz999qqq888", match: false, size: 1024 }],
  yamlContent: null,
  yamlHash: null,
  pack: {
    runId: "00d3c47b-8cbd-4455-8880-2fbeebb68102",
    runLabel: "phase44-plan01-dress-rehearsal",
    scenarioName: "partner_csms_fleet_20vcn_rehearsal",
    runStatus: "failed",
    endedAt: "2026-09-28T20:09:02.000Z",
    appVersion: "1.0.0+cb98d2d",
    manifestMatch: false,
  },
  uncovered: [],
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("AuditPacksPage", () => {
  beforeEach(() => {
    stubFetch({});
  });

  it("initial render shows the empty drop zone, subline, Choose file, and the three-part explainer; no table", async () => {
    await renderPage();

    expect(screen.getByText("Drop an audit pack here")).toBeTruthy();
    expect(
      screen.getByText('.zip from Run detail, "Download audit pack," up to 200 MB'),
    ).toBeTruthy();
    expect(screen.getByText("Choose file")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Checksums" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Scenario" })).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a non-.zip file shows the wrong-type error and sends no request", async () => {
    await renderPage();

    dropFile(new File(["hi"], "notes.txt", { type: "text/plain" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });

    expect(screen.getByText("That file isn't a .zip")).toBeTruthy();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    // Drop zone is still present and usable
    expect(screen.getByTestId("upload-dropzone")).toBeTruthy();
  });

  it("an oversize zip shows the too-large error with the formatted size and sends no request", async () => {
    await renderPage();

    dropFile(makeZipFile("huge.zip", 246 * 1024 * 1024));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });

    expect(screen.getByText("File is too large (246 MB)")).toBeTruthy();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("a server NOT_AUDIT_PACK response shows the not-an-audit-pack error", async () => {
    stubFetch({ verify: mockResponse(400, { error: { code: "NOT_AUDIT_PACK", message: "This zip has no checksums.txt" } }) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.getByText("This zip isn't an audit pack")).toBeTruthy();
    });
  });

  it("an intact pack shows the Intact verdict band, Files table, and This pack panel", async () => {
    stubFetch({ verify: mockResponse(200, MATCH_VERIFY_RESPONSE) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.getByText("Intact")).toBeTruthy();
    });

    expect(screen.queryByRole("table")).toBeTruthy();
    expect(screen.getByText("scenario.yaml")).toBeTruthy();
    expect(screen.getByTestId("row-status-scenario.yaml").textContent).toBe("Match");
    expect(screen.getByText("partner_csms_fleet_20vcn_rehearsal")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    // Scenario panel's button is present and renamed from the old "Recover Scenario"
    expect(screen.getByTestId("recover-scenario")).toHaveTextContent("Open scenario in builder");
  });

  it("a modified pack shows the Modified verdict band, the What changed callout, and the untrusted-manifest warning", async () => {
    stubFetch({ verify: mockResponse(200, MISMATCH_VERIFY_RESPONSE) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.getByText("Modified")).toBeTruthy();
    });

    expect(screen.getByText("What changed")).toBeTruthy();
    expect(screen.getByText("scenario.yaml is not the file VCN Bench wrote.")).toBeTruthy();
    expect(
      screen.getByText(/From run_manifest\.json, which failed its check\. Don't rely on these/),
    ).toBeTruthy();
    const changedBadge = screen.getByTestId("row-status-scenario.yaml");
    expect(changedBadge.textContent).toBe("Changed");
  });

  it("a pack with no scenario.yaml shows the legacy explanation and no Open-scenario button", async () => {
    stubFetch({ verify: mockResponse(200, NULL_YAML_VERIFY_RESPONSE) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.queryByRole("table")).toBeTruthy();
    });

    expect(screen.queryByTestId("recover-scenario")).toBeNull();
    expect(
      screen.getByText(/This pack has no scenario\.yaml\. It was made before VCN Bench/),
    ).toBeTruthy();
    expect(screen.getByText(/resolved_scenario\.json is in the pack/)).toBeTruthy();
  });

  it("'Open run in VCN Bench' appears only when GET /api/runs/:id answers 200", async () => {
    stubFetch({ verify: mockResponse(200, MATCH_VERIFY_RESPONSE), runExists: mockResponse(200, { id: "x" }) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.getByText(/Open run in VCN Bench/)).toBeTruthy();
    });
  });

  it("'Open run in VCN Bench' is absent when GET /api/runs/:id answers 404", async () => {
    stubFetch({ verify: mockResponse(200, MATCH_VERIFY_RESPONSE), runExists: mockResponse(404, { error: { code: "NOT_FOUND" } }) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.getByText("Intact")).toBeTruthy();
    });

    await waitFor(() => {
      expect(screen.queryByText(/Open run in VCN Bench/)).toBeNull();
    });
  });

  it("Open scenario in builder: dedup hit → navigate to /scenarios/:id/edit", async () => {
    stubFetch({
      verify: mockResponse(200, MATCH_VERIFY_RESPONSE),
      findByHash: mockResponse(200, { scenarioId: "abc", name: "Existing Scenario" }),
    });

    const { navigateMock } = await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.queryByTestId("recover-scenario")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("recover-scenario"));

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith("/scenarios/abc/edit");
    });
  });

  it("Open scenario in builder: dedup miss → create → navigate to /scenarios/:newId/edit", async () => {
    stubFetch({
      verify: mockResponse(200, MATCH_VERIFY_RESPONSE),
      findByHash: mockResponse(404, { error: { code: "NOT_FOUND", message: "No matching scenario" } }),
      createScenario: mockResponse(201, { id: "new-id" }),
    });

    const { navigateMock } = await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.queryByTestId("recover-scenario")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("recover-scenario"));

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith("/scenarios/new-id/edit");
    });
  });

  it("'Check another pack' clears the result and re-shows the empty drop zone", async () => {
    stubFetch({ verify: mockResponse(200, MATCH_VERIFY_RESPONSE) });
    await renderPage();

    dropFile(makeZipFile());

    await waitFor(() => {
      expect(screen.queryByRole("table")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("check-another-pack"));

    await waitFor(() => {
      expect(screen.queryByRole("table")).toBeNull();
      expect(screen.getByTestId("upload-dropzone")).toBeTruthy();
    });

    expect(screen.getByText("Drop an audit pack here")).toBeTruthy();
  });

  it("renders exactly one h1 named 'Audit packs' and a real button drop zone", async () => {
    await renderPage();

    const heading = screen.getByRole("heading", { level: 1, name: "Audit packs" });
    expect(heading).toHaveTextContent("Audit packs");

    const dropZone = screen.getByRole("button", { name: "Upload audit pack ZIP file" });
    expect(dropZone).toBeInstanceOf(HTMLButtonElement);
    // No nested interactive element inside the drop-zone button (A11Y-01)
    expect(dropZone.querySelector("button")).toBeNull();
  });
});
