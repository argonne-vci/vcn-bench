// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * playwright.e2e.config.ts — five-screen QA pass automation (qa/qa-five-screens.md).
 *
 * Modelled on playwright.audit.config.ts: an isolated MemStorage server (never a real
 * DATABASE_URL), its own port (5503, distinct from the audit suite's 5501) so the two
 * suites can run concurrently without colliding, and a throwaway user provisioned in
 * setup rather than any seeded/admin account.
 */
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"]],
  globalTeardown: "./tests/e2e/global-teardown.ts",
  use: {
    baseURL: "http://localhost:5503",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
  },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:5503",
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      PORT: "5503",
      // Isolation guarantee, same as playwright.audit.config.ts: forces
      // MemStorage and skips admin bootstrap / template reseeding so this
      // suite never touches a real DATABASE_URL or pre-existing data.
      DATABASE_URL: "",
      ADMIN_USER: "",
      ADMIN_PASSWORD: "",
      SEED_CSMS_URL: "",
    },
  },
  projects: [
    {
      name: "setup",
      testMatch: /.*\.setup\.ts/,
    },
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        storageState: "playwright/.auth/e2e-user.json",
      },
      dependencies: ["setup"],
    },
  ],
});
