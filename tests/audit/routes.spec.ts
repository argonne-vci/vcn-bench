// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import path from "node:path";
import { findExpectedEntry, genericLoadFailureMessage } from "./expected-failures";

const REPORT_DIR = process.env.AUDIT_REPORT_DIR!;

// Escalated as a deliberate deviation (2026-09-28, overriding 46-02-PLAN.md's
// throwaway-then-delete Task 3 design — see 46-02-SUMMARY.md deviation log):
// the Google-Fonts CSP-block entry below does NOT fire deterministically.
// Measured directly: 0/3 isolated single-route test runs caught it, but 11/11
// routes caught it when run as part of one full sequential `npm run audit:web`
// invocation — order within the run does not matter, only whether the route
// ran standalone or as part of the full suite. This is written into every
// report directory, not just deferred-items.md, so a reader of the report
// itself sees the caveat: the ABSENCE of this specific consoleErrors /
// failedRequests entry on a route does not prove the underlying CSP defect is
// fixed — it may simply not have fired on this invocation.
fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(
  path.join(REPORT_DIR, "KNOWN-LIMITATIONS.md"),
  [
    "# Known limitations in this audit run",
    "",
    "- **Google Fonts CSP-block detection is non-deterministic.** The blocked",
    "  `fonts.googleapis.com` preconnect (a real, pre-existing app defect — see",
    "  deferred-items.md #2) reliably appears on every route when the full",
    "  route suite runs together, but never appeared in 3/3 isolated",
    "  single-route runs during investigation on 2026-09-28. A route report",
    "  with zero consoleErrors/failedRequests entries for this specific issue",
    "  does NOT prove the app defect is fixed on that route — it may just not",
    "  have fired this run. Treat only a run of the FULL suite as meaningful",
    "  evidence that this defect is (or isn't) present.",
    "",
    "- **This audit runs against the Vite DEV server, not a production build,",
    "  and that hides one real gap.** `server/index.ts:213` sets a different",
    "  Content-Security-Policy `script-src` depending on `NODE_ENV`:",
    "  `[\"'self'\", \"'unsafe-inline'\"]` in dev (Vite HMR needs it),",
    "  `[\"'self'\"]` in production. This audit always runs with `NODE_ENV`",
    "  unset, so it only ever exercises the looser dev policy. An inline",
    "  `<script>` added later would pass this audit under the dev CSP and then",
    "  be blocked for real users under the stricter production CSP. This is a",
    "  real blind spot, not a hypothetical one — this same audit already caught",
    "  a different CSP defect once (see deferred-items.md #2), so the checker",
    "  is proven to find real CSP problems and is specifically blind in the",
    "  one directive that differs between dev and production. No inline script",
    "  exists in the app today, so there is nothing currently failing.",
    "",
    "- **`server/static.ts:20-25` (the production `express.static` handler and",
    "  its SPA catch-all) is never executed by this audit.** In dev, Vite's own",
    "  middleware serves the app instead, so this code path has no coverage",
    "  here.",
    "",
  ].join("\n"),
);

// Written by tests/audit/auth.setup.ts (D-02) — the "setup" project's
// dependency guarantees it exists by the time an actual TEST BODY below
// runs. It must NOT be read at module scope: Playwright imports every
// matched spec file once up front, across ALL projects (including this
// "chromium" project), purely to build the full test list — this always
// happens before the "setup" project's tests have actually executed, even
// on a `--list`-only invocation with no server and no setup run at all. A
// module-scope read here always loses that race on a clean checkout with no
// pre-existing playwright/.auth/ directory (ENOENT), independent of
// dependencies: ["setup"], which only orders EXECUTION, not collection.
// Fix: resolve lazily, inside each test body, after setup has had the
// chance to run and write the file.
const FIXTURES_FILE = "playwright/.auth/fixtures.json";
let cachedFixtures: { scenarioId: string; runId: string } | undefined;
function getFixtures(): { scenarioId: string; runId: string } {
  if (!cachedFixtures) {
    cachedFixtures = JSON.parse(fs.readFileSync(FIXTURES_FILE, "utf8")) as {
      scenarioId: string;
      runId: string;
    };
  }
  return cachedFixtures;
}

