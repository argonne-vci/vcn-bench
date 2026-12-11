// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The declared-metadata diff for the run-compare page (RDECL-07, plan 42-09).
 *
 * A diff that lists everything is not a diff. This returns ONLY the declared
 * fields that are not identical across the selected runs, so the compare view
 * can print the sentence the requirement was written for: "these two runs
 * differ only in CSMS version".
 *
 * Deliberately free of any React import. The tag-set rule (D-21) is the part
 * most likely to regress into an array comparison, and it is proven here
 * without a browser environment. Rendering decisions live in the page; the
 * comparison lives here.
 */
import {
  DECLARED_FIELD_LABELS,
  type DeclaredFieldKey,
} from "@shared/declared-metadata";
import type { OperatorMetadata } from "@shared/schema";

/**
 * The structural slice of a run this module reads. Typed structurally rather
 * than as `Run` so the test can build a fixture without the thirty measured
 * columns that have nothing to do with a declared diff.
 */
export interface DeclaredRunLike {
  id: string;
  label?: string | null;
  csmsProduct?: string | null;
  csmsVersion?: string | null;
  environment?: string | null;
  tags?: readonly string[] | null;
  operatorMetadata?: OperatorMetadata | null;
}

/** One run's side of a differing field. */
export interface DeclaredDiffCell {
  runId: string;
  /**
   * The declared text. ABSENT — not an empty string — when this run did not
   * declare the field, so the caller renders the em dash rather than a blank.
   */
  value?: string;
  /**
   * Present only on the tags row: this run's FULL tag set, never a delta, so
   * the reader sees what each run actually carried.
   */
  tags?: string[];
}

/** One differing declared field, with one cell per run in caller order. */
export interface DeclaredDiffRow {
  key: DeclaredFieldKey;
  label: string;
  values: DeclaredDiffCell[];
}

/** The four keys that live inside the `operatorMetadata` jsonb column. */
const METADATA_KEYS = ["algorithm", "ticket", "operator", "notes"] as const;
type MetadataKey = (typeof METADATA_KEYS)[number];

function isMetadataKey(key: DeclaredFieldKey): key is MetadataKey {
  return (METADATA_KEYS as readonly string[]).includes(key);
}

/**
 * The nine keys in the order the UI renders them. Derived from the label map
 * rather than retyped, so a field added there cannot be silently skipped here.
 */
const FIELD_ORDER = Object.keys(DECLARED_FIELD_LABELS) as DeclaredFieldKey[];

/** Blank, whitespace, null and undefined all mean "not declared". */
function scalarOf(run: DeclaredRunLike, key: DeclaredFieldKey): string | undefined {
  const raw = isMetadataKey(key)
    ? run.operatorMetadata?.[key]
    : (run[key as "label" | "csmsProduct" | "csmsVersion" | "environment"] ?? undefined);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** A run's tags as a deduplicated list, preserving the operator's own order. */
function tagsOf(run: DeclaredRunLike): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of run.tags ?? []) {
    const tag = typeof raw === "string" ? raw.trim() : "";
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/**
 * The order-independent identity of a tag list. Two runs tagged the same way
 * in a different insertion order are NOT different runs, so sort a copy for
 * the comparison while the displayed list keeps the operator's order.
 */
function tagSetKey(tags: string[]): string {
  return [...tags].sort().join(" ");
}

/**
 * Compare the declared metadata of the selected runs and return one row per
 * field that is not identical across all of them, in the documented field
 * order. At most nine rows, whatever the run count. Fewer than two runs is
 * nothing to compare, so the result is empty.
 */
export function diffDeclaredMetadata(runs: readonly DeclaredRunLike[]): DeclaredDiffRow[] {
  if (runs.length < 2) return [];

  const rows: DeclaredDiffRow[] = [];

  for (const key of FIELD_ORDER) {
    if (key === "tags") {
      const perRun = runs.map((run) => tagsOf(run));
      const first = tagSetKey(perRun[0]);
      const differs = perRun.some((tags) => tagSetKey(tags) !== first);
      if (!differs) continue;
      rows.push({
        key,
        label: DECLARED_FIELD_LABELS[key],
        values: runs.map((run, i) => ({ runId: run.id, tags: perRun[i] })),
      });
      continue;
    }

    const perRun = runs.map((run) => scalarOf(run, key));
    const differs = perRun.some((value) => value !== perRun[0]);
    if (!differs) continue;
    rows.push({
      key,
      label: DECLARED_FIELD_LABELS[key],
      values: runs.map((run, i) =>
        perRun[i] === undefined ? { runId: run.id } : { runId: run.id, value: perRun[i] },
      ),
    });
  }

  return rows;
}
