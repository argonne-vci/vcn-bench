// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

/**
 * F132 — six operator-facing places told people to run
 * `vcn-bench.js run --csms <url>`, but `run` had no such option, so every one of
 * those copy-pasted commands died at argument parsing. The flag was added
 * rather than the six sites edited, because the shipped demo scenarios carry a
 * non-routable placeholder `csms_url` that MUST be overridden per deployment.
 *
 * These drive the REAL CLI. The override has to land in `resolved_scenario.json`
 * — that artifact is the record of what the run actually connected to, so an
 * override that only reached the adapter would leave the evidence lying.
 */
const REPO_ROOT = resolve(__dirname, "..");
const CLI = join(REPO_ROOT, "tools", "vcn-bench.js");

function runCli(args: string[]) {
  try {
    const stdout = execFileSync("npx", ["tsx", CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("vcn-bench run --csms", () => {
  const stubScenario = join(REPO_ROOT, "scenario", "examples", "basic_session_with_adapter_stub.yaml");

  it("rejects a URL that is not ws:// or wss://", () => {
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-csms-"));
    try {
      const { code, stderr } = runCli([
        "run", "--scenario", stubScenario, "--out", dir, "--csms", "http://example.test:8092",
      ]);
      expect(code).toBe(1);
      expect(stderr).toMatch(/ws:\/\/ or wss:\/\//);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts wss:// as well as ws://", () => {
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-csms-"));
    try {
      const { stderr } = runCli([
        "run", "--scenario", stubScenario, "--out", dir, "--csms", "wss://example.test:8092",
      ]);
      expect(stderr).not.toMatch(/ws:\/\/ or wss:\/\//);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a scenario with no adapter block instead of silently doing nothing", () => {
    // No `adapter:` key → the stub adapter, which never opens a socket. Accepting
    // --csms here would let an operator believe they were pointed at a live CSMS.
    const scenario = join(tmpdir(), `no-adapter-${Date.now()}.yaml`);
    writeFileSync(scenario, "name: no_adapter\nversion: \"1.0.0\"\nvcn_cohort:\n  count: 1\ngenerators: []\n");
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-csms-"));
    try {
      const { code, stderr } = runCli([
        "run", "--scenario", scenario, "--out", dir, "--csms", "ws://example.test:8092",
      ]);
      expect(code).toBe(1);
      expect(stderr).toMatch(/declares no 'adapter:' block/);
    } finally {
      rmSync(scenario, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the override into resolved_scenario.json, not the placeholder", () => {
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-csms-"));
    try {
      runCli([
        "run", "--scenario", stubScenario, "--out", dir, "--csms", "ws://10.0.0.1:8092",
      ]);
      const resolved = JSON.parse(readFileSync(join(dir, "resolved_scenario.json"), "utf-8"));
      expect(resolved.adapter.options.csms_url).toBe("ws://10.0.0.1:8092");
      // ocpp16j reads csms_url; older option name kept in step deliberately.
      expect(resolved.adapter.options.url).toBe("ws://10.0.0.1:8092");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the scenario's own csms_url alone when --csms is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "vcn-bench-csms-"));
    try {
      runCli(["run", "--scenario", stubScenario, "--out", dir]);
      const resolved = JSON.parse(readFileSync(join(dir, "resolved_scenario.json"), "utf-8"));
      expect(resolved.adapter.options?.csms_url).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
