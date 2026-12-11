// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Result vocabulary — Phase 50 Plan 01 Task 3 (PD-50-04).
 *
 * Pure derivation, no React — safe to unit test without jsdom. Maps a run to
 * the reference Result vocabulary (`Runs v3.dc.html` JS line 146's RES map,
 * plus PD-11's "Warnings"): active statuses render "Running", "failed"
 * renders "Errored", "cancelled" renders "Cancelled", and "completed" delegates
 * to the existing `deriveVerdict` so "Passed" never renders unless the
 * scorecard itself says PASS.
 */
import { deriveVerdict } from "@/lib/run-verdict";
import type { Run } from "@shared/schema";

export type RunResultKind =
  | "running"
  | "pass"
  | "fail"
  | "warn"
  | "errored"
  | "cancelled"
  | "unscored"
  | "never";

export interface RunResult {
  kind: RunResultKind;
  label: string;
}

/** v3 badge tone classes, transcribed from Runs v3.dc.html:146 / Scenarios v3.dc.html:99 R.none. */
export const RESULT_BADGE_CLASSES: Record<RunResultKind, string> = {
  running: "bg-text-1 text-bg-page border-text-1",
  pass: "bg-status-pass-bg text-status-pass border-transparent",
  fail: "bg-status-fail-bg text-status-fail-text border-transparent",
  warn: "bg-transparent text-status-warn border-status-warn",
  errored: "bg-transparent text-status-fail-text border-status-fail",
  cancelled: "bg-surface-3 text-text-3 border-surface-3",
  unscored: "bg-transparent text-text-3 border-line-4",
  // "Never run" — a scenario with no runs at all, not a run status. Kept here
  // so every RunResultKind consumer (e.g. a Scenarios-list badge) has one map.
  never: "bg-surface-3 text-text-3 border-surface-3",
};

const RUNNING_STATUSES = new Set(["pending", "enrolling", "running"]);

export function deriveRunResult(
  run: Pick<Run, "status" | "metricsJson" | "vcnCount" | "durationSeconds">,
): RunResult {
  if (RUNNING_STATUSES.has(run.status)) {
    return { kind: "running", label: "Running" };
  }
  if (run.status === "failed") {
    return { kind: "errored", label: "Errored" };
  }
  if (run.status === "cancelled") {
    return { kind: "cancelled", label: "Cancelled" };
  }

  // "completed" (or any other terminal status) — never fabricate a verdict;
  // delegate to the same deriveVerdict Run Detail already uses so "Passed"
  // can only ever come from the scorecard itself saying PASS.
  const verdict = deriveVerdict(run.metricsJson, {
    vcnCount: run.vcnCount,
    durationSeconds: run.durationSeconds,
    isActiveRun: false,
  });

  switch (verdict.tone) {
    case "pass":
      return { kind: "pass", label: "Passed" };
    case "fail":
      return { kind: "fail", label: "Failed" };
    case "warn":
      return { kind: "warn", label: "Warnings" };
    default:
      return { kind: "unscored", label: "Not scored" };
  }
}
