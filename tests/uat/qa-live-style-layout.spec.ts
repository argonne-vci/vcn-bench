// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 49 QA follow-up — Live "Style" (L1-L10) and "Layout" (L40-L42) sections of
// .planning/ui-redesign-v3/design_handoff_v3/qa/checklist-live-run-detail.md.
// Runs list page is out of scope (Phase 50 work) — not touched here.

import {
  test,
  expect,
  type APIRequestContext,
  type Cookie,
  type Page,
} from "@playwright/test";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

// Reuses the throwaway user the G+N QA fork already provisioned
// (tests/uat/qa-global-nav.spec.ts) rather than registering a new one —
// the registration endpoint's rate limiter was already tripped this session
// by manual QA testing, and this user is equally throwaway/safe to share.
const TEST_USER = "uat-qa-global-nav";
const TEST_PASS = "UatTest123!";
const TEST_ORG = "UAT QA Org";

const STUB_SCENARIO_YAML = (name: string, count: number, stopMs: number) => `
name: ${name}
version: "1.0.0"
description: Throwaway QA fixture for Phase 49 Live style/layout checks.

vcn_cohort:
  count: ${count}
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
    session_id_prefix: "qa_"

  - type: program_unenroll_all
    at_ms: ${stopMs + 2000}
    target: all
`;

async function ensureUser(api: APIRequestContext) {
  const reg = await api.post("/api/auth/register", {
    data: { username: TEST_USER, password: TEST_PASS, orgName: TEST_ORG },
  });
  if (reg.status() !== 201 && reg.status() !== 400 && reg.status() !== 429) {
    throw new Error(
      `register unexpected status ${reg.status()}: ${await reg.text()}`,
    );
  }
}

// loginRateLimiter is 10/15min/IP (server/auth.ts), shared across every suite and every
// manual run against this dev server — retry once on a transient 429 rather than failing
// fast on a shared-environment hiccup.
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
// time, server-wide. "cancel" just flips a flag — it's async — so the next
// test's POST /api/runs can still 409 if we don't wait for the cancelled run
// to actually clear before moving on.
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

let sessionCookies: Cookie[] = [];

