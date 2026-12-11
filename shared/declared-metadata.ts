// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 42 — operator-declared run metadata: shared caps, display labels and
 * write-time normalisation.
 *
 * Imported by BOTH the `POST /api/runs` path (plan 42-02) and the
 * `PATCH /api/runs/:id/metadata` path (plan 42-03), and by the client. It must
 * therefore stay free of any `server/`-only import.
 *
 * Normalisation happens on WRITE, never at display time (D-11). A tag stored as
 * `Scale` and another stored as `scale` are two rows to an equality filter, so
 * the run-list tag filter in plan 42-03 breaks for whichever write path skips
 * this module.
 */

import type { OperatorMetadata } from "./schema.js";

/** Maximum number of tags on one run (42-UI-SPEC Tag Chip Contract). */
export const MAX_TAGS = 10;

/** Maximum characters in one tag (42-UI-SPEC Tag Chip Contract). */
export const MAX_TAG_LENGTH = 30;

/** The nine declared field keys, in the order the UI renders them. */
export type DeclaredFieldKey =
  | "label"
  | "csmsProduct"
  | "csmsVersion"
  | "environment"
  | "tags"
  | "algorithm"
  | "ticket"
  | "operator"
  | "notes";

/**
 * Display labels, locked by the 42-UI-SPEC Copywriting Contract. Every surface
 * reads them from here so the four surfaces cannot drift apart.
 */
export const DECLARED_FIELD_LABELS: Record<DeclaredFieldKey, string> = {
  label: "Label",
  csmsProduct: "CSMS Product",
  csmsVersion: "CSMS Version",
  environment: "Environment",
  tags: "Tags",
  algorithm: "Algorithm",
  ticket: "Ticket",
  operator: "Operator",
  notes: "Notes",
};

/**
 * Character caps for the eight free-text declared fields. Single source of
 * truth: the zod chains in `shared/schema.ts` read these, and the client form
 * reads them for its `maxLength` attributes. Before this existed the client
 * carried its own copy with a "change it here too" comment, which is exactly
 * how the two sides drift apart.
 */
export const DECLARED_FIELD_MAX_LENGTH = {
  label: 200,
  csmsProduct: 100,
  csmsVersion: 50,
  environment: 200,
  algorithm: 500,
  ticket: 200,
  operator: 200,
  notes: 5000,
} as const satisfies Record<Exclude<DeclaredFieldKey, "tags">, number>;

/**
 * Lowercase, trim, drop empties and deduplicate, preserving first-seen order.
 * Order is preserved rather than sorted so the operator's own grouping survives
 * the round trip.
 */
export function normalizeTags(tags: readonly string[] | undefined | null): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/** The declared half of a create/update request, before normalisation. */
export interface DeclaredMetadataInput {
  label?: string | null;
  csmsProduct?: string | null;
  csmsVersion?: string | null;
  environment?: string | null;
  tags?: readonly string[] | null;
  operatorMetadata?: OperatorMetadata | null;
}

/** The same shape after normalisation — blank values are omitted, not blank. */
export interface NormalizedDeclaredMetadata {
  label?: string;
  csmsProduct?: string;
  csmsVersion?: string;
  environment?: string;
  tags?: string[];
  operatorMetadata?: OperatorMetadata;
}

const SCALAR_KEYS = ["label", "csmsProduct", "csmsVersion", "environment"] as const;
const METADATA_KEYS = ["algorithm", "ticket", "operator", "notes"] as const;

/**
 * Trim every scalar, normalise tags, and drop anything that trims to empty.
 *
 * A key that trims away is OMITTED rather than stored as `""`, so an empty
 * string never reaches the database and no surface has to decide whether `""`
 * means "declared as blank" or "not declared". An explicitly empty `tags: []`
 * IS preserved — that is a deliberate clear, not an absent field.
 */
export function normalizeDeclaredMetadata(
  input: DeclaredMetadataInput,
): NormalizedDeclaredMetadata {
  const out: NormalizedDeclaredMetadata = {};

  for (const key of SCALAR_KEYS) {
    const value = input[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) out[key] = trimmed;
  }

  if (input.tags != null) {
    out.tags = normalizeTags(input.tags);
  }

  if (input.operatorMetadata != null) {
    const meta: OperatorMetadata = {};
    for (const key of METADATA_KEYS) {
      const value = input.operatorMetadata[key];
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed) meta[key] = trimmed;
    }
    if (Object.keys(meta).length > 0) out.operatorMetadata = meta;
  }

  return out;
}
