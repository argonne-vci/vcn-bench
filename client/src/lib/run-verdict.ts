// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Pure derivation helpers for the Run Detail verdict band and KPI strip
 * (RUNDET-01, planner decision PD-11). No React — safe to unit test without
 * jsdom.
 *
 * PD-11 tones: overall PASS -> "Passed" (status-pass), FAIL -> "Failed"
 * (status-fail), WARN -> "Warnings" (status-warn); legacy overall_status
 * pass/fail/n-a -> Passed/Failed/"Not scored"; no scorecard -> neutral,
 * "Running" for an active run else "Not scored". The word "Passed" must never
 * render unless the scorecard itself says PASS (the must_haves prohibition).
 */
import { CATEGORY_LABELS } from "@/components/run/scorecard-categories";
import { formatDuration, MISSING_DASH } from "@/lib/format";

export type VerdictTone = "pass" | "fail" | "warn" | "none";

export interface VerdictResult {
  tone: VerdictTone;
  word: string;
  line: string;
  failNames: string[];
  firstFailReason: string | null;
}

export interface DeriveVerdictOptions {
  vcnCount: number;
  durationSeconds: number | null;
  isActiveRun: boolean;
}

interface NewScorecardLike {
  overall: "PASS" | "WARN" | "FAIL" | string;
  categories: Record<string, { status: string; reason?: unknown; [key: string]: unknown }>;
  critical_failures?: unknown;
}

interface LegacyScorecardLike {
  overall_status: string;
  summary?: { pass?: number; total?: number; [key: string]: unknown };
}

function isNewScorecardLike(s: unknown): s is NewScorecardLike {
  return typeof s === "object" && s !== null && "categories" in s && typeof (s as { categories?: unknown }).categories === "object";
}

function isLegacyScorecardLike(s: unknown): s is LegacyScorecardLike {
  return typeof s === "object" && s !== null && "overall_status" in s && !("categories" in s);
}

/** `"platform_health"` -> `"Platform health"` — first word keeps CATEGORY_LABELS' casing, the rest lower-cases. */
export function sentenceCaseCategory(key: string): string {
  const label = CATEGORY_LABELS[key] ?? key;
  const words = label.split(" ");
  if (words.length === 0) return label;
  return [words[0], ...words.slice(1).map((w) => w.toLowerCase())].join(" ");
}

/** `"3 min 39 s"` -> `{value:"3", unit:"min 39 s"}`; the em dash -> null. */
export function splitDurationParts(formatted: string): { value: string; unit: string } | null {
  if (formatted === MISSING_DASH) return null;
  const spaceIndex = formatted.indexOf(" ");
  if (spaceIndex === -1) return { value: formatted, unit: "" };
  return { value: formatted.slice(0, spaceIndex), unit: formatted.slice(spaceIndex + 1) };
}

function noneVerdict(line: string, word = "Not scored"): VerdictResult {
  return { tone: "none", word, line, failNames: [], firstFailReason: null };
}

export function deriveVerdict(scorecard: unknown, opts: DeriveVerdictOptions): VerdictResult {
  if (isNewScorecardLike(scorecard)) {
    const categories = scorecard.categories;
    const keys = Object.keys(categories);
    const total = keys.length;
    const passedCount = keys.filter((k) => categories[k]?.status === "PASS").length;
    const failKeys = keys.filter((k) => categories[k]?.status === "FAIL");
    const warnKeys = keys.filter((k) => categories[k]?.status === "WARN");
    const failNames = failKeys.map(sentenceCaseCategory);
    const warnNames = warnKeys.map(sentenceCaseCategory);

    let firstFailReason: string | null = null;
    for (const k of failKeys) {
      const reason = categories[k]?.reason;
      if (typeof reason === "string") {
        firstFailReason = reason;
        break;
      }
    }
    if (firstFailReason === null && Array.isArray(scorecard.critical_failures) && scorecard.critical_failures.length > 0) {
      const first = scorecard.critical_failures[0];
      firstFailReason = typeof first === "string" ? first : null;
    }

    if (scorecard.overall === "PASS") {
      const durationClause = formatDuration(opts.durationSeconds);
      return {
        tone: "pass",
        word: "Passed",
        line: `All ${total} metric group${total === 1 ? "" : "s"} passed with ${opts.vcnCount} VCNs over ${durationClause}.`,
        failNames,
        firstFailReason,
      };
    }
    if (scorecard.overall === "FAIL") {
      return {
        tone: "fail",
        word: "Failed",
        line: `${passedCount} of ${total} metric groups passed. ${failNames.join(", ")} failed.`,
        failNames,
        firstFailReason,
      };
    }
    if (scorecard.overall === "WARN") {
      const verb = warnNames.length === 1 ? "needs" : "need";
      return {
        tone: "warn",
        word: "Warnings",
        line: `${passedCount} of ${total} metric groups passed. ${warnNames.join(", ")} ${verb} attention.`,
        failNames,
        firstFailReason,
      };
    }
    return noneVerdict("This run has no scorecard.");
  }

  if (isLegacyScorecardLike(scorecard)) {
    const summary = scorecard.summary ?? {};
    const pass = summary.pass ?? 0;
    const total = summary.total ?? 0;
    if (scorecard.overall_status === "pass") {
      return {
        tone: "pass",
        word: "Passed",
        line: `${pass} of ${total} metrics passed.`,
        failNames: [],
        firstFailReason: null,
      };
    }
    if (scorecard.overall_status === "fail") {
      return {
        tone: "fail",
        word: "Failed",
        line: `${pass} of ${total} metrics passed.`,
        failNames: [],
        firstFailReason: null,
      };
    }
    return noneVerdict("This run has no scorecard.");
  }

  if (scorecard == null) {
    return opts.isActiveRun
      ? noneVerdict("Scoring runs when the run finishes.", "Running")
      : noneVerdict("This run has no scorecard.");
  }

  return noneVerdict("This run has no scorecard.");
}