export function checkRoute(routePath: string | (() => string), name: string) {
  // Rule 1 fix (discovered in 46-02): the test title must NOT embed
  // `routePath` when it contains a dynamic fixture id (runId/scenarioId).
  // Playwright imports this module once up front to LIST tests (reading
  // whatever playwright/.auth/fixtures.json happens to be on disk at that
  // moment — possibly stale, from a prior run), then re-imports it inside
  // each worker process to RUN tests, by which point the "setup" project has
  // already overwritten fixtures.json with brand-new ids. A title built from
  // `routePath` would differ between those two imports for every dynamic
  // route, and Playwright throws "Test not found in the worker process" when
  // the title it discovers at run time doesn't match what it listed. `name`
  // is a fixed, caller-supplied string — safe to put in the title because it
  // never depends on fixtures.json.
  test(`route: ${name}`, async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: Array<{ url: string; status?: number; reason?: string }> = [];
    const expectedFailures: Array<{ url: string; status: number; reason: string }> = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("requestfailed", (req) => {
      failedRequests.push({ url: req.url(), reason: req.failure()?.errorText });
    });
    page.on("response", (res) => {
      // UIAUD-02 boundary: >= 400 fails; 399 (and below) does not — except the
      // two explicitly named, by-design endpoints in expected-failures.ts
      // (deferred-items.md #1, #4). Anything else at >=400, including a
      // DIFFERENT status on one of those same two paths, still fails.
      if (res.status() < 400) return;
      const expected = findExpectedEntry(res.url(), res.status());
      if (expected) {
        expectedFailures.push({ url: res.url(), status: res.status(), reason: expected.reason });
      } else {
        failedRequests.push({ url: res.url(), status: res.status() });
      }
    });

    const resolvedRoute = typeof routePath === "function" ? routePath() : routePath;
    const response = await page.goto(resolvedRoute, { waitUntil: "networkidle" });

    // The browser also logs a generic console.error for each failed resource
    // load, independent of the response listener above — remove exactly one
    // matching occurrence per expected failure, not a blanket status match.
    for (const entry of expectedFailures) {
      const allowlisted = findExpectedEntry(entry.url, entry.status)!;
      const idx = consoleErrors.indexOf(genericLoadFailureMessage(allowlisted));
      if (idx !== -1) consoleErrors.splice(idx, 1);
    }

    const screenshotPath = path.join(REPORT_DIR, "screenshots", `${name}.png`);
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });

    // Do not snapshot the raw violations array (fragile per official docs) —
    // map to the smaller {rule, impact, help, elements} shape.
    const axeResults = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();

    const violations = axeResults.violations.map((v) => ({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      elements: v.nodes.map((n) => ({ target: n.target, html: n.html })),
    }));

    fs.mkdirSync(path.join(REPORT_DIR, "routes"), { recursive: true });
    fs.writeFileSync(
      path.join(REPORT_DIR, "routes", `${name}.json`),
      JSON.stringify(
        {
          route: resolvedRoute,
          httpStatus: response?.status(),
          consoleErrors,
          pageErrors,
          failedRequests,
          expectedFailures,
          violations,
        },
        null,
        2,
      ),
    );

    // These three propagate any real failure straight to Playwright's exit
    // code — no error-recovery construct may wrap these (UIAUD-02, T-46-04).
    expect(consoleErrors, "console.error calls").toEqual([]);
    expect(pageErrors, "uncaught exceptions").toEqual([]);
    expect(failedRequests, "failed/4xx/5xx requests").toEqual([]);
  });
}

// Order matches client/src/App.tsx:30-49 literally — wouter uses first-match
// routing, so /runs/compare must be checked before /runs/:id-style routes
// and /scenarios/fleet-from-profile before /scenarios/:id-style routes
// (46-RESEARCH.md, 46-PATTERNS.md).
checkRoute("/", "root");
checkRoute("/dashboard", "dashboard-alias");
// Visited bare with no query params — a blank/empty-state render is valid,
// not a failure; only the shared console/pageerror/network/axe checks apply
// (46-RESEARCH.md Open Question 1, RESOLVED).
checkRoute("/runs/compare", "runs-compare");
checkRoute(() => `/runs/${getFixtures().runId}`, "run-detail");
checkRoute("/runs", "run-list");
checkRoute("/scenarios/fleet-from-profile", "scenarios-fleet-from-profile");
checkRoute("/scenarios/new", "scenarios-new");
checkRoute(() => `/scenarios/${getFixtures().scenarioId}/edit`, "scenario-edit");
checkRoute(() => `/scenarios/${getFixtures().scenarioId}`, "scenario-detail");
checkRoute("/scenarios", "scenario-list");
checkRoute("/audit-packs", "audit-packs");
