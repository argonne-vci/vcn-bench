// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 49 real-browser proof for the Live Dashboard and Run Detail reskins
 * (49-11-PLAN.md) — proves ROADMAP Phase 49 criteria 1-5 (DASH-01/02,
 * RUNDET-01/02/03) in a real Chromium browser against the isolated audit
 * server (playwright.audit.config.ts). Screenshots are saved under
 * `$AUDIT_REPORT_DIR/phase49/` for the Task 2 human visual sign-off against
 * `Live Dashboard v5.dc.html` / `Run Detail v8.dc.html`.
 *
 * Test order matters: the live-run flow (test 6) must run LAST — POST
 * /api/runs is single-run guarded (409 RUN_IN_PROGRESS while a run is
 * active), and this file runs sequentially (fullyParallel: false, workers: 1,
 * declaration order within a file).
 */
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FIXTURES_FILE = "playwright/.auth/fixtures.json";
const LIVE_SCENARIO_YAML_PATH = path.join(__dirname, "fixtures", "live-stub-scenario.yaml");

let runId: string;
let phase49Dir: string;

test.beforeAll(() => {
  if (!fs.existsSync(FIXTURES_FILE)) {
    throw new Error(
      `${FIXTURES_FILE} not found — the "setup" project (tests/audit/auth.setup.ts) ` +
        "always writes this file and must run before dashboard-run-detail.spec.ts.",
    );
  }
  // fixtures.json also carries scenarioId, unused by this file's tests.
  ({ runId } = JSON.parse(fs.readFileSync(FIXTURES_FILE, "utf8")) as {
    scenarioId: string;
    runId: string;
  });

  phase49Dir = path.join(process.env.AUDIT_REPORT_DIR!, "phase49");
  fs.mkdirSync(phase49Dir, { recursive: true });
});

test.use({ viewport: { width: 1440, height: 900 } });

// ── 1. Idle state + navigation to Run Detail (DASH-02) ──────────────────────

test("idle: shows no-run-in-progress and the fixture's last run; Open run detail navigates to it", async ({
  page,
}) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "No run in progress" })).toBeVisible();
  await expect(page.getByText("Last run", { exact: true })).toBeVisible();
  await expect(page.getByText("audit_fixture_scenario")).toBeVisible();

  await page.screenshot({ path: path.join(phase49Dir, "idle-1440.png"), fullPage: true });

  await page.getByRole("button", { name: "Open run detail" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
});

// ── 2. Run Detail render (RUNDET-01) ─────────────────────────────────────────

