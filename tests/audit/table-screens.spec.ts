// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 50 real-browser proof for the four table-heavy screens plus the new
 * Scenario Detail page (50-10-PLAN.md) — proves ROADMAP Phase 50 criteria 1-4
 * (RUNS-01..03, SCEN-01, SCENDET-01..03, AUDIT-01, RESP-02) in a real
 * Chromium browser against the isolated audit server
 * (playwright.audit.config.ts), where real layout makes the stretched-anchor
 * row-link pattern and the 390px no-sideways-scroll collapse observable —
 * neither is testable in jsdom. Screenshots are saved under
 * `$AUDIT_REPORT_DIR/phase50/` at 1440/834/390px for the plan's Task 2 human
 * visual sign-off against `Runs v3.dc.html` / `Scenarios v3.dc.html` /
 * `Audit Packs v3.dc.html` / `Scenario Detail v1.dc.html`.
 *
 * Test order matters: Runs -> Compare -> Scenarios -> Scenario Detail ->
 * Audit Packs. Compare creates a second run (POST /api/runs is single-run
 * guarded, 409 RUN_IN_PROGRESS while a run is active, so it must be the only
 * run this file starts, and it must finish before anything else needs the
 * guard free); Scenarios must run before Scenario Detail's Duplicate test
 * adds a second "My scenarios" row; this file runs sequentially
 * (fullyParallel: false, workers: 1, declaration order within a file — same
 * precedent as dashboard-run-detail.spec.ts).
 */
import { test, expect, type Page, type Locator } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FIXTURES_FILE = "playwright/.auth/fixtures.json";
const RUN_POLL_INTERVAL_MS = 500;
const RUN_POLL_BUDGET_MS = 30_000;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);

let scenarioId: string;
let runId: string;
let phase50Dir: string;

test.beforeAll(() => {
  if (!fs.existsSync(FIXTURES_FILE)) {
    throw new Error(
      `${FIXTURES_FILE} not found — the "setup" project (tests/audit/auth.setup.ts) ` +
        "always writes this file and must run before table-screens.spec.ts.",
    );
  }
  ({ scenarioId, runId } = JSON.parse(fs.readFileSync(FIXTURES_FILE, "utf8")) as {
    scenarioId: string;
    runId: string;
  });

  phase50Dir = path.join(process.env.AUDIT_REPORT_DIR!, "phase50");
  fs.mkdirSync(phase50Dir, { recursive: true });
});

test.use({ viewport: { width: 1440, height: 900 } });

// ── Shared helpers ────────────────────────────────────────────────────────

/** True when the document never needs to scroll sideways at the current viewport. */
async function noSideScroll(page: Page): Promise<boolean> {
  return page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
}

/**
 * Full-content screenshot at the CURRENT viewport, named "<name>-<width>.png".
 *
 * `page.screenshot({fullPage: true})` is NOT sufficient in this app: the
 * shell root is a fixed `h-screen` flex column with `overflow-hidden`
 * (app-shell.tsx), and the ONLY scrollable region is its inner
 * `#main-content` (`overflow-auto`) — `document`/`body` never grow taller
 * than the viewport, so Playwright's fullPage logic (which resizes to
 * `document.scrollHeight`) has nothing extra to capture and just screenshots
 * whatever one viewport's worth of `#main-content` happens to be scrolled to.
 * A prior interaction (clicking a control below the fold, which triggers
 * Playwright's own scroll-into-view-if-needed actionability check) can leave
 * that inner scroll position anywhere, producing a screenshot that starts
 * mid-page instead of at the real top (header / KPI strip / baseline cards).
 *
 * Fix: measure `#main-content`'s real `scrollHeight` (after resetting its
 * scroll to 0), temporarily grow the viewport to fit the nav bar plus the
 * full content height (so the inner region no longer needs to scroll at
 * all), take a normal screenshot, then restore the original viewport size.
 * `fullPage: true` is kept as a harmless backstop in case the height
 * estimate is still short by a few px.
 */
