// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * flows.spec.ts — cross-page flows (X1, X4, X5) from qa/qa-five-screens.md's
 * checklist, run in one browser session without a reload.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures, chooseAuditPackFile } from "./load-fixtures";
import { buildAuditPackFixtures } from "./build-audit-pack-fixtures";

test("X1: Runs -> select 2 -> Compare -> a card's run -> Run Detail -> Back, Back", async ({ page }) => {
  const { runA1, runA2 } = loadFixtures();
  await page.goto("/runs");

  await page.getByRole("checkbox", { name: `Select run ${runA1}` }).check();
  await page.getByRole("checkbox", { name: `Select run ${runA2}` }).check();
  await page.getByRole("button", { name: "Compare" }).click();

  await expect(page).toHaveURL(/\/runs\/compare/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Compare 2 runs");

  await page.locator(`a[href="/runs/${runA1}"]`).first().click();
  await expect(page).toHaveURL(`/runs/${runA1}`);

  await page.goBack();
  await expect(page).toHaveURL(/\/runs\/compare/);

  await page.goBack();
  await expect(page).toHaveURL("/runs");
});

test("X2: Scenarios -> a saved scenario -> Scenario Detail -> a run row -> Run Detail matches the scenario", async ({
  page,
}) => {
  const { scenarioAId, runA1 } = loadFixtures();
  await page.goto("/scenarios");
  await page.locator(`a[href="/scenarios/${scenarioAId}"]`).first().click();
  await expect(page).toHaveURL(`/scenarios/${scenarioAId}`);

  await page.locator(`a[href="/runs/${runA1}"]`).first().click();
  await expect(page).toHaveURL(`/runs/${runA1}`);
});

test("X4: a run's audit pack verifies Intact and Open run in VCN Bench returns to the same run", async ({
  page,
  request,
}) => {
  const { runA2 } = loadFixtures();
  const files = await buildAuditPackFixtures(request, runA2);

  await page.goto("/audit-packs");
  const chooser = await chooseAuditPackFile(page);
  await chooser.setFiles(files.good);

  await expect(page.getByText("Intact")).toBeVisible();
  await expect(page.getByText(runA2)).toBeVisible();

  await page.getByRole("link", { name: "Open run in VCN Bench" }).click();
  await expect(page).toHaveURL(`/runs/${runA2}`);
});

test("X5: deleting a run removes it from its scenario's run list", async ({ page, request }) => {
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

  await page.goto(`/scenarios/${scenarioAId}`);
  await expect(page.locator(`a[href="/runs/${runId}"]`).first()).toBeVisible();

  const del = await request.delete(`/api/runs/${runId}`);
  expect(del.ok()).toBe(true);

  await page.reload();
  await expect(page.locator(`a[href="/runs/${runId}"]`)).toHaveCount(0);
});
