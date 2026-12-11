// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { execSync } from "node:child_process";

// Belt-and-suspenders cleanup for playwright.e2e.config.ts's webServer, same
// rationale as tests/audit/global-teardown.ts. Scoped to port 5503 ONLY —
// this suite's own exclusively-reserved port — so it never touches another
// agent's concurrent Playwright MCP browser session or the audit suite's
// port 5501.
export default async function globalTeardown() {
  try {
    execSync("fuser -k 5503/tcp", { stdio: "ignore" });
  } catch {
    // No process was bound to 5503 — the normal, expected case on a clean exit.
  }
}