async function shoot(page: Page, name: string): Promise<void> {
  const vp = page.viewportSize();
  const width = vp?.width ?? 0;
  const originalHeight = vp?.height ?? 0;

  const neededHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    main?.scrollTo(0, 0);
    const nav = document.querySelector("nav[aria-label='Primary']");
    const navHeight = nav ? nav.getBoundingClientRect().height : 0;
    return Math.ceil(navHeight + (main?.scrollHeight ?? 0));
  });

  await page.setViewportSize({ width, height: Math.max(originalHeight, neededHeight) });
  await page.screenshot({
    path: path.join(phase50Dir, `${name}-${width}.png`),
    fullPage: true,
  });
  await page.setViewportSize({ width, height: originalHeight });
}

/**
 * The 0-indexed column position of a `ResponsiveTable` header whose rendered
 * text is exactly `label` — used to click a specific, non-link cell of a row
 * ("the Duration cell, not the link") so the stretched-anchor row-link
 * pattern is exercised with real layout, not guessed from a hardcoded index.
 */
async function headerIndex(page: Page, label: string): Promise<number> {
  const headers = page.locator("table thead th");
  const count = await headers.count();
  for (let i = 0; i < count; i++) {
    const text = (await headers.nth(i).innerText()).trim();
    if (text === label) return i;
  }
  throw new Error(`Header "${label}" not found among ${count} columns`);
}

/**
 * Click the `<td>` for `headerLabel` within `row` — never the row's own `<a>`.
 * `force: true` is required and correct here, not a workaround: the Run
 * column's stretched anchor (`after:absolute after:inset-0`) legitimately
 * covers the whole `TableRow`, so the browser routes every click in the row
 * to that overlay — exactly the real-layout behavior RUNS-03/SCENDET-02 are
 * proving. Playwright's default actionability check sees the overlay as
 * "intercepting pointer events" and retries forever waiting for the target
 * `<td>` to become the topmost element, which it is never meant to be.
 */
async function clickColumnCell(page: Page, row: Locator, headerLabel: string): Promise<void> {
  const idx = await headerIndex(page, headerLabel);
  await row.locator("td").nth(idx).click({ position: { x: 4, y: 4 }, force: true });
}

// ── 1. Runs (RUNS-01, RUNS-03, RESP-02) ──────────────────────────────────────

test("Runs: Duration-cell stretched-link navigation, selection bar, narrow collapse", async ({
  page,
}) => {
  await page.goto("/runs");
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
  await expect(page.locator(`a[href="/runs/${runId}"]`).first()).toBeVisible();

  // 1440: click the Duration cell (not the Run column's link) and confirm the
  // stretched-anchor row-link overlay still navigates — only observable with
  // real layout (A11Y-01 / RUNS-03).
  const row = page.locator("table tbody tr", { hasText: runId.slice(0, 8) });
  await expect(row).toHaveCount(1);
  await clickColumnCell(page, row, "Duration");
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));

  await page.goBack();
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();

  // Tick the row checkbox (outside the stretched link) and verify the
  // selection bar, never clicking "Delete".
  const rowAfterBack = page.locator("table tbody tr", { hasText: runId.slice(0, 8) });
  await rowAfterBack.getByRole("checkbox", { name: `Select run ${runId}` }).check();
  const selectionBar = page.getByRole("region", { name: "Selection actions" });
  await expect(selectionBar).toBeVisible();
  await expect(selectionBar.getByText("1 selected", { exact: true })).toBeVisible();
  await expect(selectionBar.getByText("Compare needs 2–4 runs", { exact: true })).toBeVisible();
  await selectionBar.getByRole("button", { name: "Clear" }).click();
  await expect(page.getByRole("region", { name: "Selection actions" })).toHaveCount(0);

  await shoot(page, "runs");

  // 700: inside the locked Responsive Breakpoint Contract's narrow band
  // (isNarrow = vw < 760, 50-UI-SPEC.md) — the table must already be stacked
  // here, not just at 390px. The 1440/834/390 steps alone never sample
  // 640-759px, which is exactly the band a prior regression (NARROW_BELOW
  // silently moved to 640px) slipped through undetected.
  await page.setViewportSize({ width: 700, height: 1000 });
  await expect(page.getByRole("table", { name: "Runs" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);

  // 834: Backend column hidden (< 1024px), still a real table (>= 760px).
  await page.setViewportSize({ width: 834, height: 1112 });
  await expect(page.getByRole("columnheader", { name: "Backend" })).toHaveCount(0);
  await shoot(page, "runs");

  // 390: table collapses to stacked records, no sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("table", { name: "Runs" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);
  await shoot(page, "runs");
});

