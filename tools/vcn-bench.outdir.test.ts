// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

/**
 * F114 — a run with `--out .` on 2026-06-23 scattered six artifacts across the
 * repo root, `metrics/` and `telemetry/`. All untracked and unignored, so they
 * became permanent `git status` noise and false grep hits inside source trees.
 * The files were cleaned up at the time; the guard was never added, so the same
 * accident could recur. These drive the REAL CLI, not an extracted copy of the
 * predicate — the bug was that nothing checked at the entry point.
 */
const REPO_ROOT = resolve(__dirname, "..");
const CLI = join(REPO_ROOT, "tools", "vcn-bench.js");

/**
 * Every case here spawns a real `npx tsx` process. That is ~0.7 s on an idle
 * machine and ~8 s when the rest of the suite has the cores busy, so the 15 s
 * global `testTimeout` in vitest.config.ts is not a safe budget for it. Raised
 * here only, for the tests that actually pay that cost — the global stays tight
 * so genuinely-hung tests still fail fast.
 */
const CLI_SPAWN_TIMEOUT_MS = 30_000;

/** Run `vcn-bench run --out <dir>` and return exit code + stderr. */
function runWithOut(out: string, scenario: string) {
  try {
    execFileSync("npx", ["tsx", CLI, "run", "--scenario", scenario, "--out", out], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stderr: "" };
  } catch (err) {
    const e = err as { status: number; stderr: string };
    return { code: e.status, stderr: e.stderr ?? "" };
  }
}

describe("vcn-bench run --out guard", () => {
  // A scenario path that does not exist. The guard must fire BEFORE scenario
  // loading, so these cases never depend on having a valid scenario — and if the
  // guard ever regresses, the error text will visibly be about the scenario
  // instead, which is the failure signal we want.
  const missingScenario = join(REPO_ROOT, "does-not-exist.yaml");

  it("refuses the repository root", () => {
    const { code, stderr } = runWithOut(".", missingScenario);
    expect(code).toBe(1);
    expect(stderr).toMatch(/repository root/);
  }, CLI_SPAWN_TIMEOUT_MS);

  // One case per directory, NOT a loop inside one test. Each `runWithOut` is a
  // real `npx tsx` cold start: ~0.7 s idle, but ~8 s when the forks pool has
  // every core busy. Three of those in a single test blew the 15 s global
  // `testTimeout` and made this the suite's flakiest test — it failed roughly
  // one full run in three. Split, each case gets its own budget, and a failure
  // now names the directory instead of just "refuses a source directory".
  it.each(["metrics", "telemetry", "server"])(
    "refuses source directory %s",
    (dir) => {
      const { code, stderr } = runWithOut(dir, missingScenario);
      expect(code).toBe(1);
      expect(stderr).toMatch(new RegExp(`source directory '${dir}/'`));
    },
    CLI_SPAWN_TIMEOUT_MS,
  );

  it("refuses a path nested inside a source directory", () => {
    const { code, stderr } = runWithOut("metrics/nested/deeper", missingScenario);
    expect(code).toBe(1);
    expect(stderr).toMatch(/source directory 'metrics\/'/);
  }, CLI_SPAWN_TIMEOUT_MS);

  it("allows a normal output directory outside the repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-out-"));
    try {
      const { stderr } = runWithOut(dir, missingScenario);
      // The guard must NOT fire. The run then fails on the missing scenario,
      // which is the correct next error and proves we got past the guard.
      expect(stderr).not.toMatch(/refusing to write/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);

  it("allows runs/ — the conventional location inside the repo", () => {
    const { stderr } = runWithOut("runs/ci-guard-check", missingScenario);
    expect(stderr).not.toMatch(/refusing to write/);
  }, CLI_SPAWN_TIMEOUT_MS);

  it("fires before any scenario work, leaving nothing behind", () => {
    // The whole point: reject up front rather than after writing artifacts.
    const scenario = join(tmpdir(), `guard-${Date.now()}.yaml`);
    writeFileSync(scenario, "name: guard\nvcn_count: 1\ntimeline: []\n");
    try {
      const { code, stderr } = runWithOut(".", scenario);
      expect(code).toBe(1);
      expect(stderr).toMatch(/repository root/);
      // A valid scenario would otherwise have printed this first.
      expect(stderr).not.toMatch(/Scenario valid/);
    } finally {
      rmSync(scenario, { force: true });
    }
  }, CLI_SPAWN_TIMEOUT_MS);
});
