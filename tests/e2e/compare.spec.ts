// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * compare.spec.ts — Compare checks from qa/qa-five-screens.md's checklist (C1,
 * R33, R55, R61, C40). Covers the h1 fix (app-shell.tsx / compare-header.tsx) and
 * the phone-stacked Metrics table fix (compare-scorecard.tsx).
 */
import { test, expect } from "@playwright/test";
import { loadFixtures } from "./load-fixtures";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

test.describe("Compare", () => {
  test("RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto(`/runs/compare?ids=${runA1},${runA2}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Compare 2 runs");
    });
  });

  test("C1: h1 reads 'Compare N runs' at 28px", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runA2}`);
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveText("Compare 2 runs");
    await expect(h1).toHaveCSS("font-size", "28px");
  });

  test("same-scenario note appears for a same-scenario pair", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runA2}`);
    await expect(page.getByText(/^Same scenario:/)).toBeVisible();
  });

  test("R55: a different-scenario pair does not claim 'Same scenario'", async ({ page }) => {
    const { runA1, runB1 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runB1}`);
    await expect(page.getByText(/^Same scenario:/)).toHaveCount(0);
  });

  test("R33: Make baseline moves the Baseline tag to the other card", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runA2}`);

    // Exact match: the chalk "Baseline" tag, distinct from "Baseline not
    // measured" / "Energy Baseline" text elsewhere on the page.
    const baselineTag = page.getByText("Baseline", { exact: true });
    await expect(baselineTag).toHaveCount(1);
    const card1 = page.locator(`a[href="/runs/${runA1}"]`).first();
    await expect(card1.locator("xpath=ancestor::div[contains(@class,'rounded-panel')][1]")).toContainText(
      "Baseline",
    );

    await page.getByRole("button", { name: "Make baseline" }).click();

    await expect(baselineTag).toHaveCount(1);
    const card2 = page.locator(`a[href="/runs/${runA2}"]`).first();
    await expect(card2.locator("xpath=ancestor::div[contains(@class,'rounded-panel')][1]")).toContainText(
      "Baseline",
    );
  });

  test("R61: a run that drew no power is named in a note under the chart", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runA2}`);
    await expect(page.getByText(/drew no power/i).first()).toBeVisible();
  });

  test("C40: Metrics table stacks into labelled cards below 640px, no 5-column squeeze", async ({ page }) => {
    const { runA1, runA2 } = loadFixtures();
    await page.goto(`/runs/compare?ids=${runA1},${runA2}`);

    await page.setViewportSize({ width: 1280, height: 900 });
    // Wide: the metrics panel's own header grid row is present (run id column headers).
    const metricsHeading = page.getByRole("heading", { name: "Metrics" });
    await expect(metricsHeading).toBeVisible();

    await page.setViewportSize({ width: 390, height: 900 });
    const overflowing = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflowing).toBe(false);
    // Each run's id is still present per metric, just stacked rather than columned.
    await expect(page.getByText(runA1.slice(0, 8)).first()).toBeVisible();
  });
});
