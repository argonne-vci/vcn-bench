// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import fs from "node:fs";
import type { Page } from "@playwright/test";

/** Clicks the Audit Packs drop zone and returns the FileChooser it opens — the
 *  "waitForEvent" must start listening before the click that fires it, or the
 *  event can resolve synchronously and be missed. */
export async function chooseAuditPackFile(page: Page) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByTestId("upload-dropzone").click(),
  ]);
  return chooser;
}

export interface E2eFixtures {
  scenarioAId: string;
  scenarioBId: string;
  runA1: string;
  runA2: string;
  runB1: string;
}

/** Fixture IDs written by auth.setup.ts — read once per spec file. */
export function loadFixtures(): E2eFixtures {
  return JSON.parse(fs.readFileSync("playwright/.auth/e2e-fixtures.json", "utf8"));
}
