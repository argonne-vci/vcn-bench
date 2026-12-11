#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Runs the two BUILT worker artifacts (F145).
 *
 * Both AI analysis and the streaming scorecard spawn a worker. Before F145 both
 * spawned a path that exists only in the source tree — a `.mjs` tsx shim, a
 * `.ts` file, and the `tsx` binary itself, none of which ship — so both features
 * died on first use from `dist/`. `npm run dev` hid it because there the source
 * tree IS the deployment.
 *
 * The `build` CI job checks that the server boots and serves. That proves
 * nothing about these two: they fail later, on first AI-analysis request and on
 * the first streaming scorecard. Checking that the files merely EXIST would also
 * prove nothing — the whole F144/F145 class of bug is a file that exists but
 * cannot load. So this drives each built worker the way its real caller drives
 * it: same argv shape for the scorecard child process, same `workerData` shape
 * for the AI worker thread.
 *
 * Scope, stated honestly: this exercises the worker artifacts, not the
 * server-side path resolution that picks them. That mapping is covered by
 * shared/bundled.test.ts. Together they cover both halves; neither does alone.
 *
 * Usage: node script/ci-worker-smoke.mjs      (run after `npm run build`)
 */

import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
// Aliased: every probe below wraps a Promise whose own `resolve` would otherwise shadow
// this one. That shadowing silently resolved the AI probe before it ever started a worker,
// and the script reported OK — exactly the false green this file exists to prevent.
import { join, resolve as resolvePath } from "node:path";
import { tmpdir } from "node:os";

const RUN_ID = "ci-worker-smoke";
const WORKER_TIMEOUT_MS = 60_000;

function fail(msg) {
  console.error(`ci-worker-smoke: FAIL — ${msg}`);
  process.exit(1);
}

/** A minimal but real telemetry stream: a run that starts, moves one VCN, and completes. */
function writeFixture(dir) {
  const t0 = 1_783_516_489.896;
  const ev = (n, type, payload, vcnId, dt) => ({
    event_id: `smoke_${String(n).padStart(4, "0")}`,
    event_type: type,
    payload,
    run_id: RUN_ID,
    schema_version: "1.0.0",
    severity: "info",
    source: { module: "runtime" },
    ts: {
      iso: new Date((t0 + dt) * 1000).toISOString(),
      logical_s: t0 + dt,
      wall_clock: new Date((t0 + dt) * 1000).toISOString(),
    },
    vcn_id: vcnId,
  });

  const events = [
    ev(1, "runtime.run_started", { scenario_name: "ci_worker_smoke", seed: 1 }, null, 0),
    ev(2, "vcn.state_transition", { from: "idle", to: "connected" }, "vcn_001", 1),
    ev(3, "session.meter_sample", { power_kw: 7.2, energy_kwh: 0.002 }, "vcn_001", 2),
    ev(4, "runtime.run_completed", { vcn_count: 1 }, null, 60),
  ];

  const telemetryDir = join(dir, "telemetry");
  mkdirSync(telemetryDir, { recursive: true });
  const eventsPath = join(telemetryDir, "events.jsonl");
  writeFileSync(eventsPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return eventsPath;
}

/** metrics/score.ts spawns this as a child process: `node dist/score.worker.js --arg-file X`. */
function probeScoreWorker(outDir) {
  return new Promise((resolve) => {
    const argFile = join(outDir, "arg.json");
    writeFileSync(
      argFile,
      JSON.stringify({
        runId: RUN_ID,
        outDir,
        scenario: { name: "ci_worker_smoke", timeline: [] },
        runtimeMetrics: {},
        siteCapKw: 100,
        siteLimitSchedule: null,
        evModelConfig: null,
      }),
    );

    const child = spawn(process.execPath, ["dist/score.worker.js", "--arg-file", argFile], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      fail(`score.worker.js produced no verdict within ${WORKER_TIMEOUT_MS / 1000}s`);
    }, WORKER_TIMEOUT_MS);

    child.on("error", (err) => { clearTimeout(timer); fail(`could not spawn score.worker.js: ${err.message}`); });
    child.on("close", (code) => {
      clearTimeout(timer);
      let msg;
      try {
        msg = JSON.parse(out.trim());
      } catch {
        fail(`score.worker.js exit ${code}, unparseable stdout: ${out.slice(0, 400) || "(empty)"}`);
      }
      if (!msg.ok) fail(`score.worker.js returned an error: ${msg.error}`);
      if (!msg.result) fail("score.worker.js reported ok but returned no result");
      console.log(`ci-worker-smoke: score.worker.js OK (overall ${msg.result.overall ?? msg.result.overall_status ?? "?"})`);
      resolve();
    });
  });
}

/** server/routes.ts loads this as a worker thread with this exact workerData shape. */
function probeAiWorker(eventsPath) {
  return new Promise((resolve) => {
    // Worker() rejects a bare relative path (ERR_WORKER_PATH); routes.ts hands it an
    // absolute one via fileURLToPath, so do the same here.
    const worker = new Worker(resolvePath("dist/aiAnalysisWorker.js"), {
      workerData: {
        runId: RUN_ID,
        telemetryPath: eventsPath,
        scenarioMeta: {
          name: "ci_worker_smoke",
          description: null,
          cap_kw: 100,
          timeline: null,
          site_limit_injection_status: null,
        },
      },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      fail(`aiAnalysisWorker.js sent no message within ${WORKER_TIMEOUT_MS / 1000}s`);
    }, WORKER_TIMEOUT_MS);

    worker.on("error", (err) => { clearTimeout(timer); fail(`aiAnalysisWorker.js threw: ${err.message}`); });
    worker.on("message", (msg) => {
      clearTimeout(timer);
      void worker.terminate();
      if (!msg.ok) fail(`aiAnalysisWorker.js returned an error: ${msg.error}`);
      if (!msg.summary) fail("aiAnalysisWorker.js reported ok but returned no summary");
      console.log(`ci-worker-smoke: aiAnalysisWorker.js OK (run_id ${msg.summary.run_id})`);
      resolve();
    });
  });
}

for (const f of ["dist/score.worker.js", "dist/aiAnalysisWorker.js"]) {
  if (!existsSync(f)) fail(`${f} was not built — check the worker entry points in script/build.ts`);
}

const outDir = mkdtempSync(join(tmpdir(), "ci-worker-smoke-"));
try {
  const eventsPath = writeFixture(outDir);
  await probeScoreWorker(outDir);
  await probeAiWorker(eventsPath);
  console.log("ci-worker-smoke: OK");
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
