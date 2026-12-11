// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { defineConfig, devices } from "@playwright/test";

// Single ISO timestamp computed once at module-load time so every consumer
// (this config's webServer.env and every spec file under tests/audit/) reads
// the identical dated report directory without recomputing the timestamp.
//
// Guarded assignment (Rule 1 fix, discovered in 46-02): this config module is
// re-imported inside every worker process Playwright spawns, INCLUDING a
// fresh worker Playwright creates to isolate the next test after a failure.
// Without the guard, each re-import recomputed `new Date()` and clobbered
// this worker's own process.env with a brand-new timestamp — fragmenting one
// audit run's reports across up to one directory per test (and silently
// losing any report whose write raced a directory it never got told about).
// Workers inherit process.env from the root process at fork time, so once
// the root process's own first import sets AUDIT_REPORT_DIR, every later
// re-import (root or worker, initial or restarted) sees it already present
// and skips recomputation — one value for the whole run, however many
// worker processes get created underneath it.
if (!process.env.AUDIT_REPORT_DIR) {
  const AUDIT_TIMESTAMP = new Date().toISOString().replace(/[:.]/g, "-");
  process.env.AUDIT_REPORT_DIR = `audit-reports/${AUDIT_TIMESTAMP}`;
}
const AUDIT_REPORT_DIR = process.env.AUDIT_REPORT_DIR;

export default defineConfig({
  testDir: "tests/audit",
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"]],
  globalTeardown: "./tests/audit/global-teardown.ts",
  use: {
    baseURL: "http://localhost:5501",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "on",
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
  },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:5501",
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      PORT: "5501",
      // Load-bearing isolation guarantee (T-46-01): forces MemStorage
      // (server/auth.ts:235) and skips real admin bootstrap / template
      // reseeding — the audit must never touch a real DATABASE_URL.
      DATABASE_URL: "",
      ADMIN_USER: "",
      ADMIN_PASSWORD: "",
      SEED_CSMS_URL: "",
      AUDIT_REPORT_DIR,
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
        storageState: "playwright/.auth/audit-user.json",
      },
      dependencies: ["setup"],
    },
  ],
});
