// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * builder-summary.ts — Plan 51-09 Task 2 (KPI strip).
 *
 * `summarizeBuilderKpis` is a pure projection of `BuilderState` + the lifted
 * demand envelope's buckets into the five Scenario Builder header KPIs
 * ("VCNs", "Scenario length", "Peak demand", "Envelope", "Site limit"). It
 * never reads freshness (loading/error) state — that decision lives in
 * builder.tsx per the review-round "Peak-demand freshness" rule
 * (51-REVIEWS.md MEDIUM), so this module stays a trivial, synchronous,
 * fully-testable function.
 */
import type { BuilderState } from "./scenarioBuilder";
import type { EnvelopeBucket } from "@shared/demandEnvelope";
import { SITE_LIMIT_ACTION } from "./siteLimitConstants";

export type BuilderSiteLimit =
  | { kind: "none" }
  | { kind: "fixed"; kw: number }
  | { kind: "schedule"; minKw: number; steps: number };

export interface BuilderEnvelope {
  limitKw: number;
  startMs: number;
  endMs: number;
}

export interface BuilderKpis {
  vcnCount: number;
  /** Scenario length in whole seconds, or null when neither a duration nor
   * any timeline block exists to infer one from. */
  lengthS: number | null;
  /** Peak of the lifted demand envelope's buckets, in kW, or null when there
   * are no buckets (e.g. CSMS-injection mode, or before first computation). */
  peakKw: number | null;
  siteLimit: BuilderSiteLimit;
  /** The first `control.envelope` block's cap (`max_kw`) and time window, or
   * null when no such block exists (SB2/SB102 — this is a separate thing
   * from `siteLimit`: a DR envelope cap, not a site-limit schedule step). */
  envelope: BuilderEnvelope | null;
}

/**
 * Derive the four KPI-strip values from live builder state.
 *
 * Length: `state.durationMs` wins when set (an explicit author choice);
 * otherwise falls back to the latest block end. Neither present → null.
 *
 * Site limit: one or more `control.site_limit` timeline blocks win (the
 * active dynamic schedule) — reported as the lowest step's kW, matching the
 * existing `cap_kw = min(steps)` convention (Phase 42 AI-analysis work). No
 * schedule but a fixed `state.siteCapKw` → that value. Neither → "none".
 */
export function summarizeBuilderKpis(
  state: BuilderState,
  buckets: EnvelopeBucket[],
): BuilderKpis {
  const maxBlockEndMs = state.blocks.reduce((m, b) => Math.max(m, b.span.end), 0);
  const lengthMs = state.durationMs ?? (maxBlockEndMs > 0 ? maxBlockEndMs : null);
  const lengthS = lengthMs != null ? Math.round(lengthMs / 1000) : null;

  const peakKw = buckets.length > 0 ? buckets.reduce((m, b) => Math.max(m, b.kw), 0) : null;

  const siteLimitBlocks = state.blocks.filter((b) => b.action === SITE_LIMIT_ACTION);
  let siteLimit: BuilderSiteLimit;
  if (siteLimitBlocks.length > 0) {
    const kws = siteLimitBlocks.map((b) => (b.params.kw as number) ?? 0);
    siteLimit = { kind: "schedule", minKw: Math.min(...kws), steps: siteLimitBlocks.length };
  } else if (state.siteCapKw != null) {
    siteLimit = { kind: "fixed", kw: state.siteCapKw };
  } else {
    siteLimit = { kind: "none" };
  }

  const envelopeBlock = state.blocks.find((b) => b.action === "control.envelope");
  const envelope: BuilderEnvelope | null =
    envelopeBlock && envelopeBlock.params.max_kw != null
      ? {
          limitKw: envelopeBlock.params.max_kw as number,
          startMs: envelopeBlock.span.start,
          endMs: envelopeBlock.span.end,
        }
      : null;

  return {
    vcnCount: state.vcnCount,
    lengthS,
    peakKw,
    siteLimit,
    envelope,
  };
}
