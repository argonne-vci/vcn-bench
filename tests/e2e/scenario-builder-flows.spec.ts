// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenario-builder-flows.spec.ts — the X1-X7 end-to-end flows from
 * design_handoff_v3/qa/checklist-scenario-builder.md, manually verified in
 * round 12 of the QA pass logged in
 * .planning/todos/pending/qa-scenario-builder-checklist.md. Each flow is its
 * own test (rather than one long session) so a failure in one doesn't hide
 * the others; `workers: 1` in playwright.e2e.config.ts keeps them from
 * racing the single-run guard (X4). Deliberately NOT `mode: "serial"` — these
 * tests are independent (each builds its own state), and serial mode skips
 * every remaining test the moment one fails, which hides unrelated failures.
 */
import { test, expect, type Page } from "@playwright/test";

/** React controlled inputs don't set the DOM `value` attribute, so an
 *  `input[value=...]` CSS selector never matches — grab the sole visible
 *  textbox instead (there's exactly one on screen while an inline editor is open). */
function activeInlineEditor(page: Page) {
  return page.getByRole("textbox").first();
}

/** "+ Charging session" / "+ Site limit" open a popover with their own Save
 *  button — clicking the toolbar button alone does not add the block. */
async function addViaToolbarPopover(page: Page, toolbarButtonName: string) {
  await page.getByRole("button", { name: toolbarButtonName }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

test("X1: Scenarios -> New scenario -> add a session and a limit -> Save -> Scenarios", async ({ page }) => {
  const name = `X1 Throwaway ${Date.now()}`;
  await page.goto("/scenarios");
  await page.getByRole("link", { name: "New scenario" }).click();
  await page.getByRole("button", { name: "Blank Scenario" }).click();

  await page.getByRole("heading", { level: 1 }).getByRole("button").click();
  const nameInput = activeInlineEditor(page);
  await nameInput.fill(name);
  await nameInput.press("Enter");

  // Nominal voltage is required before Save/Run unblock (round 9 finding).
  await page.getByRole("tab", { name: /^Fleet/ }).click();
  await page.locator("#prop-nominal-voltage").click();
  await page.getByRole("option", { name: "240 V" }).click();

  await addViaToolbarPopover(page, "+ Charging session");
  await page.getByRole("button", { name: "Close inspector" }).click();
  await addViaToolbarPopover(page, "+ Site limit");
  await page.getByRole("button", { name: "Close inspector" }).click();

  const kpi = page.getByTestId("builder-kpi-strip");
  const vcns = await kpi.getByText(/^\d+$/).first().innerText();

  await page.getByRole("button", { name: "Save Scenario" }).click();
  await expect(page.getByRole("button", { name: "Save Scenario" })).toBeEnabled();

  await page.goto("/scenarios");
  await page.getByRole("textbox", { name: "Search scenarios" }).fill(name);
  const row = page.locator(`a[href*="/scenarios/"]`, { hasText: name });
  await expect(row.first()).toBeVisible();
  // Same VCN count shown in the builder is reflected in My scenarios (SB100).
  await expect(page.getByRole("row", { name: new RegExp(name) })).toContainText(vcns);
});

test("X2: Scenarios -> a template card -> builder shows that template's title and KPIs", async ({ page }) => {
  await page.goto("/scenarios");
  const templateCard = page.getByRole("link", { name: "Demand Response Event", exact: true });
  await expect(templateCard).toBeVisible({ timeout: 15_000 });
  await templateCard.click();

  await expect(page).toHaveURL(/\/scenarios\/.+\/edit/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Demand Response Event");
  await expect(page.getByTestId("builder-kpi-strip").getByText("30", { exact: true })).toBeVisible();
});

test("X3: Scenario Detail -> Edit -> change VCN count -> Save -> Scenario Detail shows the new count", async ({ page, request }) => {
  const name = `X3 Throwaway ${Date.now()}`;
  const yamlContent = [
    "name: X3 fixture",
    'description: ""',
    "vcn_cohort:",
    "  count: 2",
    "  config:",
    '    load_type: "flexible"',
    "    max_power_kw: 50",
    "model:",
    "  nominal_voltage_v: 240",
    "timeline: []",
    "",
  ].join("\n");
  const createRes = await request.post("/api/scenarios/db", { data: { name, yamlContent } });
  expect(createRes.ok()).toBe(true);
  const { id } = (await createRes.json()) as { id: string };

  await page.goto(`/scenarios/${id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page).toHaveURL(`/scenarios/${id}/edit`);

  await page.getByRole("tab", { name: /^Fleet/ }).click();
  await page.locator("#prop-vcn-count").fill("7");
  await page.locator("#prop-vcn-count").blur();
  await page.getByRole("button", { name: "Save Scenario" }).click();

  await page.goto(`/scenarios/${id}`);
  await expect(page.getByTestId("builder-kpi-strip").or(page.getByText("VCNs")).first()).toBeVisible();
  await expect(page.getByText("7", { exact: true }).first()).toBeVisible();

  await request.delete(`/api/scenarios/db/${id}`);
});

test("X4: Builder -> Run scenario (no errors) -> Live, then cancel the throwaway run", async ({ page, request }) => {
  await page.goto("/scenarios/new");
  await page.getByRole("button", { name: "Blank Scenario" }).click();
  await page.getByRole("tab", { name: /^Fleet/ }).click();
  await page.locator("#prop-nominal-voltage").click();
  await page.getByRole("option", { name: "240 V" }).click();

  await page.getByRole("button", { name: "Run scenario" }).click();
  const runDialog = page.getByRole("dialog", { name: "Run Scenario" });
  await expect(runDialog).toBeVisible();

  const [runResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/runs") && r.request().method() === "POST"),
    runDialog.getByRole("button", { name: "Run", exact: true }).click(),
  ]);
  expect(runResponse.ok()).toBe(true);
  const { runId } = (await runResponse.json()) as { runId: string };

  await expect(page).toHaveURL("/");

  await request.post(`/api/runs/${runId}/cancel`).catch(() => {
    // Already terminal by the time we get here — fine, nothing to cancel.
  });
});

test("X5: Builder -> Export YAML -> Download -> Import YAML with that file -> scenario is unchanged", async ({ page }) => {
  await page.goto("/scenarios/new");
  await page.getByRole("button", { name: "Blank Scenario" }).click();
  await page.getByRole("heading", { level: 1 }).getByRole("button").click();
  const nameInput = activeInlineEditor(page);
  await nameInput.fill("X5 Export Roundtrip");
  await nameInput.press("Enter");

  await page.getByRole("button", { name: "Export YAML" }).click();
  const exportDialog = page.getByRole("dialog", { name: "Export YAML" });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    exportDialog.getByRole("button", { name: "Download" }).click(),
  ]);
  const filePath = await download.path();
  expect(filePath).not.toBeNull();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Import YAML" }).click();
  const importDialog = page.getByRole("dialog", { name: "Import YAML Scenario" });
  // "Choose YAML File" is a styled button wrapping a hidden <input type="file">
  // — setInputFiles must target the real input, not the button.
  await importDialog.locator('input[type="file"]').setInputFiles(filePath as string);
  await importDialog.getByRole("button", { name: "Import" }).click();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("X5 Export Roundtrip");
});

test("X6: leaving an unsaved edit via in-app nav asks first; Cancel keeps the edit, Leave discards it", async ({ page }) => {
  await page.goto("/scenarios/new");
  await page.getByRole("button", { name: "Blank Scenario" }).click();
  await page.getByRole("tab", { name: /^Fleet/ }).click();
  await page.locator("#prop-vcn-count").fill("9");
  await page.locator("#prop-vcn-count").blur();
  await expect(page.getByTestId("builder-kpi-strip").getByText("9", { exact: true })).toBeVisible();

  // Cancel: the confirm dialog is dismissed, nav does not happen, the edit survives.
  page.once("dialog", (d) => d.dismiss());
  await page.getByRole("link", { name: "Scenarios" }).first().click();
  await expect(page).toHaveURL(/\/scenarios\/new$/);
  await expect(page.getByTestId("builder-kpi-strip").getByText("9", { exact: true })).toBeVisible();

  // Leave: accepting the dialog lets the nav proceed (edit is discarded, unsaved).
  page.once("dialog", (d) => d.accept());
  await page.getByRole("link", { name: "Scenarios" }).first().click();
  await expect(page).toHaveURL("/scenarios");
});

test("X6b: no unsaved edits -> in-app nav proceeds with no dialog", async ({ page }) => {
  await page.goto("/scenarios/new");
  await page.getByRole("button", { name: "Blank Scenario" }).click();

  let dialogFired = false;
  page.on("dialog", (d) => {
    dialogFired = true;
    d.dismiss();
  });
  await page.getByRole("link", { name: "Scenarios" }).first().click();
  await expect(page).toHaveURL("/scenarios");
  expect(dialogFired).toBe(false);
});

test("X7: Browser Back and Forward restore the right page through Scenarios -> Scenario Detail -> Edit", async ({ page, request }) => {
  const name = `X7 Throwaway ${Date.now()}`;
  const yamlContent = [
    "name: X7 fixture",
    'description: ""',
    "vcn_cohort:",
    "  count: 1",
    "  config:",
    '    load_type: "flexible"',
    "    max_power_kw: 50",
    "model:",
    "  nominal_voltage_v: 240",
    "timeline: []",
    "",
  ].join("\n");
  const createRes = await request.post("/api/scenarios/db", { data: { name, yamlContent } });
  const { id } = (await createRes.json()) as { id: string };

  await page.goto("/scenarios");
  await page.goto(`/scenarios/${id}`);
  await page.getByRole("link", { name: "Edit" }).click();
  await expect(page).toHaveURL(`/scenarios/${id}/edit`);

  await page.goBack();
  await expect(page).toHaveURL(`/scenarios/${id}`);
  await page.goBack();
  await expect(page).toHaveURL("/scenarios");

  await page.goForward();
  await expect(page).toHaveURL(`/scenarios/${id}`);
  await page.goForward();
  await expect(page).toHaveURL(`/scenarios/${id}/edit`);

  await request.delete(`/api/scenarios/db/${id}`);
});
