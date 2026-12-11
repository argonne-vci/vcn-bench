// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * fleet-from-profile.spec.ts — RESP-01 coverage for Fleet-from-Profile, Phase
 * 52 Plan 02, plus the helper's #main-content guard self-test. This screen
 * renders inside the authenticated app shell, so it reuses the e2e project's
 * default storageState (playwright/.auth/e2e-user.json) rather than opting
 * out like login.spec.ts.
 */
import { test, expect } from "@playwright/test";
import {
  expectNoSidewaysScrollAtEveryBand,
  measureSidewaysOverflow,
} from "../shared/no-sideways-scroll";

test.describe("Fleet-from-Profile — RESP-01", () => {
  test("RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({
    page,
  }) => {
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/scenarios/fleet-from-profile");
      await expect(
        page.getByRole("heading", { level: 1, name: "Generate Fleet from Load Profile" }),
      ).toBeVisible();
    });
  });

  test("RESP-01 guard: overflow inside #main-content is detected even though the document does not widen", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/scenarios/fleet-from-profile");
    await expect(
      page.getByRole("heading", { level: 1, name: "Generate Fleet from Load Profile" }),
    ).toBeVisible();

    await page.evaluate(() => {
      const main = document.getElementById("main-content");
      if (!main) {
        throw new Error("expected #main-content to exist on an authenticated route");
      }
      const el = document.createElement("div");
      el.style.width = "2000px";
      el.style.height = "10px";
      el.style.display = "block";
      main.appendChild(el);
    });

    const overflow = await measureSidewaysOverflow(page);
    expect(overflow.main).not.toBeNull();
    expect(overflow.main!.scrollWidth).toBeGreaterThan(overflow.main!.clientWidth);
    // The evidence that a documentElement-only check (what every pre-Phase-52
    // spec used) would have missed this: the document itself never widens.
    expect(overflow.document.scrollWidth).toBeLessThanOrEqual(overflow.document.clientWidth);
  });
});