// ── 2. Compare (RUNS-02) ──────────────────────────────────────────────────

test("Compare: two fixture runs, baseline swap via Make baseline, metrics toggle", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);

  const runRes = await request.post("/api/runs", { data: { scenarioId } });
  expect(runRes.status(), `run create status: ${await runRes.text()}`).toBe(202);
  const { runId: run2Id } = (await runRes.json()) as { runId: string };

  const deadline = Date.now() + RUN_POLL_BUDGET_MS;
  let lastStatus: string | undefined;
  while (Date.now() < deadline) {
    const statusRes = await request.get(`/api/runs/${run2Id}`);
    expect(statusRes.status(), `run poll status: ${await statusRes.text()}`).toBe(200);
    const record = await statusRes.json();
    lastStatus = record.status;
    if (TERMINAL_STATUSES.has(lastStatus ?? "")) break;
    await new Promise((resolve) => setTimeout(resolve, RUN_POLL_INTERVAL_MS));
  }
  expect(
    TERMINAL_STATUSES.has(lastStatus ?? ""),
    `second run did not reach a terminal status within ${RUN_POLL_BUDGET_MS}ms (last: ${lastStatus})`,
  ).toBe(true);

  await page.goto(`/runs/compare?ids=${runId},${run2Id}`);
  await expect(page.getByRole("heading", { name: "Compare 2 runs" })).toBeVisible();

  // Exactly one "Baseline" tag and one "Make baseline" button across the two cards.
  await expect(page.getByText("Baseline", { exact: true })).toHaveCount(1);
  const makeBaselineBtn = page.getByRole("button", { name: "Make baseline" });
  await expect(makeBaselineBtn).toHaveCount(1);

  // Capture a STABLE identifier (the card's own mono run-id8 text) for the
  // non-baseline card BEFORE clicking — `makeBaselineBtn` is a live,
  // re-evaluated locator, and after the click the card that still renders a
  // "Make baseline" button is the OTHER (now non-baseline) card, not the one
  // just clicked. Re-locating by id8 within the header's own card grid (not
  // page-wide, which would also match CompareScorecard's per-run id8 spans
  // further down the page) lets us prove the tag moved onto the SAME card.
  const cardGrid = page.locator("div.grid.gap-3.pt-6");
  const targetCard = makeBaselineBtn.locator(
    "xpath=ancestor::div[contains(@class, 'rounded-panel')][1]",
  );
  const targetId8 = (await targetCard.locator("span.font-mono").first().innerText()).trim();
  await expect(targetCard.getByText("Baseline", { exact: true })).toHaveCount(0);
  await makeBaselineBtn.click();
  const sameCardAfter = cardGrid.locator("div.rounded-panel", { hasText: targetId8 });
  await expect(sameCardAfter.getByText("Baseline", { exact: true })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Power", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Metrics", exact: true })).toBeVisible();

  // Metrics switch: default hides unmeasured metrics; toggling shows all.
  const metricsSwitch = page.getByRole("switch", { name: /^Hide metrics/ });
  await expect(metricsSwitch).toBeVisible();
  await metricsSwitch.click();
  await expect(page.getByText("Showing all metrics", { exact: true })).toBeVisible();
  await metricsSwitch.click();

  await shoot(page, "compare");
  await page.setViewportSize({ width: 834, height: 1112 });
  await shoot(page, "compare");
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, "compare");
});

