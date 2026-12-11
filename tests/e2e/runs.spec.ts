// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * runs.spec.ts — Runs list checks from qa/qa-five-screens.md's checklist (G1/G8,
 * R1, R43/T3, R75-R82, R82). Reproduces the manual QA pass's Runs findings so the
 * fixes in app-shell.tsx, useViewportWidth.ts and run-list.tsx stay fixed.
 *
 * Deletion checks run against this suite's own throwaway runs only (created fresh
 * per test via the API), never the shared setup fixtures other specs depend on.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures } from "./load-fixtures";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

test.describe("Runs list", () => {
  test("G8/R1: exactly one real h1, text 'Runs' at 28px", async ({ page }) => {
    await page.goto("/runs");
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveText("Runs");
    await expect(h1).toHaveCSS("font-size", "28px");
  });

  test("G1: app frame background is #101010", async ({ page }) => {
    await page.goto("/runs");
    const frame = page.locator(".flex.h-screen").first();
    await expect(frame).toHaveCSS("background-color", "rgb(16, 16, 16)");
  });

  test("R43/T3: table stacks below 760px (NARROW_BELOW), is a real table at or above it", async ({ page }) => {
    // NARROW_BELOW = 760 (client/src/hooks/useViewportWidth.ts:26), restored by
    // commit 00f9c879 after the 640px consolidation (118f1adf) was reverted.
    await page.goto("/runs");

    await page.setViewportSize({ width: 770, height: 900 });
    await expect(page.locator("table")).toBeVisible();

    await page.setViewportSize({ width: 759, height: 900 });
    await expect(page.locator("table")).toHaveCount(0);

    await page.setViewportSize({ width: 639, height: 900 });
    await expect(page.locator("table")).toHaveCount(0);
  });

  test("G10/RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/runs");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Runs");
    });
  });

  test("R82/G28: a deleted run's URL shows not-found with a working link back", async ({ page, request }) => {
    const { scenarioAId } = loadFixtures();
    const runRes = await request.post("/api/runs", { data: { scenarioId: scenarioAId } });
    const { runId } = (await runRes.json()) as { runId: string };
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const r = await request.get(`/api/runs/${runId}`);
      const status = (await r.json()).status;
      if (status === "completed" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const del = await request.delete(`/api/runs/${runId}`);
    expect(del.ok(), `delete status: ${del.status()} ${await del.text()}`).toBe(true);

    await page.goto(`/runs/${runId}`);
    await expect(page.getByText(/not found|failed to load/i)).toBeVisible();
    // Accessible name is "Back to run history" (aria-label); visible text is
    // "Back to runs" — match the former since getByRole queries the a11y name.
    await expect(page.getByRole("button", { name: /back to run/i })).toBeVisible();
  });

  test("R75-R77: bulk delete on throwaway rows updates counts and hides the selection bar", async ({
    page,
    request,
  }) => {
    const { scenarioAId } = loadFixtures();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const runRes = await request.post("/api/runs", { data: { scenarioId: scenarioAId } });
      const { runId } = (await runRes.json()) as { runId: string };
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const r = await request.get(`/api/runs/${runId}`);
        const status = (await r.json()).status;
        if (status === "completed" || status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      ids.push(runId);
    }

    await page.goto("/runs");
    // Wait for real data, not the momentary "Showing 0 of 0 runs" loading
    // state the footer also matches structurally — one of the two rows this
    // test is about to select is a reliable signal the fetch has resolved.
    await page.getByRole("checkbox", { name: `Select run ${ids[0]}` }).waitFor();
    const before = await page.getByText(/Showing \d+ of \d+ runs/).textContent();
    const beforeTotal = Number(/of (\d+) runs/.exec(before ?? "")?.[1] ?? "0");

    for (const id of ids) {
      await page.getByRole("checkbox", { name: `Select run ${id}` }).check();
    }
    await expect(page.getByText("2 selected")).toBeVisible();

    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("heading", { name: "Delete 2 runs?" })).toBeVisible();
    await expect(page.getByText(/cannot be undone/i)).toBeVisible();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();

    await expect(page.getByText(`Showing ${beforeTotal - 2} of ${beforeTotal - 2} runs`)).toBeVisible();
    await expect(page.getByText("selected")).toHaveCount(0);
  });
});
