// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const REPORT_DIR = process.env.AUDIT_REPORT_DIR!;
const FIXTURES_FILE = "playwright/.auth/fixtures.json";

// Mirrors NAV_ITEMS in client/src/components/layout/app-shell.tsx.
const NAV_LABELS = ["Live", "Scenarios", "Runs", "Audit packs"];

// Controls that are technically present in the DOM (Playwright's isVisible()
// returns true — no display:none/visibility:hidden) but are deliberately
// positioned OFF-SCREEN by the app's own CSS until an unrelated interaction
// happens, so even a `click({ force: true })` fails outright with "Element is
// outside of the viewport" rather than firing the handler:
//   "Skip to content" — app-shell.tsx's `sr-only focus:not-sr-only` a11y
//     skip-link, only positioned on-screen once it receives keyboard focus.
//   "Clear selection" — compare-bar.tsx's CompareBar, `translate-y-full`
//     when count < 2 (the default state on every route this task visits,
//     since no rows are ever selected here).
// Discovered empirically on a real run (Rule 1 auto-fix, not in the plan's
// literal action text) — excluded here rather than deny-listed, since
// neither is security-sensitive, just not mouse-clickable from this task's
// default page states.
const UTILITY_LINK_EXCLUDES = ["Skip to content", "Clear selection"];

// D-03 skip-list — the exact-cased, real accessible names of every control
// grepped from client/src that starts a real run, cancels a live run, or
// deletes data. Never fired, only asserted visible+enabled (T-46-03).
//   "Run Scenario" — client/src/components/scenarios/timeline/TimelineToolbar.tsx:610
//     (opens RunFromBuilderModal on /scenarios/new and /scenarios/:id/edit)
//   "Run"          — client/src/components/scenarios/ScenarioCard.tsx:217
//     (same run-launch modal, triggered from the /scenarios list-page card)
//   "Cancel Run"   — client/src/pages/live-dashboard.tsx:163
//     (POSTs /api/runs/:id/cancel against a live running simulation)
//   "Delete"       — client/src/components/scenarios/ScenarioCard.tsx:185 dropdown item
//     and client/src/pages/run-list.tsx:525 alert-dialog action
//   `Delete run ${runId}` — client/src/pages/run-list.tsx:504, dynamic aria-label
//     per row; appended once the fixture runId is known (see denyList() below).
const STATIC_DENY_LIST = ["Run Scenario", "Run", "Cancel Run", "Delete"];

const NOT_FOUND_HEADING = "404 Page Not Found"; // client/src/pages/not-found.tsx:15

// Guards against collectControlNames() going blind: a collector regression
// (wrong role query, an exception swallowed by isVisible().catch(), an
// over-broad exclude filter) manifests as an empty array, not a crash — and
// an empty controlNames array makes the loop below a silent no-op, not a
// failure. The floor is 1 (non-zero), not higher: measured directly against
// this run (2026-09-28T21:20Z), the real per-route counts from
// collectControlNames() alone (excluding the 4 shared nav items) are as low
// as 1 on several genuinely sparse routes — root: 1, dashboard-alias: 1,
// scenarios-new: 1, runs-compare: 2, audit-packs: 2, scenarios-fleet-
// from-profile: 3, run-detail: 7, run-list: 7, scenario-list: 12,
// scenario-edit/scenario-detail: 16. A uniform floor above 1 would falsely
// fail root/dashboard-alias/scenarios-new against the correctly-functioning
// app — verified: floor=3 failed exactly those 3 routes plus runs-compare
// and audit-packs in a real run. 1 is the true floor these routes have, not
// a lazy default.
const MIN_CONTROLS_PER_ROUTE = 1;

type ControlRecord = { name: string; status: string; enabled?: boolean };

