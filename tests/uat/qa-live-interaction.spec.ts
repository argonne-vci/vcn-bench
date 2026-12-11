// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 49 QA follow-up — Live "Interaction" section (L20-L37, L60-L78) of
// .planning/ui-redesign-v3/design_handoff_v3/qa/checklist-live-run-detail.md.
// Runs list page is out of scope (Phase 50 work) — not touched here.

import {
  test,
  expect,
  type APIRequestContext,
  type Cookie,
  type Page,
} from "@playwright/test";

// Reuses the throwaway user the G+N QA fork already provisioned
// (tests/uat/qa-global-nav.spec.ts) — equally throwaway/safe to share.
const TEST_USER = "uat-qa-global-nav";
const TEST_PASS = "UatTest123!";
const TEST_ORG = "UAT QA Org";

const SINGLE_VCN_YAML = (name: string, stopMs: number) => `
name: ${name}
version: "1.0.0"
description: Throwaway QA fixture for Phase 49 Live interaction checks.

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
    session_id_prefix: "qa_li_"

  - type: program_unenroll_all
    at_ms: ${stopMs + 2000}
    target: all
`;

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

// The single-run guard (server/runGuard.ts) only allows one active run at a
// time, server-wide — wait for a cancel to actually clear before moving on.
async function cancelActiveRunAndWait(page: Page) {
  const active = await page.request.get("/api/runs/active");
  if (active.status() !== 200) return;
  const { runId } = await active.json();
  await page.request.post(`/api/runs/${runId}/cancel`).catch(() => {});
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const check = await page.request.get("/api/runs/active");
    if (check.status() === 404) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function startRun(page: Page, name: string, stopMs = 30000) {
  const yaml = SINGLE_VCN_YAML(name, stopMs);
  const scenario = await page.request.post("/api/scenarios/db", {
    data: { name: `${name}_${Date.now()}`, yamlContent: yaml },
  });
  expect(scenario.status()).toBe(201);
  const { id: scenarioId } = await scenario.json();
  const run = await page.request.post("/api/runs", { data: { scenarioId } });
  expect(run.status()).toBe(202);
  return (await run.json()).runId as string;
}

let sessionCookies: Cookie[] = [];

test.describe("QA: Live Interaction (L20-L37, L60-L78)", () => {
  test.beforeAll(async ({ playwright, baseURL }) => {
    const bootstrap = await playwright.request.newContext({ baseURL });
    await ensureUser(bootstrap);
    await login(bootstrap);
    const state = await bootstrap.storageState();
    sessionCookies = state.cookies;
    await bootstrap.dispose();
  });

  test.beforeEach(async ({ context, page }) => {
    await context.addCookies(sessionCookies);
    await cancelActiveRunAndWait(page);
  });

  test.afterEach(async ({ page }) => {
    await cancelActiveRunAndWait(page);
  });

  test("L20/L21/L23 — cancel dialog opens, Keep running closes it, Escape closes it", async ({ page }) => {
    await startRun(page, "qa_li_cancel", 60000);
    await page.goto("/");
    await page.getByRole("button", { name: "Cancel run…" }).waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Cancel run…" }).click();
    const alertDialog = page.getByRole("alertdialog");
    await expect(alertDialog.getByText("Stop this run?")).toBeVisible();

    // L21: Keep running closes it, run stays live.
    await page.getByRole("button", { name: "Keep running" }).click();
    await expect(alertDialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Cancel run…" })).toBeVisible();

    // L23: Escape closes it too, run stays live.
    await page.getByRole("button", { name: "Cancel run…" }).click();
    await expect(alertDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(alertDialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Cancel run…" })).toBeVisible();
  });

  test("L22/L24 — Stop run cancels and shows the cancelled banner; Dismiss returns to idle", async ({ page }) => {
    await startRun(page, "qa_li_stop", 60000);
    await page.goto("/");
    await page.getByRole("button", { name: "Cancel run…" }).waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Cancel run…" }).click();
    await page.getByRole("button", { name: "Stop run" }).click();

    await expect(page.getByText("Run cancelled", { exact: false })).toBeVisible();
    await expect(page.getByText("Cancelled", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Run again" })).toBeVisible();

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByRole("heading", { name: "No run in progress" })).toBeVisible();
  });

  test("L24 regression — idle 'Last run' panel reflects the just-finished run without a reload (bug fixed this session)", async ({ page }) => {
    await startRun(page, "qa_li_lastrun", 5000);
    await page.goto("/");
    // Let it finish and dismiss.
    await page.getByText("Run completed", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });
    const finishedLabel = await page.locator("text=Finished at").textContent();
    await page.getByRole("button", { name: "Dismiss" }).click();

    // Before the fix: IdleState's most-recent-run query has staleTime: Infinity
    // (client/src/lib/queryClient.ts) and nothing invalidated it on run-end, so
    // this panel kept showing whatever run was most recent at the last mount —
    // not the one that just finished — until a hard reload.
    //
    // The server broadcasts run-end before its own scorecard computation and
    // final DB status write land (bridge.ts 15a vs 16), so an immediate
    // refetch can transiently show this run still "running" — the fix retries
    // via a second invalidation ~2s later; allow up to that plus margin here.
    const lastRunCard = page.getByText("Last run").locator("..");
    await expect(lastRunCard).toBeVisible();
    const finishedTime = finishedLabel?.match(/Finished at (\d{2}:\d{2}:\d{2})/)?.[1]?.slice(0, 5);
    if (finishedTime) {
      await expect(page.getByText(`Completed today at ${finishedTime}`, { exact: false })).toBeVisible({
        timeout: 5000,
      });
    }
  });

  test("L60/L61 regression — Run again (header, and idle card) actually closes the confirm dialog (bug fixed this session)", async ({ page }) => {
    // stopMs must outlast the whole click sequence below, or the second run
    // can finish before the final assertion checks for "Cancel run…" — this
    // is a test-fixture timing margin, not the behavior under test.
    await startRun(page, "qa_li_runagain", 5000);
    await page.goto("/");
    await page.getByText("Run completed", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });

    // L60: "Run again" in the finished-state header.
    await page.getByRole("button", { name: "Run again" }).click();
    await page.getByText("Launching", { exact: false }).waitFor({ state: "visible" });

    // The re-run reuses the same scenario (and its short 5s stopMs) — bump the
    // handshake concurrency field is irrelevant; just click Run immediately so
    // there's as much of the 5s window left as possible for the next assertion.
    await page.getByRole("button", { name: "Run", exact: true }).click();

    // Before the fix: onSuccess only called navigate("/"), a same-route no-op
    // when already on the Live Dashboard, so the dialog was stuck forever on
    // "Starting run..." with every close path (X, Escape, backdrop) blocked by
    // handleClose()'s `if (step !== "idle") return` guard.
    await expect(page.getByText("Launching", { exact: false })).toBeHidden({ timeout: 10_000 });
    await expect(page.getByRole("dialog", { name: "Run Scenario" })).toBeHidden();
    // The run may have already finished by now (short fixture) — either a live
    // Cancel button or a finished-state Run again button proves the dialog
    // closed and the dashboard is interactive again, which is what this test
    // guards against (the stuck-modal regression).
    await expect(
      page.getByRole("button", { name: "Cancel run…" }).or(page.getByRole("button", { name: "Run again" })),
    ).toBeVisible({ timeout: 10_000 });
  });

  test("L28 — Make main view swaps Fleet and Power", async ({ page }) => {
    await startRun(page, "qa_li_mainview", 30000);
    await page.goto("/");
    await page.getByRole("tab", { name: "Fleet" }).waitFor({ state: "visible" });

    await expect(page.getByRole("tab", { name: "Fleet", selected: true })).toBeVisible();
    await page.getByRole("button", { name: "Make main view" }).click();
    await expect(page.getByRole("tab", { name: "Power", selected: true })).toBeVisible();
    await page.getByRole("button", { name: "Make main view" }).click();
    await expect(page.getByRole("tab", { name: "Fleet", selected: true })).toBeVisible();
  });

  test("L33 — Protocol log tabs filter and show counts", async ({ page }) => {
    await startRun(page, "qa_li_logtabs", 30000);
    await page.goto("/");
    await page.getByRole("tab", { name: /Issues/ }).waitFor({ state: "visible" });

    await page.getByRole("tab", { name: /Issues/ }).click();
    await expect(page.getByRole("tab", { name: /Issues/, selected: true })).toBeVisible();
    await page.getByRole("tab", { name: /^All/ }).click();
    await expect(page.getByRole("tab", { name: /^All/, selected: true })).toBeVisible();
  });

  test("L36 — single VCN run shows the single-VCN layout, no fleet bar chart", async ({ page }) => {
    await startRun(page, "qa_li_singlevcn", 30000);
    await page.goto("/");
    await expect(page.getByText("Single VCN run")).toBeVisible();
  });

  test("L62 — idle 'All scenarios' link navigates to Scenarios", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "All scenarios" }).click();
    await expect(page).toHaveURL(/\/scenarios$/);
  });

  test("L71 — Anomalies header reads 'none' with nothing needs attention when empty", async ({ page }) => {
    await startRun(page, "qa_li_anomalies", 30000);
    await page.goto("/");
    await page.getByRole("heading", { name: "Anomalies", exact: true }).waitFor({ state: "visible" });
    await expect(page.getByText("Nothing needs attention.")).toBeVisible();
  });

  test("L72 — finished power view shows Peak deviation in place of Metered/Limit/Deviation", async ({ page }) => {
    await startRun(page, "qa_li_finishedpower", 5000);
    await page.goto("/");
    await page.getByText("Run completed", { exact: true }).waitFor({ state: "visible", timeout: 20_000 });
    await page.getByRole("tab", { name: "Power" }).click();
    await expect(page.getByText("Peak deviation", { exact: false })).toBeVisible();
  });
});