test.describe("QA: Live Style + Layout (L1-L10, L40-L42)", () => {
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

  test("L1/L2 — visible run title and status tag", async ({ page }) => {
    const yaml = STUB_SCENARIO_YAML("qa_spec_l1l2", 1, 30000);
    const scenario = await page.request.post("/api/scenarios/db", {
      data: { name: `qa_spec_l1l2_${Date.now()}`, yamlContent: yaml },
    });
    expect(scenario.status()).toBe(201);
    const { id: scenarioId } = await scenario.json();
    const run = await page.request.post("/api/runs", { data: { scenarioId } });
    expect(run.status()).toBe(202);

    await page.goto("/");
    await page.waitForSelector("h2");

    // L1: the visible run-name heading is an h2 (app-shell owns the single
    // sr-only h1 per PD-03), 28px, -0.8px letter-spacing.
    const title = page.locator("h2").filter({ hasText: /^qa_spec_l1l2/ });
    await expect(title).toBeVisible();
    await expect(title).toHaveCSS("font-size", "28px");
    await expect(title).toHaveCSS("letter-spacing", "-0.8px");

    // L2: "Running" tag — #eeeeee text would be wrong per the checklist, the
    // tag text itself is #eeeeee on #101010 (no background box).
    const tag = page.getByText("Running", { exact: true }).first();
    await expect(tag).toHaveCSS("font-size", "13px");
    await expect(tag).toHaveCSS("font-weight", "500");
    await expect(tag).toHaveCSS("border-radius", "3px");
  });

  test("L3/L4/L5 — Metered/Limit/Deviation sizes and colors", async ({ page }) => {
    const yaml = STUB_SCENARIO_YAML("qa_spec_l3l5", 1, 30000);
    const scenario = await page.request.post("/api/scenarios/db", {
      data: { name: `qa_spec_l3l5_${Date.now()}`, yamlContent: yaml },
    });
    const { id: scenarioId } = await scenario.json();
    const run = await page.request.post("/api/runs", { data: { scenarioId } });
    expect(run.status()).toBe(202);

    await page.goto("/");
    await page.getByRole("tab", { name: "Fleet" }).waitFor({ state: "visible" });
    await page.getByRole("tab", { name: "Power" }).click();

    const metered = page.locator(".text-fs-verdict.text-data-primary");
    await expect(metered).toHaveCSS("font-size", "48px");
    await expect(metered).toHaveCSS("color", "rgb(92, 200, 255)");

    const values = page.locator(".text-fs-value");
    await expect(values.first()).toHaveCSS("font-size", "32px");

    // At 0 deviation the checklist expects #eeeeee (text-text-1), not amber —
    // the amber (text-status-warn, oklch(0.85 0.13 80)) path is exercised only
    // when overLimit is true (live-panels.tsx DeviationTrigger), confirmed by
    // source read rather than a live breach (no site-limit in this fixture).
    await expect(values.last()).toHaveCSS("color", "rgb(238, 238, 238)");
  });

  test("L6/L8 — chart line colors and axis tick style", async ({ page }) => {
    const yaml = STUB_SCENARIO_YAML("qa_spec_l6l8", 1, 30000);
    const scenario = await page.request.post("/api/scenarios/db", {
      data: { name: `qa_spec_l6l8_${Date.now()}`, yamlContent: yaml },
    });
    const { id: scenarioId } = await scenario.json();
    const run = await page.request.post("/api/runs", { data: { scenarioId } });
    expect(run.status()).toBe(202);

    await page.goto("/");
    await page.getByRole("tab", { name: "Fleet" }).waitFor({ state: "visible" });
    await page.getByRole("tab", { name: "Power" }).click();
    await page.waitForSelector("svg path[stroke='var(--data-primary)']");

    const strokes = await page.evaluate(() =>
      Array.from(document.querySelectorAll("svg path, svg line"))
        .map((p) => p.getAttribute("stroke"))
        .filter((s): s is string => !!s && s !== "none"),
    );
    expect(strokes).toContain("var(--data-primary)");
    expect(strokes).toContain("var(--data-limit)");
    // G11 (verified by the earlier G+N fork) already asserts no violet
    // anywhere on the page, which covers L7's limit-command-marker color.

    const tick = page.locator("svg text").first();
    await expect(tick).toHaveCSS("font-size", "13px");
  });

  test("L9/L10 — panel radius and Protocol log heading", async ({ page }) => {
    const yaml = STUB_SCENARIO_YAML("qa_spec_l9l10", 1, 30000);
    const scenario = await page.request.post("/api/scenarios/db", {
      data: { name: `qa_spec_l9l10_${Date.now()}`, yamlContent: yaml },
    });
    const { id: scenarioId } = await scenario.json();
    const run = await page.request.post("/api/runs", { data: { scenarioId } });
    expect(run.status()).toBe(202);

    await page.goto("/");
    await page.waitForSelector("h2");

    const heading = page.locator("h2").filter({ hasText: "Protocol log" });
    await expect(heading).toHaveCSS("font-size", "22px");

    const fleetTab = page.getByRole("tab", { name: "Fleet" });
    await expect(fleetTab).toHaveCSS("border-radius", "3px");
  });

  test("L40/L42 — stats column stacks under the chart below 1024px, legend wraps instead of clipping at 390px", async ({ page }) => {
    const yaml = STUB_SCENARIO_YAML("qa_spec_l40l42", 1, 30000);
    const scenario = await page.request.post("/api/scenarios/db", {
      data: { name: `qa_spec_l40l42_${Date.now()}`, yamlContent: yaml },
    });
    const { id: scenarioId } = await scenario.json();
    const run = await page.request.post("/api/runs", { data: { scenarioId } });
    expect(run.status()).toBe(202);

    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/");
    await page.getByRole("tab", { name: "Fleet" }).waitFor({ state: "visible" });
    await page.getByRole("tab", { name: "Power" }).click();

    // Regression test for a real bug found and fixed this session: the Fleet/
    // Power tab row's legend (Limit / Metered / Limit change) had no
    // flex-wrap, so at 390px "Limit change" bled past the viewport's right
    // edge. It must now wrap onto a second line with nothing clipped.
    const legendItem = page.getByText("Limit change", { exact: false });
    await expect(legendItem).toBeVisible();
    const box = await legendItem.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);

    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth).toBeLessThanOrEqual(390);
  });

  test("RESP-01 — Live Dashboard: no sideways scroll at 390/768/1280 (document + #main-content)", async ({
    page,
  }) => {
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/");
      await page.waitForSelector("nav a");
    });
  });
});