/**
 * Read the D-02 throwaway scenario/run fixture ids.
 *
 * 46-03 runs in wave 2, in its own isolated worktree, parallel to 46-02
 * (also wave 2, same depends_on: ["46-01"]) — not sequential after it. This
 * worktree was created directly off 46-01, so 46-02's auth.setup.ts
 * extension (which normally writes this file) has not landed here yet, and
 * playwright/.auth/fixtures.json does not exist. That is a missing
 * referenced file blocking this task (deviation Rule 3), not an
 * architectural question, so this creates an equivalent throwaway
 * stub-adapter scenario + run itself, confined to this one file (never
 * touching auth.setup.ts or routes.spec.ts, which are 46-02's owned files
 * per this plan's `files_modified`). Once 46-02 merges into the same
 * branch, fixtures.json will exist and this fallback is skipped entirely —
 * the two plans' fixtures never collide because each creates its own
 * separate scenario+run row in the isolated MemStorage instance.
 */
async function getFixtureIds(
  request: import("@playwright/test").APIRequestContext,
): Promise<{ scenarioId: string; runId: string }> {
  if (fs.existsSync(FIXTURES_FILE)) {
    const existing = JSON.parse(fs.readFileSync(FIXTURES_FILE, "utf-8")) as {
      scenarioId?: string;
      runId?: string;
    };
    if (existing.scenarioId && existing.runId) {
      return { scenarioId: existing.scenarioId, runId: existing.runId };
    }
  }

  // Fallback fixture — modeled on tests/audit/fixtures/minimal-stub-scenario.yaml
  // (46-02): no `adapter:` key, so POST /api/runs never opens a real network
  // connection or depends on an external CSMS being reachable.
  const yamlContent = `name: audit_fixture_scenario_nav
version: "1.0.0"
description: Throwaway fixture for the automated web app audit (46-03 fallback) — never hand-edited.

vcn_cohort:
  count: 1
  config:
    load_type: "flexible"
    max_power_kw: 50

generators:
  - type: program_enroll_all
    at_ms: 0
    target: all
  - type: staggered_control_sessions
    target: all
    start_offsets_ms: [100]
    stop_offsets_ms: [300]
    session_id_prefix: "audit_nav_"
  - type: program_unenroll_all
    at_ms: 400
    target: all
`;

  const scenarioRes = await request.post("/api/scenarios/db", {
    data: { name: "audit_fixture_scenario_nav", yamlContent },
  });
  expect(scenarioRes.status(), `scenario create failed: ${await scenarioRes.text()}`).toBe(201);
  const scenario = (await scenarioRes.json()) as { id: string };

  const runRes = await request.post("/api/runs", { data: { scenarioId: scenario.id } });
  // A 409 here should never occur against a freshly booted isolated server —
  // throw immediately rather than silently proceeding, since that would hide
  // a real isolation bug (mirrors 46-02's auth.setup.ts design intent).
  if (runRes.status() === 409) {
    throw new Error(`RUN_IN_PROGRESS on a freshly booted isolated server: ${await runRes.text()}`);
  }
  expect(runRes.status(), `run create failed: ${await runRes.text()}`).toBe(202);
  const runBody = (await runRes.json()) as { runId?: string; id?: string };
  const runId = runBody.runId ?? runBody.id;
  if (!runId) throw new Error("POST /api/runs response had no runId/id");

  // Poll for terminal status, same 500ms/10s budget as 46-02's design —
  // the fixture only needs to exist and render, not necessarily succeed.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const r = await request.get(`/api/runs/${runId}`);
    if (r.ok()) {
      const body = (await r.json()) as { status?: string };
      if (body.status === "completed" || body.status === "failed") break;
    }
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return { scenarioId: scenario.id, runId };
}

/**
 * Enumerate every visible button/link on the current page (excluding the 4
 * shared nav items, handled separately) and return their accessible names,
 * deduplicated. Accessible name is approximated as aria-label falling back
 * to trimmed inner text — accurate for every control pattern in this app
 * (icon-only buttons use aria-label; text buttons rely on their own text).
 */
async function collectControlNames(page: Page): Promise<string[]> {
  const buttons = await page.getByRole("button").all();
  const links = await page.getByRole("link").all();
  const names: string[] = [];
  for (const locator of [...buttons, ...links]) {
    if (!(await locator.isVisible().catch(() => false))) continue;
    const ariaLabel = await locator.getAttribute("aria-label").catch(() => null);
    const text = ariaLabel ?? (await locator.innerText().catch(() => "")).trim();
    if (!text) continue;
    if (NAV_LABELS.includes(text)) continue; // exercised via the dedicated nav loop below
    if (UTILITY_LINK_EXCLUDES.includes(text)) continue;
    if (!names.includes(text)) names.push(text);
  }
  return names;
}

