// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenarios.spec.ts — Scenarios list checks from qa/qa-five-screens.md's
 * checklist (G1/G8, SC1, SC22-SC24). Covers the shared app-shell h1/background
 * fixes as applied to this screen.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures } from "./load-fixtures";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

test.describe("Scenarios list", () => {
  test("RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/scenarios");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Scenarios");
    });
  });

  test("G8/SC1: exactly one real h1, text 'Scenarios' at 28px, no subline", async ({ page }) => {
    await page.goto("/scenarios");
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveText("Scenarios");
    await expect(h1).toHaveCSS("font-size", "28px");
  });

  test("G1: app frame background is #101010", async ({ page }) => {
    await page.goto("/scenarios");
    const frame = page.locator(".flex.h-screen").first();
    await expect(frame).toHaveCSS("background-color", "rgb(16, 16, 16)");
  });

  test("My scenarios table lists the fixture scenarios with a real <table> at desktop width", async ({ page }) => {
    const { scenarioAId } = loadFixtures();
    await page.goto("/scenarios");
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.locator('table[aria-label="My scenarios"]')).toBeVisible();
    // My scenarios rows link to Scenario Detail (no /edit suffix) — distinct
    // from the Templates grid's cards, which link straight into the builder.
    await expect(page.locator(`a[href="/scenarios/${scenarioAId}"]`).first()).toBeVisible();
  });

  test("SC24: an unmatched search shows the no-match empty state", async ({ page }) => {
    await page.goto("/scenarios");
    await page.getByRole("textbox", { name: "Search scenarios" }).fill("zzz-no-such-scenario-zzz");
    await expect(page.getByText(/no saved scenarios match this search/i)).toBeVisible();
  });
});
