// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Tests for the Run Detail verdict/KPI pure helpers (RUNDET-01, PD-11).
 * No jsdom needed — these are pure functions.
 */
import { describe, it, expect } from "vitest";
import { MISSING_DASH } from "@/lib/format";
import { deriveVerdict, sentenceCaseCategory, splitDurationParts } from "./run-verdict";

function sixCategoriesAllPass(overrides: Record<string, { status: string; reason?: string }>) {
  const base = {
    reliability: { status: "PASS" },
    responsiveness: { status: "PASS" },
    fleet_performance: { status: "PASS" },
    energy: { status: "PASS" },
    interoperability: { status: "PASS" },
    platform_health: { status: "PASS" },
  };
  return { ...base, ...overrides };
}

describe("deriveVerdict — NewScorecard", () => {
  it("overall PASS with 6 categories", () => {
    const scorecard = {
      overall: "PASS",
      categories: sixCategoriesAllPass({}),
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.tone).toBe("pass");
    expect(result.word).toBe("Passed");
    expect(result.line).toBe("All 6 metric groups passed with 20 VCNs over 3 min 39 s.");
  });

  it("overall FAIL with fleet_performance FAIL", () => {
    const scorecard = {
      overall: "FAIL",
      categories: sixCategoriesAllPass({ fleet_performance: { status: "FAIL" } }),
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.tone).toBe("fail");
    expect(result.word).toBe("Failed");
    expect(result.line).toBe("5 of 6 metric groups passed. Fleet performance failed.");
    expect(result.failNames).toEqual(["Fleet performance"]);
  });

  it("overall WARN with energy WARN", () => {
    const scorecard = {
      overall: "WARN",
      categories: sixCategoriesAllPass({ energy: { status: "WARN" } }),
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.tone).toBe("warn");
    expect(result.word).toBe("Warnings");
    expect(result.line).toBe("5 of 6 metric groups passed. Energy needs attention.");
  });

  it("firstFailReason prefers the FAIL category's own reason field", () => {
    const scorecard = {
      overall: "FAIL",
      categories: sixCategoriesAllPass({ fleet_performance: { status: "FAIL", reason: "Bid fulfillment below threshold" } }),
      critical_failures: ["some other critical failure"],
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.firstFailReason).toBe("Bid fulfillment below threshold");
  });

  it("firstFailReason falls back to the first critical_failures entry when no category reason exists", () => {
    const scorecard = {
      overall: "FAIL",
      categories: sixCategoriesAllPass({ fleet_performance: { status: "FAIL" } }),
      critical_failures: ["Fleet performance breached site cap"],
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.firstFailReason).toBe("Fleet performance breached site cap");
  });

  it("firstFailReason is null when neither a category reason nor critical_failures exist", () => {
    const scorecard = {
      overall: "FAIL",
      categories: sixCategoriesAllPass({ fleet_performance: { status: "FAIL" } }),
      critical_failures: [],
    };
    const result = deriveVerdict(scorecard, { vcnCount: 20, durationSeconds: 219, isActiveRun: false });
    expect(result.firstFailReason).toBeNull();
  });
});

describe("deriveVerdict — legacy scorecard", () => {
  it('legacy {overall_status:"pass", summary:{pass:3,total:3}} -> "Passed" with "3 of 3 metrics passed."', () => {
    const scorecard = { overall_status: "pass", summary: { pass: 3, total: 3 } };
    const result = deriveVerdict(scorecard, { vcnCount: 3, durationSeconds: 60, isActiveRun: false });
    expect(result.tone).toBe("pass");
    expect(result.word).toBe("Passed");
    expect(result.line).toBe("3 of 3 metrics passed.");
  });

  it('legacy overall_status "n/a" -> tone "none", word "Not scored"', () => {
    const scorecard = { overall_status: "n/a", summary: { pass: 0, total: 0 } };
    const result = deriveVerdict(scorecard, { vcnCount: 3, durationSeconds: 60, isActiveRun: false });
    expect(result.tone).toBe("none");
    expect(result.word).toBe("Not scored");
  });
});

describe("deriveVerdict — no scorecard", () => {
  it("null scorecard + isActiveRun -> tone none, word Running", () => {
    const result = deriveVerdict(null, { vcnCount: 3, durationSeconds: null, isActiveRun: true });
    expect(result.tone).toBe("none");
    expect(result.word).toBe("Running");
    expect(result.line).toBe("Scoring runs when the run finishes.");
  });

  it("null scorecard + not active -> tone none, word Not scored", () => {
    const result = deriveVerdict(null, { vcnCount: 3, durationSeconds: null, isActiveRun: false });
    expect(result.tone).toBe("none");
    expect(result.word).toBe("Not scored");
    expect(result.line).toBe("This run has no scorecard.");
  });
});

describe("deriveVerdict — prohibition", () => {
  it('never yields word "Passed" unless overall is PASS / overall_status is "pass"', () => {
    const fail = deriveVerdict(
      { overall: "FAIL", categories: sixCategoriesAllPass({ energy: { status: "FAIL" } }) },
      { vcnCount: 1, durationSeconds: 1, isActiveRun: false },
    );
    expect(fail.word).not.toBe("Passed");

    const warn = deriveVerdict(
      { overall: "WARN", categories: sixCategoriesAllPass({ energy: { status: "WARN" } }) },
      { vcnCount: 1, durationSeconds: 1, isActiveRun: false },
    );
    expect(warn.word).not.toBe("Passed");

    const legacyFail = deriveVerdict(
      { overall_status: "fail", summary: { pass: 0, total: 1 } },
      { vcnCount: 1, durationSeconds: 1, isActiveRun: false },
    );
    expect(legacyFail.word).not.toBe("Passed");

    const unscored = deriveVerdict(null, { vcnCount: 1, durationSeconds: 1, isActiveRun: false });
    expect(unscored.word).not.toBe("Passed");
  });
});

describe("splitDurationParts", () => {
  it('"3 min 39 s" -> {value:"3", unit:"min 39 s"}', () => {
    expect(splitDurationParts("3 min 39 s")).toEqual({ value: "3", unit: "min 39 s" });
  });

  it('"45 s" -> {value:"45", unit:"s"}', () => {
    expect(splitDurationParts("45 s")).toEqual({ value: "45", unit: "s" });
  });

  it("MISSING_DASH -> null", () => {
    expect(splitDurationParts(MISSING_DASH)).toBeNull();
  });
});

describe("sentenceCaseCategory", () => {
  it('"platform_health" -> "Platform health"', () => {
    expect(sentenceCaseCategory("platform_health")).toBe("Platform health");
  });

  it('"fleet_performance" -> "Fleet performance"', () => {
    expect(sentenceCaseCategory("fleet_performance")).toBe("Fleet performance");
  });
});