/**
 * Register a test that visits `getRoutePath()`, enumerates its nav items +
 * primary controls, exercises every one per D-03 (deny-listed controls
 * verified reachable but never fired; everything else clicked and proven
 * not to dead-end/404/throw), and writes the per-route control report.
 *
 * `getRoutePath`/`getDenyList` are thunks, not plain values, because the
 * `/runs/:id` and `/scenarios/:id(/edit)` routes and the dynamic
 * `Delete run ${runId}` deny-list entry all depend on fixture ids resolved
 * asynchronously in `beforeAll` — which runs after this module's top-level
 * code, so the literal path/deny-list strings aren't known until the test
 * body actually executes.
 */
function checkRouteControls(routeName: string, getRoutePath: () => string, getDenyList: () => string[]) {
  test(`controls: ${routeName}`, async ({ page }) => {
    // This walk does many more page loads per route than a single checkRoute()
    // visit (one reset-goto per control, plus one per nav item) — the default
    // 30s Playwright test timeout is too tight for a route with a large
    // control surface (e.g. /scenarios' template + saved-scenario cards).
    // Discovered empirically on a real run (Rule 1 auto-fix).
    test.setTimeout(90_000);

    const routePath = getRoutePath();
    const denyList = getDenyList();

    // Defensive: a control that opens a native file picker (e.g. /audit-packs'
    // upload dropzone, role="button") must never hang this headless run —
    // swallow any filechooser event with no files selected (Rule 3 auto-fix,
    // not part of the plan's literal action text but required for the spec
    // to complete without hanging on that route).
    page.on("filechooser", (fc) => {
      fc.setFiles([]).catch(() => {});
    });

    const controls: ControlRecord[] = [];

    // deferred-items.md #7: this first load previously had NO listeners at all
    // (unlike tests/audit/routes.spec.ts:70-76), so a console error, thrown
    // exception, or failed request during it left no trace when the floor
    // assertion below failed once with cause unknown. Instrumentation only —
    // these do not wait, retry, or otherwise change what is being measured.
    const firstLoadConsoleErrors: string[] = [];
    const firstLoadPageErrors: string[] = [];
    const firstLoadFailedRequests: Array<{ url: string; status?: number; reason?: string }> = [];
    const onFirstLoadConsole = (msg: import("@playwright/test").ConsoleMessage) => {
      if (msg.type() === "error") firstLoadConsoleErrors.push(msg.text());
    };
    const onFirstLoadPageError = (err: Error) => firstLoadPageErrors.push(err.message);
    const onFirstLoadRequestFailed = (req: import("@playwright/test").Request) => {
      firstLoadFailedRequests.push({ url: req.url(), reason: req.failure()?.errorText });
    };
    const onFirstLoadResponse = (res: import("@playwright/test").Response) => {
      if (res.status() >= 400) firstLoadFailedRequests.push({ url: res.url(), status: res.status() });
    };
    page.on("console", onFirstLoadConsole);
    page.on("pageerror", onFirstLoadPageError);
    page.on("requestfailed", onFirstLoadRequestFailed);
    page.on("response", onFirstLoadResponse);

    // This first load must wait for real content, not just DOM parse — routes
    // like /scenarios/:id/edit and /runs render their controls only after an
    // async data fetch resolves (scenario/run detail, run list). "networkidle"
    // is bounded to 5s and swallowed on timeout (Rule 1 auto-fix, discovered
    // empirically): a route with a persistent connection would otherwise
    // never settle, but by 5s every real one-off fetch on this app has long
    // since resolved. Subsequent reset-before-click navigations below stay on
    // fast "domcontentloaded" since each interaction's own auto-wait
    // (actionTimeout: 10_000) is enough once the target control's specific
    // name is already known.
    // NOT changed for item 7: the 5s bound and the .catch(() => {}) swallow
    // stay exactly as they were — a wait/timeout change would alter the very
    // behavior under test, not just observe it.
    await page.goto(routePath, { waitUntil: "load" });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    const controlNames = await collectControlNames(page);

    if (controlNames.length < MIN_CONTROLS_PER_ROUTE) {
      // Capture evidence BEFORE the assertion below throws — the one time
      // this happened for real (deferred-items.md #7), the raw artifacts were
      // overwritten by a later invocation before anyone could look at them.
      const evidenceDir = path.join(REPORT_DIR, "routes", "floor-failures");
      fs.mkdirSync(evidenceDir, { recursive: true });
      const html = await page
        .content()
        .catch((e) => `<!-- page.content() failed: ${String(e)} -->`);
      fs.writeFileSync(path.join(evidenceDir, `${routeName}.html`), html);
      fs.writeFileSync(
        path.join(evidenceDir, `${routeName}.json`),
        JSON.stringify(
          {
            route: routePath,
            capturedAt: new Date().toISOString(),
            controlNamesFound: controlNames,
            consoleErrors: firstLoadConsoleErrors,
            pageErrors: firstLoadPageErrors,
            failedRequests: firstLoadFailedRequests,
          },
          null,
          2,
        ),
      );
    }

    page.off("console", onFirstLoadConsole);
    page.off("pageerror", onFirstLoadPageError);
    page.off("requestfailed", onFirstLoadRequestFailed);
    page.off("response", onFirstLoadResponse);

    expect(
      controlNames.length,
      `collectControlNames() found ${controlNames.length} controls on ${routePath} — ` +
        `below the ${MIN_CONTROLS_PER_ROUTE} floor. A route this bare almost certainly means ` +
        `the collector broke, not that the page genuinely has nothing to click.`,
    ).toBeGreaterThanOrEqual(MIN_CONTROLS_PER_ROUTE);

    for (const name of controlNames) {
      // Re-visit the route fresh before every control so a prior click's
      // navigation never leaks into the next control's assertions — the
      // must-have backstop truth that click order must not affect outcome.
      await page.goto(routePath, { waitUntil: "domcontentloaded" });

      const target = page
        .getByRole("button", { name, exact: true })
        .or(page.getByRole("link", { name, exact: true }))
        .first();

      // The fast "domcontentloaded" reset above can land before an
      // async-data-dependent control (e.g. the scenario builder's toolbar,
      // which waits on a scenario-detail fetch) has actually rendered.
      // isEnabled() below does not auto-retry the way expect() does, so wait
      // for the element to exist and be visible first (Rule 1 robustness fix,
      // discovered empirically) — bounded, not fatal if it never appears
      // (e.g. a control name collected on a previous page-state that no
      // longer renders identically after the reset).
      await target.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});

      if (denyList.includes(name)) {
        await expect(target, `deny-listed control "${name}" must remain visible`).toBeVisible();
        // Visible is the hard requirement (proves the control is genuinely
        // reachable, not hidden/removed). Enabled state is recorded but not
        // asserted: a deny-listed control can be legitimately disabled by the
        // app's own state (e.g. "Run Scenario" against a generator-based
        // fixture scenario with no populated visual-builder blocks, which
        // TimelineToolbar.tsx correctly disables via errorCount > 0) — that
        // is an even safer outcome for a control this task will never fire,
        // not a bug (Rule 1 fix, discovered empirically).
        const enabled = await target.isEnabled().catch(() => false);
        controls.push({ name, status: "verified_reachable_not_fired", enabled });
        continue;
      }

      const isEnabled = await target.isEnabled().catch(() => false);
      if (!isEnabled) {
        // A real, non-deny-listed control can be legitimately disabled by
        // ordinary page state (e.g. fleet-from-profile's "Apply to Builder"
        // before a CSV is loaded). Playwright's .click() times out rather
        // than no-opping on a disabled element — record and move on instead
        // of failing the whole spec on a non-bug (Rule 1 robustness fix).
        controls.push({ name, status: "skipped_disabled" });
        continue;
      }

      const pageErrors: string[] = [];
      const onPageError = (err: Error) => pageErrors.push(err.message);
      page.on("pageerror", onPageError);
      try {
        // force: true — some real, legitimate controls (e.g. the app shell's
        // "Skip to content" a11y skip-link, or CompareBar's "Clear selection"
        // action) are visually positioned via CSS in a way Playwright's
        // default actionability check (scroll-into-view + stability) cannot
        // resolve, causing an indefinite retry loop until the action
        // timeout — observed empirically on a real run, not per the plan's
        // literal text (Rule 1 auto-fix). The goal here is only to fire the
        // control's click handler and observe the outcome, not to simulate
        // realistic mouse movement, so bypassing the actionability wait is
        // safe — isEnabled() above already screens out truly disabled controls.
        await target.click({ force: true });
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        await expect(
          page.getByRole("heading", { name: NOT_FOUND_HEADING }),
          `clicking "${name}" must not dead-end at NotFound`,
        ).toHaveCount(0);
        expect(pageErrors, `clicking "${name}" must not throw`).toEqual([]);
      } finally {
        page.off("pageerror", onPageError);
      }
      controls.push({ name, status: "clicked_passed" });
    }

    // Nav items always use the same two-status vocabulary and are never
    // deny-listed — exercised last, each restored back to routePath
    // afterward so it never interferes with an in-page control's state.
    await page.goto(routePath, { waitUntil: "domcontentloaded" });
    for (const label of NAV_LABELS) {
      const link = page.getByRole("link", { name: label, exact: true });
      await expect(link, `nav item "${label}" must be visible`).toBeVisible();
      await link.click({ force: true });
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await expect(
        page.getByRole("heading", { name: NOT_FOUND_HEADING }),
        `nav item "${label}" must not dead-end at NotFound`,
      ).toHaveCount(0);
      controls.push({ name: label, status: "clicked_passed" });
      await page.goto(routePath, { waitUntil: "domcontentloaded" });
    }

    fs.mkdirSync(path.join(REPORT_DIR, "routes"), { recursive: true });
    fs.writeFileSync(
      path.join(REPORT_DIR, "routes", `${routeName}-controls.json`),
      JSON.stringify({ route: routePath, controls }, null, 2),
    );
  });
}

