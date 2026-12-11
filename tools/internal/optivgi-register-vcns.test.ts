// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 21 Plan 01 — Vitest coverage for tools/internal/optivgi-register-vcns.sh
//
// Exercises: flag parser validation, VCN ID derivation correctness against
// core/utils/ids.js::generateVcnId(), --dry-run output contract,
// zero-padding (CONN_00001/CONN_01000), --verify-only mode, --check-idempotent,
// idempotency markers, SSH mode presence, comma-formatting, and static source
// contract assertions.
//
// All tests run OFFLINE:
//   - Flag/validation tests use spawnSync with bad args or --dry-run
//   - ID derivation tests compare bash sha256sum output to Node.js crypto
//   - Source assertions use readFileSync for static contract verification
//
// Coverage split (documented as required by 21-01-PLAN.md §Task 1 <action>):
//   - LIVE (not in Vitest): idempotency rerun with real docker/filesystem,
//     --verify-only against a running optivgi-app, EC2 SSH execution.
//     These are exercised in Plan 21-02 Task 1 (operator-supervised EC2 demo).
//   - STATIC (Vitest, offline): derivation correctness, flag validation,
//     source-level contract assertions (idempotency markers, atomic-write
//     tokens, SSH flag set, CONN_XX padding format, comma formatting).
//
// References:
//   - 21-01-PLAN.md Task 1 <behavior> block (T-noargs through T-src-idempotent-marker)
//   - 21-01-PLAN.md Task 4 <behavior> block (T-verify-only-flag through T-src-check-idempotent)
//   - tools/internal/optivgi-register-vcns.sh (script under test)
//   - tools/internal/citrineos-diagnose.test.ts (pattern reference for spawnSync usage)

import { describe, it, expect } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const SCRIPT_PATH = resolve(process.cwd(), "tools/internal/optivgi-register-vcns.sh");

// Helper: compute expected VCN ID using Node.js crypto (matches core/utils/ids.js::generateVcnId())
function expectedVcnId(seed: number, index: number): string {
  const hash = createHash("sha256")
    .update(`vcn_${seed}_${index}`)
    .digest("hex")
    .slice(0, 8);
  return `vcn_${hash}`;
}

// ── Task 1 Tests ──────────────────────────────────────────────────────────────

describe("optivgi-register-vcns.sh — flag validation", () => {

  // T-noargs: no args → usage + non-zero exit (mentions Usage, --vcn-count, --seed)
  it("T-noargs: no args exits non-zero and prints usage with required flags", () => {
    const result = spawnSync("bash", [SCRIPT_PATH], { encoding: "utf8" });
    expect(result.status, "exit code must be non-zero").not.toBe(0);
    const combined = (result.stdout ?? "") + (result.stderr ?? "");
    expect(combined).toMatch(/Usage/i);
    expect(combined).toMatch(/--vcn-count/);
    expect(combined).toMatch(/--seed/);
  });

  // T-bad-seed: non-numeric seed → ERROR + "seed"
  it("T-bad-seed: non-numeric seed exits non-zero with ERROR mentioning seed", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--vcn-count", "10", "--seed", "abc123"],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be non-zero for non-numeric seed").not.toBe(0);
    const combined = (result.stdout ?? "") + (result.stderr ?? "");
    expect(combined).toMatch(/ERROR/i);
    expect(combined).toMatch(/seed/i);
  });

  // T-bad-count-zero: --vcn-count 0 → exit non-zero (count must be ≥1)
  it("T-bad-count-zero: --vcn-count 0 exits non-zero (boundary ≥1 enforced)", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--vcn-count", "0", "--seed", "12345"],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be non-zero for count=0").not.toBe(0);
  });

  // T-bad-count-neg: --vcn-count -5 → exit non-zero (negative rejected by integer check)
  it("T-bad-count-neg: --vcn-count -5 exits non-zero", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--vcn-count", "-5", "--seed", "12345"],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be non-zero for negative count").not.toBe(0);
  });

});

describe("optivgi-register-vcns.sh — VCN ID derivation (dry-run)", () => {

  // T-count-one: count=1, seed=12345 → exactly 1 line, matches Node.js for index 0
  it("T-count-one: --vcn-count 1 dry-run prints exactly 1 ID matching Node.js derivation", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--vcn-count", "1", "--seed", "12345", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be 0").toBe(0);
    const lines = (result.stdout ?? "").trim().split("\n").filter(Boolean);
    expect(lines.length, "must output exactly 1 line").toBe(1);
    expect(lines[0]).toMatch(/^vcn_[0-9a-f]{8}$/);
    expect(lines[0]).toBe(expectedVcnId(12345, 0));
  });

  // T-count-thousand-derivation: count=1000 → 1000 lines, cross-check indexes 0, 1, 5, 999
  it("T-count-thousand-derivation: --vcn-count 1000 dry-run produces 1000 correct IDs", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--vcn-count", "1000", "--seed", "12345", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "exit code must be 0").toBe(0);
    const lines = (result.stdout ?? "").trim().split("\n").filter(Boolean);
    expect(lines.length, "must output exactly 1000 lines").toBe(1000);

    // Verify all lines match the ID format
    for (const line of lines) {
      expect(line).toMatch(/^vcn_[0-9a-f]{8}$/);
    }

    // Cross-check specific indexes against Node.js crypto (same as ids.js)
    const checkIndexes = [0, 1, 5, 999];
    for (const idx of checkIndexes) {
      const expected = expectedVcnId(12345, idx);
      expect(lines[idx], `index ${idx} must match Node.js derivation`).toBe(expected);
    }
  }, 30000); // 30s timeout for 1000-iteration bash loop

});

