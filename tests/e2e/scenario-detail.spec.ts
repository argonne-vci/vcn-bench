// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenario-detail.spec.ts — Scenario Detail checks from qa/qa-five-screens.md's
 * checklist (G1/G8/G9, SD1, SD27, SD74/G28). Covers the shared h1/background
 * fixes plus the not-found path.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures } from "./load-fixtures";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

test.describe("Scenario Detail", () => {
  test("RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    const { scenarioAId } = loadFixtures();
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto(`/scenarios/${scenarioAId}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    });
  });

  test("G8/SD1: exactly one real h1 (the scenario name) at 28px, h2s beneath it", async ({ page }) => {
    const { scenarioAId } = loadFixtures();
    await page.goto(`/scenarios/${scenarioAId}`);

    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveText("e2e_fixture_scenario_a");
    await expect(h1).toHaveCSS("font-size", "28px");

    await expect(page.getByRole("heading", { level: 2, name: "Expected power" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Runs of this scenario" })).toBeVisible();
  });

  test("G1: app frame background is #101010", async ({ page }) => {
    const { scenarioAId } = loadFixtures();
    await page.goto(`/scenarios/${scenarioAId}`);
    const frame = page.locator(".flex.h-screen").first();
    await expect(frame).toHaveCSS("background-color", "rgb(16, 16, 16)");
  });

  test("Runs of this scenario lists the fixture runs", async ({ page }) => {
    const { scenarioAId, runA1, runA2 } = loadFixtures();
    await page.goto(`/scenarios/${scenarioAId}`);
    await expect(page.locator(`a[href="/runs/${runA1}"]`).first()).toBeVisible();
    await expect(page.locator(`a[href="/runs/${runA2}"]`).first()).toBeVisible();
  });

  test("SD74/G28: an unknown scenario ID shows not-found with a link back, exactly one h1", async ({ page }) => {
    await page.goto("/scenarios/does-not-exist-00000000");
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveText(/not found/i);
    await expect(page.getByRole("link", { name: /back to scenarios/i })).toBeVisible();
  });
});
