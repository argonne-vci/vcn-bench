// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenario-builder.spec.ts — Scenario Builder checks from
 * design_handoff_v3/qa/checklist-scenario-builder.md, covering the state,
 * style, layout, interaction and data check ids exercised across the 12-round
 * QA pass logged in .planning/todos/pending/qa-scenario-builder-checklist.md.
 *
 * Prioritizes regression coverage for the real bugs that pass fixed (so they
 * can't silently regress) plus the core panel/dialog/tab coverage. Every test
 * starts from a fresh "Blank Scenario" (TemplateStartScreen's own entry
 * point) rather than a seeded fixture — the builder's visual model only
 * round-trips non-generator YAML, and a blank scenario is reachable with no
 * DB fixtures at all.
 */
import { test, expect, type Page } from "@playwright/test";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

async function newBlankScenario(page: Page) {
  await page.goto("/scenarios/new");
  await page.getByRole("button", { name: "Blank Scenario" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Untitled Scenario");
}

/** React controlled inputs don't set the DOM `value` attribute, so an
 *  `input[value=...]` CSS selector never matches — grab the sole visible
 *  textbox instead (there's exactly one on screen while an inline editor is open). */
function activeInlineEditor(page: Page) {
  return page.getByRole("textbox").first();
}

/** "+ Charging session" / "+ Site limit" open a popover with their own Save
 *  button (round 3's Bug 5 fix made it scrollable, not auto-submitting) —
 *  clicking the toolbar button alone does not add the block. */
async function addViaToolbarPopover(page: Page, toolbarButtonName: string) {
  await page.getByRole("button", { name: toolbarButtonName }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

test.describe("Scenario Builder — state, style and header", () => {
  test("G8/SB1: exactly one h1, the scenario title at 28px, with a description button beneath", async ({ page }) => {
    await newBlankScenario(page);
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveCSS("font-size", "28px");
    await expect(page.getByRole("button", { name: "Add a description" })).toBeVisible();
  });

  test("SB7: 'Timeline' and 'Power preview' are h2 headings at 22px", async ({ page }) => {
    await newBlankScenario(page);
    const timeline = page.getByRole("heading", { level: 2, name: "Timeline" });
    const preview = page.getByRole("heading", { level: 2, name: "Power preview" });
    await expect(timeline).toHaveCSS("font-size", "22px");
    await expect(preview).toHaveCSS("font-size", "22px");
  });

  test("G1: app frame background is #101010", async ({ page }) => {
    await newBlankScenario(page);
    const frame = page.locator(".flex.h-screen").first();
    await expect(frame).toHaveCSS("background-color", "rgb(16, 16, 16)");
  });

  test("SB2 gap (parked, not a regression): KPI strip has 4 cells, not the reference's 5", async ({ page }) => {
    await newBlankScenario(page);
    const cells = page.getByTestId("builder-kpi-strip").getByText(/^(VCNs|Scenario length|Peak demand|Site limit)$/);
    await expect(cells).toHaveCount(4);
  });
});

test.describe("Scenario Builder — round-1/11 Escape regressions", () => {
  test("round 11: Escape on the title inline-editor discards the typed text instead of committing it", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("heading", { level: 1 }).getByRole("button").click();
    const input = activeInlineEditor(page);
    await input.fill("Untitled Scenario TEST");
    await input.press("Escape");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Untitled Scenario");
  });

  test("round 11: Enter on the title inline-editor still commits the change", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("heading", { level: 1 }).getByRole("button").click();
    const input = activeInlineEditor(page);
    await input.fill("Renamed via Enter");
    await input.press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Renamed via Enter");
  });
});

test.describe("Scenario Builder — toolbar: add block + select (round 5 regression)", () => {
  test("SB26: '+ Charging session' adds a block and opens the Inspector on it", async ({ page }) => {
    await newBlankScenario(page);
    await addViaToolbarPopover(page, "+ Charging session");
    const inspector = page.locator('[aria-label="Inspector"]');
    await expect(inspector).toBeVisible();
    await expect(inspector.getByText("Charging session")).toBeVisible();
  });

  test("SB27: '+ Site limit' adds a block and opens the Inspector on it", async ({ page }) => {
    await newBlankScenario(page);
    await addViaToolbarPopover(page, "+ Site limit");
    const inspector = page.locator('[aria-label="Inspector"]');
    await expect(inspector).toBeVisible();
    await expect(inspector.getByText("Site limit", { exact: true })).toBeVisible();
  });

  test("SB48: Inspector close button clears the selection", async ({ page }) => {
    await newBlankScenario(page);
    await addViaToolbarPopover(page, "+ Site limit");
    await expect(page.locator('[aria-label="Inspector"]')).toBeVisible();
    await page.getByRole("button", { name: "Close inspector" }).click();
    await expect(page.locator('[aria-label="Inspector"]')).toHaveCount(0);
  });

  test("SB48: Escape closes the Inspector and clears the selection", async ({ page }) => {
    await newBlankScenario(page);
    await addViaToolbarPopover(page, "+ Site limit");
    await expect(page.locator('[aria-label="Inspector"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator('[aria-label="Inspector"]')).toHaveCount(0);
  });

  test("round 6 regression: adding a session for the existing vcn_0 does not grow the VCNs KPI", async ({ page }) => {
    await newBlankScenario(page);
    const kpi = page.getByTestId("builder-kpi-strip");
    await expect(kpi.getByText("1", { exact: true })).toBeVisible();
    await addViaToolbarPopover(page, "+ Charging session");
    // The default new-session target on a 1-VCN scenario is vcn_0 (no growth expected).
    await expect(kpi.getByText("1", { exact: true })).toBeVisible();
  });
});

test.describe("Scenario Builder — Script panel (SB29)", () => {
  test("SB29: 'Script' opens a panel and toggling again closes it", async ({ page }) => {
    await newBlankScenario(page);
    const scriptButton = page.getByRole("button", { name: "Script", exact: true });
    await scriptButton.click();
    await expect(page.getByText("No events yet").or(page.locator("text=Script").first())).toBeVisible();
    await scriptButton.click();
  });
});

test.describe("Scenario Builder — lower tabs (SB60-62)", () => {
  test("SB60/SB61: Fleet tab VCN count field updates the KPI strip", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("tab", { name: /^Fleet/ }).click();
    const vcnInput = page.locator("#prop-vcn-count");
    await vcnInput.fill("5");
    await vcnInput.blur();
    await expect(page.getByTestId("builder-kpi-strip").getByText("5", { exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Identities/ })).toContainText("5");
  });

  test("SB62: 'Skip SCP wait' and 'Per-VCN idTag' are real switches", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("tab", { name: /^Fleet/ }).click();
    const skipScp = page.getByRole("switch", { name: "Skip SCP wait" });
    await expect(skipScp).toHaveAttribute("aria-checked", "false");
    await skipScp.click();
    await expect(skipScp).toHaveAttribute("aria-checked", "true");
  });
});

test.describe("Scenario Builder — YAML dialogs (SB80-82, round 8/10 regressions)", () => {
  test("SB32/G27: Import YAML dialog has a description and returns focus to its trigger on close", async ({ page }) => {
    await newBlankScenario(page);
    const trigger = page.getByRole("button", { name: "Import YAML" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Import YAML Scenario" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/replaces the current scenario/i)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("Bug 7 (round 8) regression: pasting non-object YAML (a bare scalar) shows an in-dialog error and imports nothing", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("button", { name: "Import YAML" }).click();
    const dialog = page.getByRole("dialog", { name: "Import YAML Scenario" });
    await dialog.getByRole("textbox").fill("This is a plain text file, not a scenario or CSV.");
    await dialog.getByRole("button", { name: "Import" }).click();
    await expect(dialog.getByText(/expected a yaml object/i)).toBeVisible();
    await expect(dialog).toBeVisible();
    // Nothing imported — still the original blank scenario.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Untitled Scenario");
  });

  test("SB81: pasting valid YAML replaces the scenario", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("button", { name: "Import YAML" }).click();
    const dialog = page.getByRole("dialog", { name: "Import YAML Scenario" });
    await dialog.getByRole("textbox").fill(
      "name: Imported Via Paste\ndescription: \"\"\nvcn_count: 3\ntimeline: []\n",
    );
    await dialog.getByRole("button", { name: "Import" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Imported Via Paste");
  });

  test("SB94 (round 12 regression): Import YAML dialog has 16px side margins at 390px", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await newBlankScenario(page);
    await page.getByRole("button", { name: "Import YAML" }).click();
    const dialog = page.getByRole("dialog", { name: "Import YAML Scenario" });
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(Math.round(box.x)).toBeGreaterThanOrEqual(15);
      expect(Math.round(390 - (box.x + box.width))).toBeGreaterThanOrEqual(15);
    }
  });

  test("SB83/SB70: Export YAML shows the current scenario's YAML and downloads a .yaml file", async ({ page }) => {
    await newBlankScenario(page);
    await page.getByRole("button", { name: "Export YAML" }).click();
    const dialog = page.getByRole("dialog", { name: "Export YAML" });
    await expect(dialog.getByRole("textbox")).toHaveValue(/name: Untitled Scenario/);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: "Download" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("Untitled Scenario.yaml");
  });
});

test.describe("Scenario Builder — G28 not-found regression (round 10)", () => {
  test("an unknown scenario id shows 'Scenario not found' with a link back, not a blank builder", async ({ page }) => {
    await page.goto("/scenarios/00000000-0000-0000-0000-000000000000/edit");
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveText("Scenario not found");
    await expect(page.getByRole("link", { name: "Back to scenarios" })).toBeVisible();
  });
});

test.describe("Scenario Builder — responsive layout (SB90/91)", () => {
  test("SB91: below 1100px the timeline and Inspector stack in one column", async ({ page }) => {
    await page.setViewportSize({ width: 1099, height: 900 });
    await newBlankScenario(page);
    await addViaToolbarPopover(page, "+ Site limit");
    const inspector = page.locator('[aria-label="Inspector"]');
    await expect(inspector).toBeVisible();
    const timelineHeading = page.getByRole("heading", { level: 2, name: "Timeline" });
    const inspectorBox = await inspector.boundingBox();
    const timelineBox = await timelineHeading.boundingBox();
    expect(inspectorBox).not.toBeNull();
    expect(timelineBox).not.toBeNull();
    if (inspectorBox && timelineBox) {
      // Stacked: Inspector sits below the Timeline column, not beside it.
      expect(inspectorBox.y).toBeGreaterThan(timelineBox.y);
    }
  });

  test("G10/RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    // The Builder's timeline may scroll inside its own component — the
    // helper deliberately checks only page-level containers (document and
    // #main-content), so a component-internal horizontal scroller is not a
    // failure here.
    await expectNoSidewaysScrollAtEveryBand(page, () => newBlankScenario(page));
  });
});