describe("optivgi-register-vcns.sh — executable bit", () => {

  // T-exec: script has executable bit
  it("T-exec: script file exists and has executable bit set", () => {
    const stats = statSync(SCRIPT_PATH);
    expect(stats.isFile(), "script must be a regular file").toBe(true);
     
    expect((stats.mode & 0o111) > 0, "script must have executable bit").toBe(true);
  });

});

describe("optivgi-register-vcns.sh — static source contract (T-src)", () => {

  // T-src: critical tokens present in source
  it("T-src: source contains all required critical tokens", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    expect(src).toMatch(/sha256sum/);
    expect(src).toMatch(/STATION_IDS/);
    expect(src).toMatch(/CONN_/);
    expect(src).toMatch(/SITE_POWER_LIMIT_KW/);
    expect(src).toMatch(/optivgi-app/);
    expect(src).toMatch(/Evses/);
    expect(src).toMatch(/VCN-BENCH-OPTIVGI-REGISTER BEGIN/);
    expect(src).toMatch(/VCN-BENCH-OPTIVGI-REGISTER END/);
    expect(src).toMatch(/mktemp/);
    expect(src).toMatch(/mv /);
  });

  // T-src-padding: script uses 5-digit zero-padding for CONN_ numbers
  it("T-src-padding: source contains 5-digit zero-padding format for CONN_ numbers", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    // Must have a printf format producing 5-digit padding
    expect(src).toMatch(/%05d/);
  });

  // T-src-ssh-mode: script contains SSH flag set and --ec2 handler
  it("T-src-ssh-mode: source contains SSH BatchMode=yes, StrictHostKeyChecking=no, and --ec2 flag", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    expect(src).toMatch(/BatchMode=yes/);
    expect(src).toMatch(/StrictHostKeyChecking=no/);
    expect(src).toMatch(/--ec2/);
  });

  // T-src-comma-format: script uses comma-separated STATION_IDS assembly
  it("T-src-comma-format: source assembles STATION_IDS with comma-separated formatting", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    // Must use one of: paste -sd,, IFS=, printf '%s,', tr '\n' ',', or += ","
    const hasCommaFormat =
      /paste -sd,/.test(src) ||
      /IFS=,/.test(src) ||
      /printf '[^']*%s[^']*,'/.test(src) ||
      /tr '\\n' ','/.test(src) ||
      /\+=","/.test(src) ||
      /\+= ","/.test(src);
    expect(hasCommaFormat, "must contain comma-separator pattern for STATION_IDS").toBe(true);
  });

  // T-src-idempotent-marker: script contains sed delete pattern for bracketed markers
  it("T-src-idempotent-marker: source contains sed delete for idempotency markers", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    // Must have sed pattern targeting the VCN-BENCH-OPTIVGI-REGISTER markers
    expect(src).toMatch(/VCN-BENCH-OPTIVGI-REGISTER BEGIN.*VCN-BENCH-OPTIVGI-REGISTER END|VCN-BENCH-OPTIVGI-REGISTER BEGIN[\s\S]*VCN-BENCH-OPTIVGI-REGISTER END/);
    // The sed delete pattern
    const hasSedDelete =
      /sed.*VCN-BENCH-OPTIVGI-REGISTER BEGIN/.test(src) &&
      /VCN-BENCH-OPTIVGI-REGISTER END/.test(src);
    expect(hasSedDelete, "must contain sed delete pattern targeting bracketed markers").toBe(true);
  });

});

// ── Task 2 Tests ──────────────────────────────────────────────────────────────

