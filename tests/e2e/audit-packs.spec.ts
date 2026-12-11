// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * audit-packs.spec.ts — Audit Packs checks from qa/qa-five-screens.md's
 * checklist (G1/G8, AP1, AP21, AP23-AP29), covering all six required test
 * files from its Setup section. Fixtures are built fresh per worker (see
 * build-audit-pack-fixtures.ts) rather than committed — one is a 200+ MB zip.
 */
import { test, expect } from "@playwright/test";
import { loadFixtures, chooseAuditPackFile } from "./load-fixtures";
import { buildAuditPackFixtures, type AuditPackFixtures } from "./build-audit-pack-fixtures";
import { expectNoSidewaysScrollAtEveryBand } from "../shared/no-sideways-scroll";

test.describe("Audit Packs", () => {
  let files: AuditPackFixtures;

  test.beforeAll(async ({ request }) => {
    const { runA1 } = loadFixtures();
    files = await buildAuditPackFixtures(request, runA1);
  });

  test("RESP-01: no sideways scroll at 390/768/1280 (document + #main-content)", async ({ page }) => {
    // Empty/drop-zone state only — the loaded-pack state is covered by the
    // existing AP tests and the Files table's documented drop-columns mode.
    await expectNoSidewaysScrollAtEveryBand(page, async () => {
      await page.goto("/audit-packs");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Audit packs");
    });
  });

  test("G8/AP1: exactly one real h1, text 'Audit packs' at 28px", async ({ page }) => {
    await page.goto("/audit-packs");
    const h1 = page.getByRole("heading", { level: 1 });
    await expect(h1).toHaveCount(1);
    await expect(h1).toHaveText("Audit packs");
    await expect(h1).toHaveCSS("font-size", "28px");
  });

  test("G17: the drop-zone subline has no unicode chevron", async ({ page }) => {
    await page.goto("/audit-packs");
    const text = await page.getByTestId("upload-dropzone").innerText();
    expect(text).not.toMatch(/[←→›▾☰✓]/);
  });

  test("AP21: good.zip verifies Intact with 8/8 files matching", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.good);
    await expect(page.getByText("Intact")).toBeVisible();
    await expect(page.getByText(/^8$/).first()).toBeVisible();
  });

  test("AP26: tampered.zip verifies Modified, with the changed file listed and expanded", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.tampered);
    await expect(page.getByText("Modified")).toBeVisible();
    await expect(page.getByText(/1 of 8 files changed/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Hide hashes for run_manifest.json" })).toBeVisible();
    await expect(page.getByText(/don't rely on these values/i)).toBeVisible();
  });

  test("AP27: legacy.zip (no scenario.yaml) verifies Intact with no scenario action", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.legacy);
    await expect(page.getByText("Intact")).toBeVisible();
    await expect(page.getByText(/no scenario\.yaml/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Open scenario in builder" })).toHaveCount(0);
  });

  test("AP25: a zip with no checksums.txt is rejected as not a pack", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.notAPack);
    await expect(page.getByText(/isn't an audit pack/i)).toBeVisible();
  });

  test("AP23: a non-zip file is rejected with a retry still available", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.notesTxt);
    await expect(page.getByText(/isn't a \.zip/i)).toBeVisible();
    await expect(page.getByTestId("upload-dropzone")).toBeVisible();
  });

  test("AP24: an oversized zip is rejected with the 200 MB limit stated", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.bigZip);
    await expect(page.getByText(/too large/i)).toBeVisible();
    // Both the error alert and the (still-visible) drop-zone subline mention
    // the 200 MB limit — assert the alert's own copy specifically.
    await expect(page.getByText("Audit packs can be up to 200 MB.")).toBeVisible();
  });

  test("AP29: Check another pack returns to a clean empty state", async ({ page }) => {
    await page.goto("/audit-packs");
    const chooser = await chooseAuditPackFile(page);
    await chooser.setFiles(files.good);
    await expect(page.getByText("Intact")).toBeVisible();

    await page.getByTestId("check-another-pack").click();
    await expect(page.getByTestId("upload-dropzone")).toBeVisible();
    await expect(page.getByText("Intact")).toHaveCount(0);
  });
});
