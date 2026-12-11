// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 20 Plan 02 — Vitest coverage for tools/internal/citrineos-diagnose.sh
//
// Exercises the bash script's flag parser, key-file precheck, SSH option
// construction, dry-run output, observable command coverage, per-observable
// failure-reporting contract (static source assertions), and UTC-timestamped
// header — without any live SSH or docker calls.
//
// All tests run offline:
//   - T1/T2/T3/T4/T5/T6 use --dry-run or bad-flag invocations via spawnSync
//   - T8 uses fs.readFileSync for static-source assertions on the script text
//   - T9 checks the timestamped header in the --dry-run output from T4
//
// References:
//   - tools/internal/citrineos-diagnose.sh (script under test)

import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const SCRIPT_PATH = resolve(process.cwd(), "tools/internal/citrineos-diagnose.sh");

// Temp key file created by T4/T5/T6; cleaned up in afterEach.
let tempKeyFile: string | null = null;

afterEach(() => {
  if (tempKeyFile !== null) {
    try { unlinkSync(tempKeyFile); } catch { /* ignore */ }
    tempKeyFile = null;
  }
});

// Helper: create a temp .pem file readable by bash.
function createTempKey(): string {
  const path = resolve(process.cwd(), `tools/.tmp-test-key-${Date.now()}.pem`);
  writeFileSync(path, "FAKE_KEY_CONTENT_FOR_TEST\n", { mode: 0o600 });
  tempKeyFile = path;
  return path;
}

describe("citrineos-diagnose.sh (Phase 20-02)", () => {

  // T1 — B1: no args → usage + non-zero exit
  it("T1: no args exits non-zero and prints usage mentioning --host and --key-name", () => {
    const result = spawnSync("bash", [SCRIPT_PATH], { encoding: "utf8" });
    expect(result.status, "exit code must be non-zero").not.toBe(0);
    const combined = (result.stdout ?? "") + (result.stderr ?? "");
    expect(combined).toMatch(/Usage/i);
    expect(combined).toMatch(/--host/);
    expect(combined).toMatch(/--key-name/);
  });

  // T2 — B1: unknown flag → non-zero exit + "Unknown flag" message
  it("T2: unknown flag exits non-zero and prints 'Unknown flag'", () => {
    const result = spawnSync("bash", [SCRIPT_PATH, "--unknown-flag"], { encoding: "utf8" });
    expect(result.status, "exit code must be non-zero for unknown flag").not.toBe(0);
    const combined = (result.stdout ?? "") + (result.stderr ?? "");
    expect(combined).toMatch(/Unknown flag/i);
  });

  // T3 — B2: non-existent key file → non-zero exit + "ERROR" + "key file" + "not found"
  it("T3: non-existent key file exits non-zero with key-file error", () => {
    const fakePath = `/tmp/definitely-does-not-exist-${Date.now()}.pem`;
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--host", "127.0.0.1", "--key-name", fakePath],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be non-zero for missing key file").not.toBe(0);
    const combined = (result.stdout ?? "") + (result.stderr ?? "");
    expect(combined).toMatch(/ERROR/i);
    expect(combined).toMatch(/key file/i);
    expect(combined).toMatch(/not found/i);
  });

  // T4 — B3+B5+B7: dry-run with real key → exit 0, DRY-RUN, all 4 observable commands
  it("T4: --dry-run exits 0 and prints all 4 observable commands", () => {
    const keyFile = createTempKey();
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--host", "127.0.0.1", "--key-name", keyFile, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "dry-run must exit 0").toBe(0);
    const stdout = result.stdout ?? "";
    expect(stdout).toMatch(/DRY-RUN/);
    // Observable 1: rabbitmqctl list_queues
    expect(stdout).toMatch(/rabbitmqctl list_queues/);
    // Observable 2: Call already in progress OR RetryMessageError
    expect(stdout).toMatch(/Call already in progress|RetryMessageError/);
    // Observable 3: docker stats
    expect(stdout).toMatch(/docker stats/);
    // Observable 4: heartbeatInterval
    expect(stdout).toMatch(/heartbeatInterval/);
  });

  // T5 — B3: SSH options appear in dry-run output
  it("T5: dry-run output includes all required SSH options", () => {
    const keyFile = createTempKey();
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--host", "127.0.0.1", "--key-name", keyFile, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "dry-run must exit 0").toBe(0);
    const stdout = result.stdout ?? "";
    expect(stdout).toMatch(/BatchMode=yes/);
    expect(stdout).toMatch(/StrictHostKeyChecking=no/);
    expect(stdout).toMatch(/ConnectTimeout=10/);
    expect(stdout).toMatch(/LogLevel=ERROR/);
  });

  // T6 — B4: --window value flows through to docker logs --since invocation
  it("T6: --window 60 flows into docker logs --since 60s in dry-run output", () => {
    const keyFile = createTempKey();
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--host", "127.0.0.1", "--key-name", keyFile, "--window", "60", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "dry-run must exit 0 with --window 60").toBe(0);
    const stdout = result.stdout ?? "";
    expect(stdout).toMatch(/--since 60s/);
  });

  // T7 — script existence + executable bit
  it("T7: script file exists and has executable bit set", () => {
    const stats = statSync(SCRIPT_PATH);
    expect(stats.isFile(), "script must be a regular file").toBe(true);
    // Unix executable bit: mode & 0o111 > 0
     
    expect((stats.mode & 0o111) > 0, "script must have executable bit").toBe(true);
  });

  // T8 — B6: static-source assertions on failure-reporting contract
  // (avoids needing a live SSH failure stub while still verifying the contract)
  it("T8: script source contains per-observable failure-reporting contract strings", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");

    // (a) [FAIL] Observable appears at least 4 times (one per observable)
    const failMatches = src.match(/\[FAIL\] Observable/g) ?? [];
    expect(
      failMatches.length,
      "[FAIL] Observable must appear at least 4 times in source (one per observable)",
    ).toBeGreaterThanOrEqual(4);

    // (b) [OK] Observable appears at least 4 times
    const okMatches = src.match(/\[OK\] Observable/g) ?? [];
    expect(
      okMatches.length,
      "[OK] Observable must appear at least 4 times in source (one per observable)",
    ).toBeGreaterThanOrEqual(4);

    // (c) FAILED_OBSERVABLES identifier (the array) is declared in source
    expect(src).toMatch(/FAILED_OBSERVABLES/);

    // (d) Summary block contains the "Failed observables:" string
    expect(src).toMatch(/Failed observables:/);
  });

  // T9 — B8: UTC ISO-8601 timestamp in dry-run opening header
  it("T9: dry-run opening header contains UTC ISO-8601 timestamp", () => {
    const keyFile = createTempKey();
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--host", "127.0.0.1", "--key-name", keyFile, "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "dry-run must exit 0").toBe(0);
    const stdout = result.stdout ?? "";
    // Pattern: YYYY-MM-DDTHH:MM:SSZ (ISO-8601 UTC with Z suffix)
    expect(stdout).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
  });

});