describe("citrineos-init.sh Step 5c integration", () => {

  // Assert citrineos-init.sh contains Step 5c hook
  it("citrineos-init.sh contains Step 5c invoking optivgi-register-vcns.sh with --site-cap-kw 2520", () => {
    const initSrc = readFileSync(
      resolve(process.cwd(), "tools/internal/citrineos-init.sh"),
      "utf8",
    );
    expect(initSrc).toMatch(/Step 5c/);
    expect(initSrc).toMatch(/optivgi-register-vcns\.sh/);
    expect(initSrc).toMatch(/--site-cap-kw 2520/);
  });

  // Assert scenario YAML has REPLACE_WITH_EC2_IP and no hardcoded Phase 20 IP
  it("aggressive-curtailment-1000vcn.yaml contains REPLACE_WITH_EC2_IP and not 3.31.255.103", () => {
    const scenarioSrc = readFileSync(
      resolve(process.cwd(), "scenarios/v1.3-demo/aggressive-curtailment-1000vcn.yaml"),
      "utf8",
    );
    expect(scenarioSrc).toMatch(/REPLACE_WITH_EC2_IP/);
    expect(scenarioSrc).not.toMatch(/3\.31\.255\.103/);
  });

  // ── Release disclosure guard ────────────────────────────────────────────
  //
  // The test above checks ONE file against ONE dead IP, which is false
  // assurance (F080): its four sibling scenarios hardcoded a live GovCloud
  // address the whole time it was green.
  // Scrubbed 2026-09-22 ahead of the public release.
  //
  // This one is a policy, not a blocklist. It scans every shipped file for ANY
  // routable IPv4 literal and for the operator's private key path, so a new
  // file with a new address fails too. Named exceptions below are the only
  // way through, and each needs a reason.
  it("no shipped file leaks a routable IP or a private key path", () => {
    const ROOTS = ["scenarios", "docs", "tools", "server", "client", "adapters", "core", "metrics", "shared"];
    // RFC 5737 TEST-NET, RFC 1918 private, loopback, link-local, multicast.
    // These are safe to publish; a routable public address is not.
    const ALLOWED = /^(0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|22[4-9]\.|2[3-5]\d\.|198\.51\.100\.|203\.0\.113\.|192\.0\.2\.)/;
    // Only a host position counts as disclosure: after a scheme, after `@`, or
    // as an ssh/scp target. A bare dotted quad in prose is usually a version
    // string — "OCPP 1.6.0.1" is a valid-looking IPv4 and is not an address.
    const HOST_IPV4 = /(?:\/\/|@|\bssh\s+[^\n]*?\s)((?:\d{1,3}\.){3}\d{1,3})/g;
    // A concrete key file the operator owns — needs a path separator and must
    // not already be a placeholder or a generated temp path.
    const KEY_PATH = /(?:~|\$HOME|\/[\w.-]+)\/[\w.-]*\.pem\b/g;
    // `key.pem` and `path/to/...` are generic placeholders, never an operator key.
    const KEY_OK = /\$EC2_KEY_PEM|<[^>]*>|\$\{|\/tmp\/|\.tmp-test-|\/key\.pem$|path\/to\//;

    const tracked = execFileSync("git", ["ls-files", ...ROOTS], { encoding: "utf-8" })
      .split("\n")
      .filter(Boolean)
      .filter((f) => !/\.(png|jpg|jpeg|gif|zip|pdf|ico|woff2?)$/i.test(f))
      // This file necessarily contains the patterns it asserts about.
      .filter((f) => f !== "tools/internal/optivgi-register-vcns.test.ts");

    const offenders: string[] = [];
    for (const file of tracked) {
      let src: string;
      try { src = readFileSync(resolve(process.cwd(), file), "utf-8"); } catch { continue; }

      for (const m of src.matchAll(HOST_IPV4)) {
        const ip = m[1];
        if (ip.split(".").some((o) => Number(o) > 255)) continue;
        if (ALLOWED.test(ip)) continue;
        offenders.push(`${file}: ${ip}`);
      }
      for (const m of src.matchAll(KEY_PATH)) {
        if (KEY_OK.test(m[0])) continue;
        offenders.push(`${file}: ${m[0]}`);
      }
    }

    expect(offenders).toEqual([]);
  });

});

// ── Task 4 Tests ──────────────────────────────────────────────────────────────

describe("optivgi-register-vcns.sh — --verify-only mode", () => {

  // T-verify-only-flag: combining --verify-only with --dry-run must be rejected
  it("T-verify-only-flag: combining --verify-only with --dry-run exits non-zero (mutually exclusive)", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--verify-only", "--vcn-count", "1000", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(result.status, "combining --verify-only and --dry-run must exit non-zero").not.toBe(0);
  });

  // T-verify-only-noargs: --verify-only without --vcn-count exits non-zero
  it("T-verify-only-noargs: --verify-only without --vcn-count exits non-zero", () => {
    const result = spawnSync(
      "bash",
      [SCRIPT_PATH, "--verify-only"],
      { encoding: "utf8" },
    );
    expect(result.status, "--verify-only without --vcn-count must exit non-zero").not.toBe(0);
  });

  // T-src-verify-only: source contains --verify-only handler and Check A/B patterns
  it("T-src-verify-only: source contains --verify-only handler with Check A and Check B patterns", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    expect(src).toMatch(/--verify-only/);
    // Check A: printenv | grep -c '^CONN_'
    const hasCheckA =
      /printenv.*CONN_/.test(src) ||
      /docker exec optivgi-app printenv/.test(src);
    expect(hasCheckA, "must contain Check A: docker exec optivgi-app printenv CONN_ count pattern").toBe(true);
    // Check B: docker logs grep for connector loading
    expect(src).toMatch(/Loaded.*connector|connector.*loaded/);
  });

  // T-src-check-idempotent: source contains --check-idempotent handler
  it("T-src-check-idempotent: source contains --check-idempotent flag handler", () => {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    expect(src).toMatch(/--check-idempotent/);
  });

});
