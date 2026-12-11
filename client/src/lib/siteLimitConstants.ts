// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Site Limit Constants — single source of truth for site-limit magic strings and defaults.
 *
 * REVIEWS MED #6: Both Gemini and Codex reviewers flagged magic-string proliferation —
 * 'control.site_limit' and '__site_limit__' appearing independently in Plans 03, 04, 05.
 * All downstream plans (03 serialization/bridge, 04 editor/timeline/toolbar, 05 chart)
 * MUST import from this module rather than hard-coding string literals.
 *
 * REVIEWS MED #7: Canonical normalization helper exposed here prevents semantic drift
 * between the YAML serializer (Plan 03) and the chart preview (Plan 05) — both call
 * normalizeSiteLimitSchedule rather than reimplementing sort + auto-prepend independently.
 */

import type { SiteLimitSchedule } from "@shared/schema";

/**
 * Canonical action name for site-limit timeline blocks.
 * Used in ScenarioBlock.action for all site-limit steps.
 */
export const SITE_LIMIT_ACTION = "control.site_limit" as const;

/**
 * Canonical row/target ID for the site-limit row in the timeline.
 * All site-limit blocks share this single row (one row per site, not per step).
 */
export const SITE_LIMIT_ROW_ID = "__site_limit__" as const;

/**
 * Default site limit in kW, matching the SITE_POWER_LIMIT_KW env default in
 * tools/internal/docker-compose.optivgi-overlay.yml ("50") so UI defaults align with the
 * backend default (per REVIEWS Plan 04 LOW concern about hardcoded default).
 */
export const DEFAULT_SITE_LIMIT_KW = 50;

/**
 * Canonical normalization used by builderStateToYaml (Plan 03) AND
 * DemandEnvelopeChart.mergeSiteLimit (Plan 05) to prevent semantic drift (REVIEWS MED #7).
 *
 * Normalizes a raw array of site-limit steps:
 * 1. Sorts steps ascending by offset_s.
 * 2. If the sorted result is non-empty AND sorted[0].offset_s !== 0, auto-prepends
 *    a synthetic first step { offset_s: 0, kw: sorted[0].kw } so D-04's
 *    first-step-at-0 contract is always satisfied (REVIEWS MED #9 — prevents an
 *    unintended default-cap window between t=0 and the user's first authored step).
 *    The synthetic step uses the same kw as the first user-authored step so no
 *    unintended curtailment level change is introduced.
 *
 * @param rawSteps - Raw step array (may be unsorted, may lack offset_s: 0 first step)
 * @returns Normalized, sorted SiteLimitSchedule with guaranteed first step at offset_s: 0
 */
export function normalizeSiteLimitSchedule(
  rawSteps: Array<{ offset_s: number; kw: number }>,
): SiteLimitSchedule {
  if (rawSteps.length === 0) return [];

  // Sort ascending by offset_s
  const sorted = [...rawSteps].sort((a, b) => a.offset_s - b.offset_s);

  // Auto-prepend synthetic first step if user's first step is not at offset_s: 0
  // (REVIEWS MED #9 — enforces D-04's first-step-at-0 contract)
  if (sorted[0].offset_s !== 0) {
    sorted.unshift({ offset_s: 0, kw: sorted[0].kw });
  }

  return sorted;
}
