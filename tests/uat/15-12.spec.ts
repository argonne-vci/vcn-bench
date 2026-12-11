// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import {
  test,
  expect,
  type Page,
  type APIRequestContext,
  type Cookie,
} from "@playwright/test";

const TEST_USER = "uat-tester";
const TEST_PASS = "UatTest123!";
const TEST_ORG = "UAT Org";
const TEMPLATE_NAME = "Demand Response Event";

type TemplateSummary = { id: string; name: string };

async function ensureUser(api: APIRequestContext) {
  const reg = await api.post("/api/auth/register", {
    data: { username: TEST_USER, password: TEST_PASS, orgName: TEST_ORG },
  });
  if (reg.status() !== 201 && reg.status() !== 400) {
    throw new Error(`register unexpected status ${reg.status()}: ${await reg.text()}`);
  }
}

async function login(api: APIRequestContext) {
  const res = await api.post("/api/auth/login", {
    data: { username: TEST_USER, password: TEST_PASS },
  });
  expect(res.status(), `login status: ${await res.text()}`).toBe(200);
  return res;
}

async function seedTemplates(api: APIRequestContext) {
  const res = await api.post("/api/scenarios/seed-templates");
  expect(res.status(), `seed status: ${await res.text()}`).toBe(200);
}

async function findTemplateId(api: APIRequestContext, name: string): Promise<string> {
  const res = await api.get("/api/scenarios/db?isTemplate=true");
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { scenarios?: TemplateSummary[]; data?: TemplateSummary[] };
  const list = body.scenarios ?? body.data ?? [];
  const hit = list.find((t) => t.name === name);
  if (!hit) {
    throw new Error(
      `Template "${name}" not found. Available: ${list.map((t) => t.name).join(", ")}`,
    );
  }
  return hit.id;
}

async function openBuilder(page: Page, scenarioId: string) {
  await page.goto(`/scenarios/${scenarioId}/edit`);
  await expect(page.getByRole("heading", { name: "Fleet EV Models" })).toBeVisible({
    timeout: 10_000,
  });
}

let scenarioId = "";
let sessionCookies: Cookie[] = [];

