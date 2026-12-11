#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Boot-probe for the production bundle, used by the `build` job in
 * .gitlab-ci.yml and .github/workflows/ci.yml.
 *
 * Why this exists as a script rather than three inline curl lines:
 *
 *   1. `node:22-bookworm-slim` has NO curl. The original inline probe failed
 *      with `curl: command not found` (exit 127) on every pipeline from
 *      cf46215 onward — the `build` job had never once passed. Node 22 has a
 *      global fetch, so probing from node needs no image change and no
 *      apt-get on every run.
 *   2. The inline version could not fail correctly. Its readiness loop was
 *      `curl ... && break || sleep 1`, which falls through silently when the
 *      server never comes up; the job's verdict then rested on the lines
 *      after it. Here a timeout is an explicit non-zero exit.
 *
 * Keep both CI files calling this same script so they cannot drift (F068).
 *
 * Usage: node script/ci-smoke.mjs [baseUrl]     (default http://127.0.0.1:5199)
 */

const base = (process.argv[2] ?? "http://127.0.0.1:5199").replace(/\/$/, "");
const READY_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 1_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  console.error(`ci-smoke: FAIL — ${msg}`);
  process.exit(1);
}

/** Resolves once `/` answers at all, or exits non-zero after READY_TIMEOUT_MS. */
async function waitForBoot() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastErr = "no attempt made";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/`);
      console.log(`ci-smoke: server answered after boot (index ${res.status})`);
      return res;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      await sleep(POLL_INTERVAL_MS);
    }
  }
  fail(`server did not answer at ${base}/ within ${READY_TIMEOUT_MS / 1000}s (last error: ${lastErr})`);
}

const index = await waitForBoot();

// The bundle must serve the built client, not just boot. serveStatic() only
// runs under NODE_ENV=production; the dev path uses vite middleware and would
// not exercise dist/public at all.
if (!index.ok) fail(`GET / returned ${index.status}, expected 2xx`);
console.log(`ci-smoke: index ${index.status}`);

// 401 is the correct answer: it proves the API router mounted AND that auth is
// enforced. A 200 here would be a far worse failure than a 404.
const api = await fetch(`${base}/api/runs`);
if (api.status !== 401) fail(`GET /api/runs returned ${api.status}, expected 401`);
console.log(`ci-smoke: /api/runs ${api.status} (auth enforced)`);

console.log("ci-smoke: OK");
