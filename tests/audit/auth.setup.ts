// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test as setup, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Throwaway audit-bot credentials (D-01) — never ADMIN_USER/ADMIN_PASSWORD.
// Following the register/login shape in tests/uat/15-12.spec.ts:20-35.
const AUDIT_USER = "audit-bot";
const AUDIT_PASS = "AuditBot123!";
const AUDIT_ORG = "Audit Org";
const AUTH_FILE = "playwright/.auth/audit-user.json";

// D-02: throwaway scenario+run fixtures so /runs/:id and /scenarios/:id
// always have a real, deterministic target. No `adapter:` block in the
// fixture YAML — stub adapter only, never a real CSMS URL/network dependency
// (T-46-07).
const FIXTURE_YAML_PATH = path.join(
  __dirname,
  "fixtures",
  "minimal-stub-scenario.yaml",
);
const FIXTURES_FILE = "playwright/.auth/fixtures.json";
const RUN_POLL_INTERVAL_MS = 500;
const RUN_POLL_BUDGET_MS = 10_000;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);

setup("provision throwaway audit-bot user", async ({ request }) => {
  const reg = await request.post("/api/auth/register", {
    data: { username: AUDIT_USER, password: AUDIT_PASS, orgName: AUDIT_ORG },
  });
  // 201 on first run, 400 (USERNAME_TAKEN) on idempotent reruns against a
  // persisted store — both are acceptable (46-RESEARCH.md Pitfall 5).
  if (![201, 400].includes(reg.status())) {
    throw new Error(`register failed: ${reg.status()} ${await reg.text()}`);
  }

  const login = await request.post("/api/auth/login", {
    data: { username: AUDIT_USER, password: AUDIT_PASS },
  });
  expect(login.status(), `login status: ${await login.text()}`).toBe(200);

  await request.storageState({ path: AUTH_FILE });

  // ── D-02 fixtures: one throwaway scenario + one throwaway run ─────────
  const yamlContent = fs.readFileSync(FIXTURE_YAML_PATH, "utf8");

  const scenarioRes = await request.post("/api/scenarios/db", {
    data: { name: "audit_fixture_scenario", yamlContent },
  });
  expect(
    scenarioRes.status(),
    `scenario create status: ${await scenarioRes.text()}`,
  ).toBe(201);
  const scenario = await scenarioRes.json();
  const scenarioId: string = scenario.id;

  const runRes = await request.post("/api/runs", {
    data: { scenarioId },
  });
  if (runRes.status() === 409) {
    const body = await runRes.json();
    if (body?.error?.code === "RUN_IN_PROGRESS") {
      // Should never happen against a freshly booted isolated server
      // (reuseExistingServer: false) — silently proceeding would hide a
      // real isolation bug, so fail loudly instead of retrying/ignoring.
      throw new Error(
        `POST /api/runs returned 409 RUN_IN_PROGRESS against a fresh isolated server: ${JSON.stringify(body)}`,
      );
    }
  }
  expect(runRes.status(), `run create status: ${await runRes.text()}`).toBe(202);
  const { runId } = (await runRes.json()) as { runId: string };

  // Poll GET /api/runs/:id for a terminal status rather than sleeping a
  // fixed duration (46-RESEARCH.md Open Question 2, RESOLVED).
  const deadline = Date.now() + RUN_POLL_BUDGET_MS;
  let lastStatus: string | undefined;
  while (Date.now() < deadline) {
    const statusRes = await request.get(`/api/runs/${runId}`);
    expect(statusRes.status(), `run poll status: ${await statusRes.text()}`).toBe(200);
    const runRecord = await statusRes.json();
    lastStatus = runRecord.status;
    if (TERMINAL_STATUSES.has(lastStatus ?? "")) break;
    await new Promise((resolve) => setTimeout(resolve, RUN_POLL_INTERVAL_MS));
  }
  // Either terminal status is acceptable — the fixture only needs to exist
  // and render, not necessarily succeed (46-RESEARCH.md Open Question 2).
  // A non-terminal status here just means the route will be visited mid-run,
  // which is still a valid smoke test.

  fs.mkdirSync(path.dirname(FIXTURES_FILE), { recursive: true });
  fs.writeFileSync(FIXTURES_FILE, JSON.stringify({ scenarioId, runId }, null, 2));
});