let scenarioId: string;
let runId: string;

test.beforeAll(async ({ request }) => {
  const ids = await getFixtureIds(request);
  scenarioId = ids.scenarioId;
  runId = ids.runId;
});

// Route list mirrors tests/audit/routes.spec.ts (as extended by 46-02) —
// all 11 authenticated routes, literal order from client/src/App.tsx:29-49.
// A route with zero primary controls beyond the 4 shared nav items still
// produces an empty (not missing) controls array in its report entry.
checkRouteControls("root", () => "/", () => STATIC_DENY_LIST);
checkRouteControls("dashboard-alias", () => "/dashboard", () => STATIC_DENY_LIST);
checkRouteControls("runs-compare", () => "/runs/compare", () => STATIC_DENY_LIST);
checkRouteControls(
  "run-detail",
  () => `/runs/${runId}`,
  () => [...STATIC_DENY_LIST, `Delete run ${runId}`],
);
checkRouteControls(
  "run-list",
  () => "/runs",
  () => [...STATIC_DENY_LIST, `Delete run ${runId}`],
);
checkRouteControls("scenarios-fleet-from-profile", () => "/scenarios/fleet-from-profile", () => STATIC_DENY_LIST);
checkRouteControls("scenarios-new", () => "/scenarios/new", () => STATIC_DENY_LIST);
checkRouteControls("scenario-edit", () => `/scenarios/${scenarioId}/edit`, () => STATIC_DENY_LIST);
checkRouteControls("scenario-detail", () => `/scenarios/${scenarioId}`, () => STATIC_DENY_LIST);
checkRouteControls("scenario-list", () => "/scenarios", () => STATIC_DENY_LIST);
checkRouteControls("audit-packs", () => "/audit-packs", () => STATIC_DENY_LIST);
