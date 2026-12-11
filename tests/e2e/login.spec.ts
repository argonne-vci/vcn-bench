// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * login.spec.ts — RESP-01 coverage for Login (signed out), Phase 52 Plan 02.
 * Login renders outside the authenticated app shell, so this suite opts out
 * of the e2e project's default storageState (playwright/.auth/e2e-user.json)
 * rather than redirecting into an authenticated session.
 */
import { test, expect } from "@playwright/test";
import {
  expectNoSidewaysScrollAtEveryBand,
  measureSidewaysOverflow,
} from "../shared/no-sideways-scroll";

test.use({ storageState: { cookies: [], origins: [] } });

test.describe("Login — RESP-01", () => {
  test("RESP-01: no sideways scroll at 390/768/1280 (signed out)", async ({ page }) => {
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/login");
      await expect(page).toHaveURL(/\/login$/);
      await expect(
        page.getByRole("heading", { level: 1, name: "Sign in" }),
      ).toBeVisible();
    });
  });

  test("RESP-01 guard: an over-wide element on the document is detected", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/login");
    await expect(
      page.getByRole("heading", { level: 1, name: "Sign in" }),
    ).toBeVisible();

    // Login has no #main-content (it renders outside the app shell), so this
    // proves the document arm of the helper: documentElement-only is exactly
    // what tests/e2e/runs.spec.ts:41-47 already checks — this test shows the
    // helper's document assertion can genuinely fail, not just pass by luck.
    await page.evaluate(() => {
      const el = document.createElement("div");
      el.style.width = "2000px";
      el.style.height = "10px";
      el.style.display = "block";
      document.body.appendChild(el);
    });

    const overflow = await measureSidewaysOverflow(page);
    expect(overflow.document.scrollWidth).toBeGreaterThan(overflow.document.clientWidth);
  });
});
