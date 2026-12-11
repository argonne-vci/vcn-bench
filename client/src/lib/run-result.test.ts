// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Tests for the Result vocabulary (Phase 50 Plan 01 Task 3, PD-50-04).
 * No React — pure derivation, safe to unit test without jsdom.
 */
import { describe, it, expect } from "vitest";
import { deriveRunResult, RESULT_BADGE_CLASSES, type RunResultKind } from "./run-result";

type RunLike = Parameters<typeof deriveRunResult>[0];

function makeRun(overrides: Partial<RunLike>): RunLike {
  return {
    status: "completed",
    metricsJson: null,
    vcnCount: 5,
    durationSeconds: 120,
    ...overrides,
  } as RunLike;
}

describe("deriveRunResult — active statuses", () => {
  it("running -> running / Running", () => {
    expect(deriveRunResult(makeRun({ status: "running" }))).toEqual({ kind: "running", label: "Running" });
  });

  it("pending -> running / Running", () => {
    expect(deriveRunResult(makeRun({ status: "pending" }))).toEqual({ kind: "running", label: "Running" });
  });

  it("enrolling -> running / Running", () => {
    expect(deriveRunResult(makeRun({ status: "enrolling" }))).toEqual({ kind: "running", label: "Running" });
  });
});

describe("deriveRunResult — terminal non-scored statuses", () => {
  it("failed -> errored / Errored", () => {
    expect(deriveRunResult(makeRun({ status: "failed" }))).toEqual({ kind: "errored", label: "Errored" });
  });

  it("cancelled -> cancelled / Cancelled", () => {
    expect(deriveRunResult(makeRun({ status: "cancelled" }))).toEqual({ kind: "cancelled", label: "Cancelled" });
  });
});

describe("deriveRunResult — completed, scorecard-driven", () => {
  it("overall PASS -> pass / Passed", () => {
    const run = makeRun({
      status: "completed",
      metricsJson: { overall: "PASS", categories: { energy: { status: "PASS" } } },
    });
    expect(deriveRunResult(run)).toEqual({ kind: "pass", label: "Passed" });
  });

  it("overall FAIL -> fail / Failed", () => {
    const run = makeRun({
      status: "completed",
      metricsJson: { overall: "FAIL", categories: { energy: { status: "FAIL" } } },
    });
    expect(deriveRunResult(run)).toEqual({ kind: "fail", label: "Failed" });
  });

  it("overall WARN -> warn / Warnings", () => {
    const run = makeRun({
      status: "completed",
      metricsJson: { overall: "WARN", categories: { energy: { status: "WARN" } } },
    });
    expect(deriveRunResult(run)).toEqual({ kind: "warn", label: "Warnings" });
  });

  it("metricsJson null -> unscored / Not scored", () => {
    const run = makeRun({ status: "completed", metricsJson: null });
    expect(deriveRunResult(run)).toEqual({ kind: "unscored", label: "Not scored" });
  });

  it("legacy overall_status fail -> fail / Failed", () => {
    const run = makeRun({
      status: "completed",
      metricsJson: { overall_status: "fail", summary: { pass: 1, total: 2 } },
    });
    expect(deriveRunResult(run)).toEqual({ kind: "fail", label: "Failed" });
  });

  it("never yields Passed unless the scorecard itself says PASS", () => {
    const run = makeRun({
      status: "completed",
      metricsJson: { overall: "FAIL", categories: { energy: { status: "FAIL" } } },
    });
    expect(deriveRunResult(run).label).not.toBe("Passed");
  });
});

describe("RESULT_BADGE_CLASSES", () => {
  it("has an entry for every RunResultKind, including 'never'", () => {
    const kinds: RunResultKind[] = [
      "running", "pass", "fail", "warn", "errored", "cancelled", "unscored", "never",
    ];
    for (const kind of kinds) {
      expect(RESULT_BADGE_CLASSES[kind]).toBeTruthy();
    }
  });
});
