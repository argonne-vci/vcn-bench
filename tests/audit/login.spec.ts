// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import path from "node:path";
import { findExpectedEntry, genericLoadFailureMessage } from "./expected-failures";

// Forces a genuinely anonymous context for this one spec, overriding the
// "chromium" project's default storageState (playwright/.auth/audit-user.json)
// regardless of dependencies: ["setup"] having already run — otherwise
// LoginPage's auth.user redirect (client/src/pages/login.tsx:151-157) bounces
// this test straight to "/" before a screenshot can be taken (46-RESEARCH.md
// Pitfall 1).
test.use({ storageState: { cookies: [], origins: [] } });

const REPORT_DIR = process.env.AUDIT_REPORT_DIR!;

/**
 * Duplicated from tests/audit/routes.spec.ts's checkRoute() rather than
 * imported (executor's choice, per 46-RESEARCH.md's Don't Hand-Roll table):
 * that helper isn't exported, and this file's whole reason to exist is
 * running with a DIFFERENT storageState than every other spec in this
 * project — importing from routes.spec.ts would risk quietly pulling in
 * assumptions tied to the authenticated "chromium" project wiring.
 */
function checkRoute(routePath: string, name: string) {
  test(`route: ${routePath}`, async ({ page }) => {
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
      // (deferred-items.md #1, #4; this route is where #4 was discovered).
      // Anything else at >=400 still fails.
      if (res.status() < 400) return;
      const expected = findExpectedEntry(res.url(), res.status());
      if (expected) {
        expectedFailures.push({ url: res.url(), status: res.status(), reason: expected.reason });
      } else {
        failedRequests.push({ url: res.url(), status: res.status() });
      }
    });

    const response = await page.goto(routePath, { waitUntil: "networkidle" });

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
          route: routePath,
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
    // NOTE: a known, pre-existing app defect (client/index.html:15-16's
    // Google Fonts preconnect hints, blocked by server/index.ts:214-215's CSP
    // connect-src) logs a console.error on EVERY page load, including this
    // one — see .planning/phases/46-automated-web-app-audit/deferred-items.md
    // §2. That one is deliberately left un-relaxed (still fails) so the
    // report names it precisely — only the two EXACT (pathname, status) pairs
    // in expected-failures.ts (deferred-items.md #1, #4) are excused above;
    // everything else, including this CSP entry, is still recorded here,
    // never silently swallowed.
    expect(consoleErrors, "console.error calls").toEqual([]);
    expect(pageErrors, "uncaught exceptions").toEqual([]);
    expect(failedRequests, "failed/4xx/5xx requests").toEqual([]);
  });
}

checkRoute("/login", "login");