test.describe("UAT-01 — Phase 12 re-confirmation on v1.2 fleet builder", () => {
  test.beforeAll(async ({ playwright, baseURL }) => {
    // Single login for the whole suite — the login rate limiter (10/15min/IP)
    // would otherwise trip when each test logs in fresh. We capture the
    // session cookie once and re-inject it into every test's page context.
    const bootstrap = await playwright.request.newContext({ baseURL });
    await ensureUser(bootstrap);
    await login(bootstrap);
    await seedTemplates(bootstrap);
    scenarioId = await findTemplateId(bootstrap, TEMPLATE_NAME);
    const state = await bootstrap.storageState();
    sessionCookies = state.cookies;
    await bootstrap.dispose();
  });

  test.beforeEach(async ({ page, context }) => {
    await context.addCookies(sessionCookies);
    await openBuilder(page, scenarioId);
  });

  test("CP1 — Fleet Models table renders with 8 columns and ≥1 model row", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });
    await expect(aside).toBeVisible();

    const headerRow = aside.locator("table thead tr").first();
    await expect(headerRow.locator("th")).toHaveCount(8);
    const headerTexts = await headerRow.locator("th").allInnerTexts();
    const joined = headerTexts.join("|");
    expect(joined).toMatch(/Model/);
    expect(joined).toMatch(/kWh/);
    expect(joined).toMatch(/Max A/);
    expect(joined).toMatch(/Max kW/);
    expect(joined).toMatch(/Ramp/);
    expect(joined).toMatch(/Lat/);

    const bodyRows = aside.locator("table tbody tr");
    await expect(bodyRows.first()).toBeVisible();
    expect(await bodyRows.count()).toBeGreaterThan(0);
  });

  test("CP2 — Search filter narrows the model browser", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });
    const search = aside.getByPlaceholder("Search models...");
    const rows = aside.locator("table tbody tr");

    const totalBefore = await rows.count();
    expect(totalBefore).toBeGreaterThan(1);

    await search.fill("zzzz-no-such-model");
    await expect(rows.filter({ hasText: "No models match search" })).toBeVisible();

    await search.fill("");
    await expect(rows.first()).toBeVisible();
    const totalAfter = await rows.count();
    expect(totalAfter).toBe(totalBefore);
  });

  test("CP3 — Cohort Default dropdown opens and summary stays valid", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });
    const summary = aside.locator("p", { hasText: /\d+ VCNs?: \d+ default/ }).first();
    await expect(summary).toBeVisible();
    const before = await summary.innerText();
    expect(before).toMatch(/\d+ VCNs?: \d+ default/);

    const trigger = aside.locator("#fleet-ev-cohort-default");
    await trigger.click();

    const options = page.getByRole("option");
    await expect(options.first()).toBeVisible({ timeout: 5_000 });
    const count = await options.count();
    expect(count).toBeGreaterThan(1);
    await options.nth(count - 1).click();

    await expect(summary).toBeVisible();
    const after = await summary.innerText();
    expect(after).toMatch(/\d+ VCNs?: \d+ default/);
  });

  test("CP4 — Per-VCN override: select 2 VCNs, assign a model, see override count", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });

    await aside.getByLabel("Select VCN 0", { exact: true }).check();
    await aside.getByLabel("Select VCN 1", { exact: true }).check();

    const firstRow = aside.locator("table tbody tr").first();
    await firstRow.click();

    const assignBtn = aside.getByRole("button", { name: /Assign to 2 VCN/i });
    await expect(assignBtn).toBeVisible();
    await assignBtn.click();

    await expect(aside.getByRole("heading", { name: /VCN Assignments \(2 overrides?\)/ })).toBeVisible();
    await expect(aside.getByLabel("Revert VCN 0 to default", { exact: true })).toBeVisible();
    await expect(aside.getByLabel("Revert VCN 1 to default", { exact: true })).toBeVisible();
  });

  test("CP5 — Randomize from pool produces a distribution summary", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });

    const poolCheckboxes = aside.locator('[id^="fleet-pool-"]');
    await expect(poolCheckboxes.first()).toBeVisible();
    const poolCount = await poolCheckboxes.count();
    expect(poolCount).toBeGreaterThan(2);

    const seed = aside.getByPlaceholder(/Seed/i);
    await seed.fill("12345");

    const randomize = aside.getByRole("button", { name: "Randomize" });
    await expect(randomize).toBeEnabled();
    await randomize.click();

    await expect(aside.getByText(/Distribution:/)).toBeVisible();
    await expect(aside.locator("p", { hasText: /randomized/ })).toBeVisible();
  });

  test("CP6 — Mode toggle preserves evModelConfig overrides", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });

    await aside.getByLabel("Select VCN 0").check();
    const firstRow = aside.locator("table tbody tr").first();
    await firstRow.click();
    await aside.getByRole("button", { name: /Assign to 1 VCN/i }).click();
    await expect(aside.getByRole("heading", { name: /VCN Assignments \(1 overrides?\)/ })).toBeVisible();

    const modeGroup = page.locator('[aria-label="Scenario authoring mode"]');
    await modeGroup.getByLabel("CSMS Injection").click();
    await expect(page.locator("aside").filter({ hasText: "Fleet EV Models" })).toHaveCount(0);

    await modeGroup.getByLabel("Fleet").click();
    const asideAfter = page.locator("aside").filter({ hasText: "Fleet EV Models" });
    await expect(asideAfter).toBeVisible();
    await expect(asideAfter.getByRole("heading", { name: /VCN Assignments \(1 overrides?\)/ })).toBeVisible();
    await expect(asideAfter.getByLabel("Revert VCN 0 to default")).toBeVisible();
  });

  test("CP7 — End-to-end run launch returns 202 with per-VCN override", async ({ page }) => {
    const aside = page.locator("aside").filter({ hasText: "Fleet EV Models" });

    await aside.getByLabel("Select VCN 0").check();
    await aside.locator("table tbody tr").first().click();
    await aside.getByRole("button", { name: /Assign to 1 VCN/i }).click();
    await expect(aside.getByRole("heading", { name: /VCN Assignments \(1 overrides?\)/ })).toBeVisible();

    await page.getByRole("button", { name: "Run Scenario" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Run Scenario")).toBeVisible();

    const runsResponse = page.waitForResponse(
      (resp) => resp.url().includes("/api/runs") && resp.request().method() === "POST",
      { timeout: 15_000 },
    );
    await dialog.getByRole("button", { name: /^Run$|^Starting/ }).click();
    const resp = await runsResponse;
    expect(resp.status(), `POST /api/runs body: ${await resp.text().catch(() => "<no body>")}`).toBe(202);

    const body = await resp.json().catch(() => ({}) as Record<string, unknown>);
    const runId = (body as { runId?: string; id?: string }).runId ?? (body as { id?: string }).id;
    expect(runId, "response should include runId or id").toBeTruthy();
  });
});
