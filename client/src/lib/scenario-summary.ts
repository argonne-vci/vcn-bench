// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenario-summary.ts — Phase 50 Plan 02 Task 1 (SCEN-01 / SCENDET-03 / D-02 / D-03).
 *
 * The single per-scenario derived-numbers helper shared by template cards,
 * My-scenarios rows (Plan 50-06) and Scenario Detail (Plan 50-07): VCN count,
 * length, peak uncurtailed demand, the demand-envelope buckets themselves,
 * any site-limit schedule, and the scenario's own declared (not measured)
 * CSMS endpoint.
 *
 * D-02: the envelope buckets come from the single shared
 * `computeEnvelopeForState` (useDemandEnvelope.ts) — there is no second
 * demand-envelope computation path here.
 *
 * D-03: declaredCsmsUrl is read directly from the raw YAML's
 * `adapter.options.csms_url`, NOT from `yamlToBuilderState`'s `csmsUrl`
 * field — the builder defaults that field to "ws://localhost:9000" when no
 * adapter block is present (the runtime default), which would misrepresent
 * an undeclared backend as a declared one. A scenario-level config value is
 * "declared", not "measured" (same discipline as this app's run-provenance
 * split) — a scenario with no adapter block has declared nothing.
 */
import { parse as yamlParse } from "yaml";
import { yamlToBuilderState } from "./scenarioBuilder.js";
import { SITE_LIMIT_ACTION } from "./siteLimitConstants.js";
import { normalizeSiteLimitSchedule } from "./siteLimitConstants.js";
import { computeEnvelopeForState } from "@/components/scenarios/preview/useDemandEnvelope";
import type { EnvelopeBucket } from "@shared/demandEnvelope";
import type { EvModelConfig, ModelEntry } from "./evModels.js";

export interface ScenarioSummary {
  vcnCount: number;
  /** Scenario length in seconds; null when neither an explicit duration nor any timeline block is present. */
  lengthS: number | null;
  /** Max uncurtailed demand across all envelope buckets (kW); null when the scenario has no sessions. */
  peakKw: number | null;
  buckets: EnvelopeBucket[];
  /** Site-limit schedule steps, normalized (sorted, first step always at offsetS 0). Empty when none declared. */
  limitSteps: Array<{ offsetS: number; kw: number }>;
  /** The scenario's own declared `adapter.options.csms_url`; null when no adapter block is present. */
  declaredCsmsUrl: string | null;
}

/**
 * readDeclaredCsmsUrl — raw-YAML parse of `adapter.options.csms_url`.
 *
 * Deliberately independent of `yamlToBuilderState` (see module doc, D-03):
 * returns the declared URL only when it is present as a non-empty string,
 * and null in every other case (no adapter block, non-object adapter/options,
 * non-string or empty csms_url, or unparseable YAML).
 */
export function readDeclaredCsmsUrl(yamlContent: string): string | null {
  try {
    const raw = yamlParse(yamlContent) as Record<string, unknown> | null;
    if (raw == null || typeof raw !== "object") return null;
    const adapterRaw = (raw as Record<string, unknown>).adapter;
    if (adapterRaw == null || typeof adapterRaw !== "object" || Array.isArray(adapterRaw)) {
      return null;
    }
    const optionsRaw = (adapterRaw as Record<string, unknown>).options;
    if (optionsRaw == null || typeof optionsRaw !== "object" || Array.isArray(optionsRaw)) {
      return null;
    }
    const csmsUrl = (optionsRaw as Record<string, unknown>).csms_url;
    return typeof csmsUrl === "string" && csmsUrl.length > 0 ? csmsUrl : null;
  } catch {
    return null;
  }
}

/**
 * extractLimitSteps — site-limit schedule steps from a parsed BuilderState.
 *
 * `yamlToBuilderState` restores the top-level `site_limit_schedule` YAML key
 * as `control.site_limit` blocks on the SITE_LIMIT_ROW_ID row (see
 * scenarioBuilder.ts), so those blocks are the source of truth when present.
 * Falls back to the static `model.site_cap_kw` (a single step at offset 0)
 * when no schedule blocks exist; returns [] when neither is declared.
 */
function extractLimitSteps(
  state: ReturnType<typeof yamlToBuilderState>,
): Array<{ offset_s: number; kw: number }> {
  const scheduleSteps = state.blocks
    .filter((b) => b.action === SITE_LIMIT_ACTION)
    .map((b) => ({
      offset_s: Math.round(b.span.start / 1000),
      kw: typeof b.params.kw === "number" ? b.params.kw : 0,
    }));
  if (scheduleSteps.length > 0) return scheduleSteps;
  if (state.siteCapKw != null) {
    return [{ offset_s: 0, kw: state.siteCapKw }];
  }
  return [];
}

/**
 * summarizeScenario — the single per-scenario summary used across the
 * Scenarios family. Returns null for unparseable YAML so callers can render
 * the em-dash missing-value treatment instead of crashing.
 */
export function summarizeScenario(
  yamlContent: string,
  evModelConfig: EvModelConfig | null,
  modelsMap: Map<string, ModelEntry>,
): ScenarioSummary | null {
  try {
    const state = yamlToBuilderState(yamlContent);

    const buckets = computeEnvelopeForState(state, evModelConfig, modelsMap);
    const peakKw = buckets.length > 0
      ? buckets.reduce((m, b) => Math.max(m, b.kw), 0)
      : null;

    // G25: match builder-summary.ts's summarizeBuilderKpis exactly (same
    // max-block-end formula, same rounding) so Scenario Detail/My-scenarios/
    // templates never disagree with the Builder's own displayed length again.
    const maxBlockEndMs = state.blocks.reduce((m, b) => Math.max(m, b.span.end), 0);
    const lengthMs = state.durationMs ?? (maxBlockEndMs > 0 ? maxBlockEndMs : null);
    const lengthS = lengthMs != null ? Math.round(lengthMs / 1000) : null;

    const limitSteps = normalizeSiteLimitSchedule(extractLimitSteps(state)).map((s) => ({
      offsetS: s.offset_s,
      kw: s.kw,
    }));

    const declaredCsmsUrl = readDeclaredCsmsUrl(yamlContent);

    return {
      vcnCount: state.vcnCount,
      lengthS,
      peakKw,
      buckets,
      limitSteps,
      declaredCsmsUrl,
    };
  } catch {
    return null;
  }
}
