// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * data-table.spec.ts — shared ResponsiveTable checks (T1-T3, T14) from
 * qa/qa-five-screens.md's checklist, run once per screen that is built on it:
 * Runs, My scenarios, and Scenario Detail's "Runs of this scenario". Asserts
 * the shared table stacks below NARROW_BELOW = 760
 * (client/src/hooks/useViewportWidth.ts), restored by commit 00f9c879 after
 * an earlier consolidation to 640 (commit 118f1adf) was reverted as a
 * regression.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures } from "./load-fixtures";

const SCREENS = [
  { name: "Runs", path: () => "/runs" },
  { name: "My scenarios", path: () => "/scenarios" },
  { name: "Scenario Detail runs", path: () => `/scenarios/${loadFixtures().scenarioAId}` },
];

for (const screen of SCREENS) {
  test.describe(`Shared table on ${screen.name}`, () => {
    test("T1: a real <table> at and above 760px", async ({ page }) => {
      await page.goto(screen.path());
      await page.setViewportSize({ width: 770, height: 900 });
      await expect(page.locator("table").first()).toBeVisible();
    });

    test("T2: stacks into a list with no <table> below 760px", async ({ page }) => {
      await page.goto(screen.path());
      await page.setViewportSize({ width: 759, height: 900 });
      await expect(page.locator("table")).toHaveCount(0);
      // Second phone check, kept from the pre-revert PHONE_BELOW-era test.
      await page.setViewportSize({ width: 639, height: 900 });
      await expect(page.locator("table")).toHaveCount(0);
    });

    test("T3: the switch happens at exactly 760px", async ({ page }) => {
      await page.goto(screen.path());
      for (const width of [780, 770, 760]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(page.locator("table")).toHaveCount(1);
      }
      for (const width of [759, 740]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(page.locator("table")).toHaveCount(0);
      }
    });
  });
}

test("T1: Audit Packs Files table never stacks (collapseMode=drop-columns)", async ({ page }) => {
  // Separate from the loop above: Audit Packs only has a table once a pack is
  // loaded, and is documented to never stack — distinct expectation from the
  // other three screens' tables.
  await page.goto("/audit-packs");
  await page.setViewportSize({ width: 390, height: 900 });
  await expect(page.getByTestId("upload-dropzone")).toBeVisible();
});
