// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi } from "vitest";
import { resolveAppVersion, APP_VERSION } from "./appVersion.js";

describe("resolveAppVersion", () => {
  it("tier 1: returns APP_VERSION verbatim and consults no other tier", () => {
    const runGit = vi.fn();
    const result = resolveAppVersion({
      env: { APP_VERSION: "9.9.9-test" },
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("9.9.9-test");
    expect(runGit).not.toHaveBeenCalled();
  });

  it("tier 2: returns {version}+{bakedSha} and never spawns a child process", () => {
    const runGit = vi.fn();
    const result = resolveAppVersion({
      env: { VCN_BENCH_BUILD_SHA: "abc1234" },
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("1.0.0+abc1234");
    expect(runGit).not.toHaveBeenCalled();
  });

  it("tier 3: returns {version}+{shortSha} on a clean tree", () => {
    const runGit = vi.fn((args: string[]) => {
      if (args[0] === "rev-parse") return "def5678";
      if (args[0] === "status") return "";
      return null;
    });
    const result = resolveAppVersion({
      env: {},
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("1.0.0+def5678");
  });

  it("tier 3: appends -dirty when the working tree is dirty", () => {
    const runGit = vi.fn((args: string[]) => {
      if (args[0] === "rev-parse") return "def5678";
      if (args[0] === "status") return " M server/appVersion.ts";
      return null;
    });
    const result = resolveAppVersion({
      env: {},
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("1.0.0+def5678-dirty");
  });

  it("tier 4: returns the literal 'unknown' when every git call throws/fails (git-absent path)", () => {
    const runGit = vi.fn(() => null);
    const result = resolveAppVersion({
      env: {},
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("unknown");
  });

  it("tier 4: returns 'unknown' when git returns a non-zero exit status", () => {
    // A runGit implementation that mirrors the guarded defaultRunGit contract:
    // non-zero exit is folded into `null` before it ever reaches the resolver.
    const runGit = vi.fn(() => null);
    const result = resolveAppVersion({
      env: {},
      runGit,
      packageVersion: "1.0.0",
    });
    expect(result).toBe("unknown");
  });

  it("does not throw and does not propagate an error when git is unavailable", () => {
    expect(() =>
      resolveAppVersion({
        env: {},
        runGit: () => null,
        packageVersion: "1.0.0",
      }),
    ).not.toThrow();
  });

  it("APP_VERSION is a non-empty string, resolved once at module load", () => {
    expect(typeof APP_VERSION).toBe("string");
    expect(APP_VERSION.length).toBeGreaterThan(0);
  });
});
