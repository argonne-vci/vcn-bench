// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 49 QA follow-up — RD (Run Detail) section of
// .planning/ui-redesign-v3/design_handoff_v3/qa/checklist-live-run-detail.md.
// Runs list page is out of scope (Phase 50 work) — these fixtures are created via the
// API and opened directly at /runs/:id, never via the list UI.

import {
  test,
  expect,
  type APIRequestContext,
  type Cookie,
  type Page,
} from "@playwright/test";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

// Reuses the throwaway user the G+N QA fork already provisioned
// (tests/uat/qa-global-nav.spec.ts) — equally throwaway/safe to share.
const TEST_USER = "uat-qa-global-nav";
const TEST_PASS = "UatTest123!";
const TEST_ORG = "UAT QA Org";

async function ensureUser(api: APIRequestContext) {
  const reg = await api.post("/api/auth/register", {
    data: { username: TEST_USER, password: TEST_PASS, orgName: TEST_ORG },
  });
  if (reg.status() !== 201 && reg.status() !== 400 && reg.status() !== 429) {
    throw new Error(`register unexpected status ${reg.status()}: ${await reg.text()}`);
  }
}

// loginRateLimiter is 10/15min/IP (server/auth.ts), shared across every suite and every
// manual run against this dev server — retry once on a transient 429.
async function login(api: APIRequestContext) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await api.post("/api/auth/login", {
      data: { username: TEST_USER, password: TEST_PASS },
    });
    if (res.status() === 200) return;
    if (res.status() === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    expect(res.status(), `login status: ${await res.text()}`).toBe(200);
  }
}

async function waitForTerminal(page: Page, runId: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await page.request.get(`/api/runs/${runId}`);
    const data = await res.json();
    if (data.status !== "pending" && data.status !== "running") return data;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`run ${runId} did not reach a terminal state within ${timeoutMs}ms`);
}

const SINGLE_VCN_YAML = (name: string, stopMs: number) => `
name: ${name}
version: "1.0.0"
description: Throwaway QA fixture for Phase 49 Run Detail checks.

vcn_cohort:
  count: 1
  config:
    load_type: "flexible"
    max_power_kw: 50

model:
  nominal_voltage_v: 240

generators:
  - type: program_enroll_all
    at_ms: 0
    target: all

  - type: staggered_control_sessions
    target: all
    start_offsets_ms: [100]
    stop_offsets_ms: [${stopMs}]
    session_id_prefix: "qa_rd_"

  - type: program_unenroll_all
    at_ms: ${stopMs + 2000}
    target: all
`;

/** A short completed run — whatever verdict the scorer naturally produces. */
async function createCompletedRun(page: Page, name: string): Promise<string> {
  const yaml = SINGLE_VCN_YAML(name, 3000);
  const scenario = await page.request.post("/api/scenarios/db", {
    data: { name: `${name}_${Date.now()}`, yamlContent: yaml },
  });
  expect(scenario.status()).toBe(201);
  const { id: scenarioId } = await scenario.json();
  const run = await page.request.post("/api/runs", { data: { scenarioId } });
  expect(run.status()).toBe(202);
  const runId = (await run.json()).runId as string;
  const data = await waitForTerminal(page, runId);
  expect(data.status).toBe("completed");
  return runId;
}

/** A run cancelled immediately — "not scored" (score stays null). */
async function createCancelledRun(page: Page, name: string): Promise<string> {
  const yaml = SINGLE_VCN_YAML(name, 60_000);
  const scenario = await page.request.post("/api/scenarios/db", {
    data: { name: `${name}_${Date.now()}`, yamlContent: yaml },
  });
  expect(scenario.status()).toBe(201);
  const { id: scenarioId } = await scenario.json();
  const run = await page.request.post("/api/runs", { data: { scenarioId } });
  expect(run.status()).toBe(202);
  const runId = (await run.json()).runId as string;
  await page.request.post(`/api/runs/${runId}/cancel`);
  const data = await waitForTerminal(page, runId);
  expect(data.status).toBe("cancelled");
  return runId;
}

/**
 * An "errored" run (RD38): execution itself failed, not just a FAIL verdict.
 * Pointing a filesystem scenario's CSMS at an unreachable port makes the
 * adapter throw before any telemetry is produced, which server/bridge.ts
 * (~line 1179) marks `status: "failed"` with `metricsJson: { error }` — the
 * literal "no scorecard" shape RD38 describes.
 */
