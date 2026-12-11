// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect } from "@playwright/test";

// Permanent regression guard for UIAUD-04, matching detection-canary.spec.ts's
// treatment of UIAUD-02: "zero broken buttons found" is ambiguous-green — it
// reads the same whether nav-controls.spec.ts is working or blind. This
// canary is self-contained (plants its own fake broken control, cleans up
// automatically since it only lives in this page instance) and exercises the
// exact two assertions nav-controls.spec.ts relies on:
//   1. a genuine dead-end route renders the NotFound heading
//   2. a control wired to throw on click is captured via pageerror
// Never touches client/src/, server/, shared/, or migrations/.
test("nav-controls canary: dead-end and click-throw detection both work", async ({ page }) => {
  await page.goto("/this-route-does-not-exist-canary-probe", { waitUntil: "domcontentloaded" });
  // Auto-retrying assertion (matches nav-controls.spec.ts's own pattern) —
  // a one-shot .count() raced the SPA router's render and flaked when this
  // canary ran after other tests had already warmed up the page (found by
  // running the full suite, not just this file in isolation).
  //
  // Hypothesis tested and REJECTED 2026-09-28: reverting to the one-shot
  // .count() and re-running the full suite AFTER the CSP connect-src fix
  // (3a4bb3a) still flaked identically (Received: 0, Expected: >0) — see
  // deferred-items.md #5. The CSP console-error flood was not the cause.
  // The underlying race is real and still unexplained; do not remove this
  // retry again without a genuine root cause in hand.
  await expect(
    page.getByRole("heading", { name: "404 Page Not Found" }),
    "a genuine dead-end route must render the NotFound heading",
  ).toBeVisible();

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    const btn = document.createElement("button");
    btn.setAttribute("data-testid", "canary-fake-broken-control");
    btn.textContent = "canary probe";
    // Explicit position/size — an appended-but-unstyled element can end up
    // zero-size or off-screen depending on the app shell's layout, which
    // fails Playwright's actionability check even with force:true (the same
    // pitfall nav-controls.spec.ts itself documents for two real controls).
    Object.assign(btn.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "100px",
      height: "40px",
      zIndex: "999999",
    });
    btn.addEventListener("click", () => {
      throw new Error("canary-fake-broken-control-threw");
    });
    document.body.appendChild(btn);
  });

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.getByTestId("canary-fake-broken-control").click({ force: true });
  await page.waitForTimeout(200);

  expect(pageErrors, "a control wired to throw on click must be captured").toContain(
    "canary-fake-broken-control-threw",
  );
});
