// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * auth.setup.ts — five-screen e2e suite provisioning.
 *
 * Follows the register/login/poll shape in tests/audit/auth.setup.ts: a throwaway
 * e2e-bot user (never ADMIN_USER/ADMIN_PASSWORD), plus enough throwaway scenarios and
 * runs for every spec in this suite to find real data without any of them creating or
 * deleting runs the others depend on. All runs share the single-run guard, so they are
 * started and polled to a terminal status strictly one at a time.
 */
import { test as setup, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const E2E_USER = "e2e-bot";
const E2E_PASS = "E2eBot123!";
const E2E_ORG = "E2E Org";
const AUTH_FILE = "playwright/.auth/e2e-user.json";
const FIXTURES_FILE = "playwright/.auth/e2e-fixtures.json";

const YAML_PATH = path.join(__dirname, "fixtures", "e2e-stub-scenario.yaml");
const RUN_POLL_INTERVAL_MS = 500;
const RUN_POLL_BUDGET_MS = 15_000;
const TERMINAL_STATUSES = new Set(["completed", "failed"]);

async function createScenario(request: import("@playwright/test").APIRequestContext, name: string, yamlContent: string) {
  const res = await request.post("/api/scenarios/db", { data: { name, yamlContent } });
  expect(res.status(), `scenario create status: ${await res.text()}`).toBe(201);
  return (await res.json()).id as string;
}

async function runToTerminal(request: import("@playwright/test").APIRequestContext, scenarioId: string) {
  const runRes = await request.post("/api/runs", { data: { scenarioId } });
  expect(runRes.status(), `run create status: ${await runRes.text()}`).toBe(202);
  const { runId } = (await runRes.json()) as { runId: string };

  const deadline = Date.now() + RUN_POLL_BUDGET_MS;
  let lastStatus: string | undefined;
  while (Date.now() < deadline) {
    const statusRes = await request.get(`/api/runs/${runId}`);
    expect(statusRes.status(), `run poll status: ${await statusRes.text()}`).toBe(200);
    lastStatus = (await statusRes.json()).status;
    if (TERMINAL_STATUSES.has(lastStatus ?? "")) break;
    await new Promise((resolve) => setTimeout(resolve, RUN_POLL_INTERVAL_MS));
  }
  return runId;
}

setup("provision throwaway e2e-bot user and fixture runs", async ({ request }) => {
  const reg = await request.post("/api/auth/register", {
    data: { username: E2E_USER, password: E2E_PASS, orgName: E2E_ORG },
  });
  if (![201, 400].includes(reg.status())) {
    throw new Error(`register failed: ${reg.status()} ${await reg.text()}`);
  }

  const login = await request.post("/api/auth/login", {
    data: { username: E2E_USER, password: E2E_PASS },
  });
  expect(login.status(), `login status: ${await login.text()}`).toBe(200);
  await request.storageState({ path: AUTH_FILE });

  const yamlContent = fs.readFileSync(YAML_PATH, "utf8");
  const scenarioAId = await createScenario(request, "e2e_fixture_scenario_a", yamlContent);
  const scenarioBId = await createScenario(
    request,
    "e2e_fixture_scenario_b",
    yamlContent.replace("e2e_fixture_scenario", "e2e_fixture_scenario_other").replace("count: 2", "count: 3"),
  );

  // Two runs of scenario A (same-scenario Compare pair) + one of scenario B
  // (different-scenario Compare pair against runA1), run strictly
  // sequentially — bridge.startRun's single-run guard rejects overlap.
  const runA1 = await runToTerminal(request, scenarioAId);
  const runA2 = await runToTerminal(request, scenarioAId);
  const runB1 = await runToTerminal(request, scenarioBId);

  fs.mkdirSync(path.dirname(FIXTURES_FILE), { recursive: true });
  fs.writeFileSync(
    FIXTURES_FILE,
    JSON.stringify({ scenarioAId, scenarioBId, runA1, runA2, runB1 }, null, 2),
  );
});
