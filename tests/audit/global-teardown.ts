// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { execSync } from "node:child_process";

// Belt-and-suspenders cleanup for playwright.audit.config.ts's webServer.
// Playwright's own webServer teardown normally kills this process cleanly on
// a graceful test-run exit, but an abnormal exit (the harness force-killing
// or backgrounding the `npx playwright test` invocation itself, observed
// repeatedly in this session) can orphan it without running that cleanup.
//
// Scoped to port 5501 ONLY — this audit's own exclusively-reserved port
// (playwright.audit.config.ts's webServer.env.PORT). Deliberately does NOT
// touch chrome/chromium processes by name: this box runs other agents' own
// Playwright MCP browser sessions concurrently, and a name-based kill would
// take those down too. This does not close the underlying orphaned-Chromium
// leak (those are children of the *test runner* process, not of anything
// bound to a port, and Playwright's own browser-fixture teardown already
// handles them on a normal exit) — the actual fix for that is procedural:
// never let a `npx playwright test` invocation get force-killed or backgrounded
// by an external timeout; launch it in the background from the start instead.
export default async function globalTeardown() {
  try {
    execSync("fuser -k 5501/tcp", { stdio: "ignore" });
  } catch {
    // No process was bound to 5501 — the normal, expected case on a clean exit.
  }
}
