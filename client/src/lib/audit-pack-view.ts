// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * audit-pack-view.ts — Phase 50 Plan 08 Task 2 (AUDIT-01, RESP-02).
 *
 * Pure view helpers for the Audit Packs v3 screen: per-file descriptions
 * (transcribed from `Audit Packs v3.dc.html`'s NEW/OLD lists), byte
 * formatting, changed-first sorting, and upload-error classification (both
 * the client-side pre-checks and the server's error codes map to the same
 * three canonical copies).
 */

/** The server's own upload cap (AUDIT_UPLOAD_LIMIT_MB in server/routes.ts), in bytes. */
export const AUDIT_UPLOAD_LIMIT_BYTES = 200 * 1024 * 1024;

/**
 * Transcribed from `Audit Packs v3.dc.html`'s NEW/OLD lists (JS lines
 * 128-129) — keyed by basename only, so the same description applies
 * regardless of which directory a file lives under in a given pack.
 */
const PACK_FILE_DESCRIPTIONS: Record<string, string> = {
  "ai-summary.json": "AI analysis text",
  "chart_fleet_p720.json": "Fleet power chart data",
  "chart_pervcn_p3000.json": "Per-VCN power chart data",
  "scorecard.json": "Metric results and verdict",
  "resolved_scenario.json": "Scenario with every default filled in",
  "run_manifest.json": "Run ID, timing, versions, declared metadata",
  "scenario.yaml": "Scenario as written",
  "events.jsonl": "Every OCPP message and sample",
  "runtime_metrics.json": "Bench process metrics",
};

export interface PackFileDescription {
  /** Everything up to and including the final "/", or "" at pack root. */
  dir: string;
  /** The filename alone. */
  base: string;
  /** One-line description, or "Pack file" for an unrecognized name. */
  what: string;
}

/** Split a pack-relative path into dir/base and attach its known description. */
export function describePackFile(path: string): PackFileDescription {
  const idx = path.lastIndexOf("/");
  const dir = idx === -1 ? "" : path.slice(0, idx + 1);
  const base = idx === -1 ? path : path.slice(idx + 1);
  return { dir, base, what: PACK_FILE_DESCRIPTIONS[base] ?? "Pack file" };
}

/**
 * Human file size: whole KB below 1 MB (never a decimal), one decimal place
 * in MB above that, with a trailing ".0" trimmed so a whole-MB value reads
 * "246 MB" rather than "246.0 MB" (matching the reference's hand-written
 * literal sizes, e.g. "18.4 MB" / "12.0 MB" → "12 MB" under this rule).
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  const trimmed = mb.endsWith(".0") ? mb.slice(0, -2) : mb;
  return `${trimmed} MB`;
}

/**
 * Changed files first, stable within each group — matches the reference's
 * `files.sort((a,b)=>b.mm-a.mm)` (Audit Packs v3.dc.html JS line 135).
 */
export function sortFilesChangedFirst<T extends { match: boolean }>(files: T[]): T[] {
  const changed = files.filter((f) => !f.match);
  const matched = files.filter((f) => f.match);
  return [...changed, ...matched];
}

export interface UploadErrorClassification {
  title: string;
  body: string;
}

const WRONG_TYPE: UploadErrorClassification = {
  title: "That file isn't a .zip",
  body: "Audit packs are .zip files. Download one from a run's Run detail page.",
};

const NOT_AUDIT_PACK: UploadErrorClassification = {
  title: "This zip isn't an audit pack",
  body: "It has no checksums.txt, so there's nothing to check the files against.",
};

function tooLarge(size: number | undefined): UploadErrorClassification {
  return {
    title: size !== undefined ? `File is too large (${formatBytes(size)})` : "File is too large",
    body: "Audit packs can be up to 200 MB.",
  };
}

/**
 * Classify an upload problem into the exact reference copy (title + one-line
 * fix sentence). Covers both the client-side pre-checks (by `name`/`size`,
 * run BEFORE any request per the plan) and the server's own error codes
 * (`NOT_AUDIT_PACK` / `FILE_TOO_LARGE` / `INVALID_FILE_TYPE`), which map to
 * the identical copy so the user sees the same message either way. Any other
 * server code falls back to a generic title with the server's own message.
 */
export function classifyUploadError(input: {
  name?: string;
  size?: number;
  code?: string;
  message?: string;
}): UploadErrorClassification {
  if (input.code === "INVALID_FILE_TYPE") return WRONG_TYPE;
  if (input.code === "FILE_TOO_LARGE") return tooLarge(input.size);
  if (input.code === "NOT_AUDIT_PACK") return NOT_AUDIT_PACK;
  if (input.code) {
    return { title: "This zip can't be checked", body: input.message ?? "" };
  }
  if (input.name && !input.name.toLowerCase().endsWith(".zip")) return WRONG_TYPE;
  if (input.size !== undefined && input.size > AUDIT_UPLOAD_LIMIT_BYTES) return tooLarge(input.size);
  return { title: "This zip can't be checked", body: input.message ?? "" };
}