test("run detail: renders verdict, KPIs, metrics tiles, power section, breach header and run record", async ({
  page,
}) => {
  await page.goto(`/runs/${runId}`);

  await expect(page.getByTestId("verdict-band")).toBeVisible();
  await expect(page.getByText("Total energy", { exact: true })).toBeVisible();
  await expect(page.getByText("Peak power", { exact: true })).toBeVisible();
  await expect(page.getByText("Duration", { exact: true })).toBeVisible();
  await expect(page.getByRole("radio").first()).toBeVisible();

  await expect(page.getByRole("heading", { name: "Power", exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Fleet power vs limit" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Tracking error" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Per-VCN power" })).toBeVisible();

  const chartSurface = page.locator(".recharts-surface").first();
  const emptyMessage = page.getByText("No power samples were recorded for this run.");
  await expect(chartSurface.or(emptyMessage)).toBeVisible({ timeout: 15_000 });

  await expect(page.getByText(/over the limit/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Run record", exact: true })).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);

  await page.screenshot({ path: path.join(phase49Dir, "run-detail-1440.png"), fullPage: true });

  await page.setViewportSize({ width: 800, height: 900 });
  await page.screenshot({ path: path.join(phase49Dir, "run-detail-800.png"), fullPage: true });

  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: path.join(phase49Dir, "run-detail-375.png"), fullPage: true });

  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("radio", { name: "Tracking error" }).click();
  await page.screenshot({
    path: path.join(phase49Dir, "run-detail-tracking-tab.png"),
    fullPage: true,
  });

  await page.getByRole("radio", { name: "Per-VCN power" }).click();
  // The per-VCN chart-data fetch is independent of the fleet one already
  // awaited above — give it a moment to settle before capturing for review.
  await page.waitForTimeout(800);
  await page.screenshot({
    path: path.join(phase49Dir, "run-detail-per-vcn-tab.png"),
    fullPage: true,
  });
});

// ── 3. Rescore (RUNDET-02) ────────────────────────────────────────────────

test("rescore: POST /api/runs/:id/rescore returns 200 and shows the Rescored toast", async ({
  page,
}) => {
  await page.goto(`/runs/${runId}`);

  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith(`/api/runs/${runId}/rescore`) && r.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Rescore" }).click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(page.getByText("Rescored", { exact: true })).toBeVisible();

  await page.screenshot({ path: path.join(phase49Dir, "rescored-toast.png"), fullPage: true });
});

// ── 4. Download audit pack (RUNDET-03) ───────────────────────────────────────

test("download audit pack: double-click builds once, downloads exactly one correctly-named zip", async ({
  page,
}) => {
  await page.goto(`/runs/${runId}`);

  let buildPackRequestCount = 0;
  let buildPackStatus: number | null = null;
  let buildPackBody = "";
  page.on("response", (res) => {
    if (res.url().endsWith("/build-audit-pack") && res.request().method() === "POST") {
      buildPackRequestCount++;
      buildPackStatus = res.status();
      res
        .text()
        .then((body) => {
          buildPackBody = body;
        })
        .catch(() => {
          /* best-effort — only used for the failure message below */
        });
    }
  });

  let downloadEventCount = 0;
  page.on("download", () => {
    downloadEventCount++;
  });

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download audit pack" }).dblclick();
  const download = await downloadPromise;

  const expectedFilename = `audit_${runId.slice(0, 8)}.zip`;
  expect(download.suggestedFilename()).toBe(expectedFilename);

  const savePath = path.join(phase49Dir, expectedFilename);
  await download.saveAs(savePath);
  const buffer = fs.readFileSync(savePath);
  expect(buffer.length).toBeGreaterThan(0);
  expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");

  // Settle time for a possible (incorrect) second build/download before
  // asserting the concurrency-guard counts below.
  await page.waitForTimeout(2_000);

  if (buildPackStatus !== null && buildPackStatus !== 200) {
    throw new Error(
      `POST /build-audit-pack returned ${buildPackStatus}: ${buildPackBody} — a real finding, not expected to be skipped.`,
    );
  }
  expect(buildPackRequestCount).toBe(1);
  expect(downloadEventCount).toBe(1);
});

// ── 5. AI tab presence ────────────────────────────────────────────────────

test("AI analysis tab renders a panel (no assertion on model output — no LLM reachable)", async ({
  page,
}) => {
  await page.goto(`/runs/${runId}`);

  await page.getByRole("tab", { name: "AI analysis" }).click();
  await expect(page.getByRole("tabpanel")).toBeVisible();

  await page.screenshot({ path: path.join(phase49Dir, "run-detail-ai-tab.png"), fullPage: true });
});

// ── 6. Live flow: create -> cancel -> done -> idle (LAST) ────────────────────

test("live flow: a fresh run shows the live state, can be cancelled, and returns to idle", async ({
  page,
  request,
}) => {
  const yamlContent = fs.readFileSync(LIVE_SCENARIO_YAML_PATH, "utf8");

  const scenarioRes = await request.post("/api/scenarios/db", {
    data: { name: "audit_live_scenario", yamlContent },
  });
  expect(scenarioRes.status(), `scenario create status: ${await scenarioRes.text()}`).toBe(201);
  const liveScenario = (await scenarioRes.json()) as { id: string };

  const runRes = await request.post("/api/runs", { data: { scenarioId: liveScenario.id } });
  expect(runRes.status(), `run create status: ${await runRes.text()}`).toBe(202);
  // The created run's id isn't referenced directly — the UI is driven purely
  // through "/" and the afterAll hook below cancels via GET /api/runs/active.

  await page.goto("/");

  const cancelButton = page.getByRole("button", { name: "Cancel run…" });
  await expect(cancelButton).toBeVisible({ timeout: 30_000 });
  // "Running" legitimately appears twice while live: the header's status tag
  // and the state-count label in the timeline strip's bottom-right panel —
  // .first() just confirms the tag is present, not which one.
  await expect(page.getByText("Running", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Limits" })).toBeVisible();
  await expect(page.locator("h1")).toHaveCount(1);

  await page.screenshot({ path: path.join(phase49Dir, "live-fleet-1440.png"), fullPage: true });

  await page.getByRole("button", { name: "Make main view" }).click();
  await page.screenshot({ path: path.join(phase49Dir, "live-power-1440.png"), fullPage: true });

  await cancelButton.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("Stop this run?")).toBeVisible();
  await expect(dialog.getByText(/4 VCNs will receive RemoteStopTransaction/)).toBeVisible();
  await page.screenshot({ path: path.join(phase49Dir, "stop-dialog.png"), fullPage: true });

  await page.getByRole("button", { name: "Stop run" }).click();
  await expect(page.getByText(/Run cancelled at/)).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: path.join(phase49Dir, "cancelled-1440.png"), fullPage: true });

  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByRole("heading", { name: "No run in progress" })).toBeVisible();
});

test.afterAll(async ({ request }) => {
  // Safety net: never leave a run active for the next audit suite / dev
  // server instance, even if an earlier assertion in the live-flow test threw
  // before reaching its own cancel/dismiss steps.
  const activeRes = await request.get("/api/runs/active");
  if (activeRes.status() === 200) {
    const { runId: activeRunId } = (await activeRes.json()) as { runId?: string };
    if (activeRunId) {
      await request.post(`/api/runs/${activeRunId}/cancel`);
    }
  }
});