async function createErroredRun(page: Page): Promise<string> {
  const run = await page.request.post("/api/runs", {
    data: {
      scenario: "basic_session_with_adapter_ocpp16j_online",
      csmsUrl: "ws://localhost:1",
    },
  });
  expect(run.status()).toBe(202);
  const runId = (await run.json()).runId as string;
  const data = await waitForTerminal(page, runId);
  expect(data.status).toBe("failed");
  return runId;
}

let sessionCookies: Cookie[] = [];

test.describe("QA: Run Detail (RD1-RD45)", () => {
  test.beforeAll(async ({ playwright, baseURL }) => {
    const bootstrap = await playwright.request.newContext({ baseURL });
    await ensureUser(bootstrap);
    await login(bootstrap);
    const state = await bootstrap.storageState();
    sessionCookies = state.cookies;
    await bootstrap.dispose();
  });

  test.beforeEach(async ({ context }) => {
    await context.addCookies(sessionCookies);
  });

  test("RD1 — sr-only h1 plus a visible 28px/-0.8px h2 title (PD-03 pattern)", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_title");
    await page.goto(`/runs/${runId}`);
    await expect(page.locator("h1.sr-only")).toHaveCount(1);
    const h2 = page.locator("h2").first();
    await expect(h2).toHaveCSS("font-size", "28px");
    await expect(h2).toHaveCSS("letter-spacing", "-0.8px");
  });

  test("RD2 — verdict band renders one of Passed/Failed/Warnings with matching colors", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_verdict");
    await page.goto(`/runs/${runId}`);
    const band = page.locator("span", { hasText: /^(Passed|Failed|Warnings)$/ }).first();
    await expect(band).toBeVisible();
    const word = await band.textContent();
    const color = await band.evaluate((el) => getComputedStyle(el).color);
    const bg = await band.evaluate((el) => {
      let node: HTMLElement | null = el as HTMLElement;
      for (let i = 0; i < 5 && node; i++) {
        const c = getComputedStyle(node).backgroundColor;
        if (c && c !== "rgba(0, 0, 0, 0)") return c;
        node = node.parentElement;
      }
      return null;
    });
    if (word === "Failed") {
      expect(color).toBe("rgb(16, 16, 16)");
      expect(bg).toBe("rgb(238, 96, 24)");
    } else if (word === "Passed") {
      expect(color).toBe("rgb(16, 16, 16)");
    }
    await expect(band).toHaveCSS("font-size", "48px");
  });

  test("RD3 — KPI panel is a 4-cell grid with a 1px #2a2725 border", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_kpi");
    await page.goto(`/runs/${runId}`);
    const label = page.getByText("Total energy", { exact: true });
    const grid = label.locator("xpath=../..");
    await expect(grid).toHaveCSS("display", "grid");
    await expect(grid).toHaveCSS("border-color", "rgb(42, 39, 37)");
    expect(await grid.evaluate((el) => el.children.length)).toBe(4);
  });

  test("RD11 — Download audit pack is a 40px/3px-radius chalk button, the one primary action", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_dlbtn");
    await page.goto(`/runs/${runId}`);
    const btn = page.getByRole("button", { name: "Download audit pack" });
    await expect(btn).toHaveCSS("background-color", "rgb(250, 250, 250)");
    await expect(btn).toHaveCSS("color", "rgb(16, 16, 16)");
    await expect(btn).toHaveCSS("border-radius", "3px");
    const box = await btn.boundingBox();
    expect(box?.height).toBe(40);
  });

  test("RD10 — System-recorded card has a solid border, Operator-declared a dashed one", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_cards");
    await page.goto(`/runs/${runId}`);
    const sysCard = page.getByRole("heading", { name: "System-recorded" }).locator("xpath=../..");
    const opCard = page.getByRole("heading", { name: "Operator-declared" }).locator("xpath=../..");
    await expect(sysCard).toHaveCSS("border-style", "solid");
    await expect(opCard).toHaveCSS("border-style", "dashed");
    await expect(page.getByText("Unverified, not used in scoring")).toBeVisible();
  });

  test("RD25 — Run detail / AI analysis tabs switch content both ways", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_tabs");
    await page.goto(`/runs/${runId}`);
    await expect(page.getByRole("heading", { name: "Metrics" })).toBeVisible();
    await page.getByRole("tab", { name: "AI analysis" }).click();
    await expect(page.getByPlaceholder(/Ask a follow-up question/)).toBeVisible();
    await page.getByRole("tab", { name: "Run detail" }).click();
    await expect(page.getByRole("heading", { name: "Metrics" })).toBeVisible();
  });

  test("RD-bugfix — AI analysis prompt numbers its list items consecutively (no (3)→(5) gap)", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_ainum");
    await page.goto(`/runs/${runId}`);
    await page.getByRole("tab", { name: "AI analysis" }).click();
    const prompt = page.getByText("Please provide a concise analysis", { exact: false });
    await expect(prompt).toBeVisible();
    const text = await prompt.textContent();
    expect(text).not.toMatch(/\(3\).*\(5\)/s);
  });

  test("RD33 — Edit opens a dialog with Save/Discard; a saved label persists", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_edit");
    await page.goto(`/runs/${runId}`);
    await page.getByRole("button", { name: "Edit run metadata" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox", { name: "Label" }).fill("qa-rd-spec-label");
    await dialog.getByRole("button", { name: "Save Run Details" }).click();
    await expect(page.getByTestId("operator-declared-block").getByText("qa-rd-spec-label")).toBeVisible();
  });

  test("RD38 — a not-scored (cancelled) run renders a neutral band with no console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    const runId = await createCancelledRun(page, "qa_rd_notscored");
    await page.goto(`/runs/${runId}`);
    await expect(page.getByText("Not scored")).toBeVisible();
    await expect(page.getByText("This run has no scorecard.")).toBeVisible();
    await page.waitForTimeout(500);
    expect(errors, `console errors: ${errors.join(" | ")}`).toEqual([]);
  });

  test("RD38 — an errored (execution-failed) run renders without crashing", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    const runId = await createErroredRun(page);
    await page.goto(`/runs/${runId}`);
    await expect(page.getByText("Not scored")).toBeVisible();
    await expect(page.getByText("Runs / Failed")).toBeVisible();
    await page.waitForTimeout(500);
    expect(errors, `console errors: ${errors.join(" | ")}`).toEqual([]);
  });

  test("RD40/RD41 — KPI panel and metric tiles go to 2 columns at 390px", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_layout");
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/runs/${runId}`);
    const kpiGrid = page.getByText("Total energy", { exact: true }).locator("xpath=../..");
    expect(await kpiGrid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(2);
    const tileGroup = page.locator('[role="group"]').first();
    expect(await tileGroup.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(2);
  });

  test("RD43/RD44 — power tabs stack at 390px and go 3-wide at 1280px; record cards stack at 390px and go 2-up at 1280px", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_responsive");

    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/runs/${runId}`);
    const powerTabs = page.locator("#power").locator('[role="group"]');
    expect(await powerTabs.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(1);
    const recordGrid = page.getByRole("heading", { name: "System-recorded" }).locator("xpath=../../..");
    expect(await recordGrid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(1);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    expect(await powerTabs.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(3);
    expect(await recordGrid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(2);
  });

  test("RD-bugfix — a cancelled run never requests /chart-data (server 409s it; client must not ask)", async ({ page }) => {
    const runId = await createCancelledRun(page, "qa_rd_nochartreq");
    const requested: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/chart-data")) requested.push(req.url());
    });
    await page.goto(`/runs/${runId}`);
    await page.waitForTimeout(500);
    expect(requested).toEqual([]);
    await expect(page.getByText("Available after the run completes.")).toBeVisible();
  });

  test("RD-regression — a completed run still loads /chart-data successfully", async ({ page }) => {
    const runId = await createCompletedRun(page, "qa_rd_chartregression");
    const responses: number[] = [];
    page.on("response", (res) => {
      if (res.url().includes("/chart-data") && !res.url().includes("per-vcn")) {
        responses.push(res.status());
      }
    });
    await page.goto(`/runs/${runId}`);
    await page.waitForTimeout(1000);
    expect(responses).toContain(200);
  });

  test("RESP-01 — Run Detail: no sideways scroll at 390/768/1280 (document + #main-content)", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const runId = await createCompletedRun(page, "qa_resp01");
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto(`/runs/${runId}`);
      await expect(page.locator("h1.sr-only")).toHaveCount(1);
    });
  });
});