// ── 3. Scenarios (SCEN-01, SCENDET-02, RESP-02) ──────────────────────────────

test("Scenarios: template Edit link and My-scenarios stretched-link navigation", async ({
  page,
}) => {
  await page.goto("/scenarios");
  // The app shell no longer renders a heading of its own (Phase 48 h1 fix);
  // this page's own title is the real h1. exact: true excludes the
  // "My scenarios" <h2> further down the same page.
  await expect(
    page.getByRole("heading", { name: "Scenarios", level: 1, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Import YAML" })).toBeVisible();
  await expect(page.getByRole("link", { name: "New scenario" })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Templates" })).toBeVisible({ timeout: 15_000 });
  const firstTemplateEditLink = page.locator('h3 a[href$="/edit"]').first();
  await expect(firstTemplateEditLink).toBeVisible();
  await expect(firstTemplateEditLink).toHaveAttribute("href", /\/scenarios\/.+\/edit$/);

  // My scenarios: click the VCNs cell (not the Scenario link) and confirm
  // the row navigates to the new Scenario Detail page (SCENDET-02). Located
  // by an EXACT name match on the scenario-name span, not a `hasText`
  // substring on the row — this audit server is long-lived for the whole
  // Playwright invocation, and nav-controls.spec.ts's own walk of this route
  // fires "Duplicate" (not on its deny list, by design — harmless per
  // 50-10-PLAN.md's own Harness facts), which can leave an
  // "audit_fixture_scenario (copy)" row that a substring match would also
  // catch.
  const scenarioNameCell = page.getByText("audit_fixture_scenario", { exact: true });
  const row = scenarioNameCell.locator("xpath=ancestor::tr[1]");
  await expect(row).toHaveCount(1);
  await clickColumnCell(page, row, "VCNs");
  await expect(page).toHaveURL(new RegExp(`/scenarios/${scenarioId}$`));
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Scenarios", level: 1, exact: true }),
  ).toBeVisible();

  await shoot(page, "scenarios");

  // 700: inside the locked 640-759px narrow band (isNarrow = vw < 760,
  // 50-UI-SPEC.md) — see the matching comment on the Runs test above.
  await page.setViewportSize({ width: 700, height: 1000 });
  await expect(page.getByRole("table", { name: "My scenarios" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);

  // 390: My-scenarios table collapses to stacked records, no sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("table", { name: "My scenarios" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);
  await shoot(page, "scenarios");

  await page.setViewportSize({ width: 834, height: 1112 });
  await shoot(page, "scenarios");
});

// ── 4. Scenario Detail (SCENDET-01, SCENDET-03) ──────────────────────────────

test("Scenario Detail: live actions, KPIs, chart, Runs table, Definition YAML", async ({
  page,
}) => {
  test.setTimeout(90_000);

  await page.goto(`/scenarios/${scenarioId}`);
  await expect(page.getByRole("heading", { name: "audit_fixture_scenario" })).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);

  await expect(page.getByText("VCNs", { exact: true })).toBeVisible();
  await expect(page.getByText("Length", { exact: true })).toBeVisible();
  await expect(page.getByText("Peak demand", { exact: true })).toBeVisible();
  await expect(page.getByText("Backend", { exact: true })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Expected power" })).toBeVisible();
  const chartSurface = page.locator(".recharts-surface").first();
  const noChartMessage = page.getByText("This scenario has no charging sessions to chart.");
  await expect(chartSurface.or(noChartMessage)).toBeVisible({ timeout: 15_000 });

  await expect(page.getByRole("heading", { name: "Runs of this scenario" })).toBeVisible();
  await expect(page.locator(`a[href="/runs/${runId}"]`).first()).toBeVisible();

  await expect(page.getByRole("heading", { name: "Definition" })).toBeVisible();

  await page.getByRole("button", { name: "Show YAML" }).click();
  await expect(page.locator("pre#scenario-yaml")).toContainText("name:");

  const editLink = page.getByRole("link", { name: "Edit" });
  await expect(editLink).toHaveAttribute("href", `/scenarios/${scenarioId}/edit`);

  await shoot(page, "scenario-detail");
  await page.setViewportSize({ width: 834, height: 1112 });
  await shoot(page, "scenario-detail");

  // 700: inside the locked 640-759px narrow band (isNarrow = vw < 760,
  // 50-UI-SPEC.md) — see the matching comment on the Runs test above.
  await page.setViewportSize({ width: 700, height: 1000 });
  await expect(page.getByRole("table", { name: "Runs of this scenario" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, "scenario-detail");
  await page.setViewportSize({ width: 1440, height: 900 });

  // Delete -> Cancel: never actually delete the fixture scenario (it has a
  // run attached; a real delete would 409 SCENARIO_HAS_RUNS).
  await page.getByRole("button", { name: "Delete" }).click();
  const deleteDialog = page.getByRole("alertdialog");
  await expect(deleteDialog.getByText("Delete scenario?")).toBeVisible();
  await deleteDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(deleteDialog).toHaveCount(0);

  // Duplicate -> a harmless copy with no runs -> delete THAT copy.
  await page.getByRole("button", { name: "Duplicate" }).click();
  await expect(page).toHaveURL(new RegExp(`/scenarios/(?!${scenarioId}$)[^/]+$`), { timeout: 15_000 });
  const copyUrl = page.url();
  const copyId = copyUrl.split("/scenarios/")[1];
  expect(copyId).toBeTruthy();
  expect(copyId).not.toBe(scenarioId);
  await expect(
    page.getByRole("heading", { name: "audit_fixture_scenario (copy)" }),
  ).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);

  await page.getByRole("button", { name: "Delete" }).click();
  const copyDeleteDialog = page.getByRole("alertdialog");
  await expect(copyDeleteDialog.getByText("Delete scenario?")).toBeVisible();
  await copyDeleteDialog.getByRole("button", { name: "Delete" }).click();
  await expect(page).toHaveURL(/\/scenarios$/, { timeout: 15_000 });
});

// ── 5. Audit Packs (AUDIT-01, RESP-02) ───────────────────────────────────────

test("Audit Packs: wrong-type error, verified Intact pack, SHA-256 responsive drop", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);

  const buildRes = await request.post(`/api/runs/${runId}/build-audit-pack`);
  expect(buildRes.status(), `build-audit-pack status: ${await buildRes.text()}`).toBe(200);

  const downloadRes = await request.get(`/api/runs/${runId}/audit-pack`);
  expect(downloadRes.status(), `audit-pack download status: ${await downloadRes.text()}`).toBe(200);
  const zipBuffer = await downloadRes.body();
  const zipPath = path.join(os.tmpdir(), `audit_${runId.slice(0, 8)}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);

  const txtPath = path.join(os.tmpdir(), "notes.txt");
  fs.writeFileSync(txtPath, "not a zip file");

  await page.goto("/audit-packs");
  await expect(page.getByText("Drop an audit pack here")).toBeVisible();
  await shoot(page, "audit-empty");
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, "audit-empty");
  await page.setViewportSize({ width: 1440, height: 900 });

  const fileInput = page.getByLabel("File input for audit pack ZIP");
  await fileInput.setInputFiles(txtPath);
  await expect(page.getByText("That file isn't a .zip", { exact: true })).toBeVisible();

  await fileInput.setInputFiles(zipPath);
  await expect(page.getByText("Intact", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "Files" })).toBeVisible();

  await expect(page.getByRole("columnheader", { name: "SHA-256" })).toBeVisible();
  await shoot(page, "audit-intact");

  await page.setViewportSize({ width: 834, height: 1112 });
  await shoot(page, "audit-intact");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("columnheader", { name: "SHA-256" })).toHaveCount(0);
  expect(await noSideScroll(page)).toBe(true);
  await shoot(page, "audit-intact");
});
