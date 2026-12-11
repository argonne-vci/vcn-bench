// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { existsSync, openSync, readSync, closeSync, writeFileSync, unlinkSync, createReadStream, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
// Worker import removed — using child_process instead (tsx worker_threads hook inheritance unreliable)

import YAML from 'yaml';

import type {
  TelemetryEvent,
  ScorecardResult,
  CategoryStatus,
} from './types.js';
import type { SiteLimitSchedule, ScenarioContent, EvModelConfig } from '../shared/schema.js';
import { worstStatus } from './types.js';
import { computeReliability, createReliabilityAccumulator } from './reliability.js';
import { computeResponsiveness, createResponsivenessAccumulator } from './responsiveness.js';
import { computeFleetPerformance, createFleetPerformanceAccumulator } from './fleet_performance.js';
import { computeEnergy, createEnergyAccumulator } from './energy.js';
import type { BaselineInput } from './energy.js';
import { computeInteroperability, createInteroperabilityAccumulator } from './interoperability.js';
import { computePlatformHealth, createPlatformHealthAccumulator } from './platform_health.js';
import type { FleetSession } from '../shared/demandEnvelope.js';
import { IS_BUNDLED, scoreWorkerEntry } from '../shared/bundled.js';
import { EV_MODELS, EVSE_TYPES } from '../vcn_runtime/ev_models.js';

const SCHEMA_VERSION = '2.0';

// SYNC CONTRACT (SCORE-04 gap closure, 28-05): CATEGORY_METRIC_KEYS must stay in lockstep
// with CATEGORY_METRIC_MAP in client/src/components/run/scorecard-categories.tsx line 331.
// score.ts emits one metrics[] entry per (category, key) pair from this map; the UI's
// legacyMetricByName lookup expects entries keyed by these individual metric names.
// Adding/removing a key here without matching the UI (or vice versa) will hide the
// expand affordance for that metric in production.
// Exported so tests can assert that a scorecard built from REAL scenario output actually
// contains what this table promises. F001 shipped because nothing checked that.
export const CATEGORY_METRIC_KEYS: Record<string, string[]> = {
  reliability: ['uptime_pct', 'event_reliability_pct', 'session_start_success_rate'],
  responsiveness: ['curtailment_response_time_p95_s', 'curtailment_response_time_p50_s', 'raise_response_time_p95_s', 'raise_response_time_p50_s', 'device_response_time_p95_s'],
  fleet_performance: ['fleet_cap_compliance_pct', 'site_cap_compliance_pct', 'bid_fulfillment_pct', 'sustained_delivery_pct', 'rebound_severity_pct', 'fleet_availability_pct'],
  energy: ['sampling_fidelity_pct', 'session_energy_throughput_kwh', 'energy_baseline_kwh', 'curtailment_effectiveness_pct', 'scp_coverage_pct'],
  interoperability: ['vcn_to_lms_ack_rate', 'lms_to_vcn_ack_rate', 'schema_compliance_rate', 'protocol_conformance_pct', 'scp_dispatch_spread_s'],
  platform_health: ['safety_envelope_violations', 'vcn_success_rate', 'scheduler_tick_drift_p99_ms', 'event_loop_lag_p99_ms', 'rss_peak_mb'],
};

// Default fallback power when EV model or EVSE registry lookup fails (Pitfall 6)
const DEFAULT_FALLBACK_KW = 50;

// ---------------------------------------------------------------------------
// Shared helpers used by both computeScorecardSync and streamScore
// ---------------------------------------------------------------------------

/**
 * Resolve the site cap for scoring: explicit argument first, else the
 * scenario's own `model.site_cap_kw`.
 *
 * F022 — the two entry points supplied this differently, so the same scenario
 * scored differently. `server/bridge.ts:693` passes `params.siteCapKw` from the
 * HTTP request body and never reads the YAML; `tools/vcn-bench.js` had no
 * equivalent input at all, so a CLI run scored with the cap undefined and
 * silently lost `fleet_cap_compliance_pct`, `site_cap_kw_threshold`, and the
 * site-cap half of `platform_health`. The cap is already in the scenario —
 * written by `client/src/lib/scenarioBuilder.ts:279` — so resolving it here
 * fixes both callers at once. Explicit still wins, so the bridge's per-run
 * override is unaffected.
 *
 * Called from all three scoring entry points; do not inline it back.
 */
export function resolveSiteCapKw(scenario: unknown, explicit?: number): number | undefined {
  if (explicit !== undefined) return explicit;
  const fromScenario = (scenario as ScenarioContent | null | undefined)?.model?.site_cap_kw;
  return typeof fromScenario === 'number' && fromScenario > 0 ? fromScenario : undefined;
}

/**
 * Build the all-n/a scorecard returned when telemetry file is not found.
 * Shared by computeScorecardSync and streamScore so the exact shape is identical.
 */
function missingTelemetryScorecard(runId: string, eventsPath: string): ScorecardResult {
  return {
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    generated_at: new Date().toISOString(),
    overall: 'n/a' as CategoryStatus,
    overall_status: 'Telemetry file not found — scoring unavailable',
    categories: {
      reliability: { status: 'n/a' as CategoryStatus },
      responsiveness: { status: 'n/a' as CategoryStatus },
      fleet_performance: { status: 'n/a' as CategoryStatus },
      energy: { status: 'n/a' as CategoryStatus },
      interoperability: { status: 'n/a' as CategoryStatus },
      platform_health: { status: 'n/a' as CategoryStatus },
    },
    critical_failures: [],
    warnings: [`Telemetry file not found: ${eventsPath}`],
    summary: { pass: 0, fail: 0, warn: 0, 'n/a': 6, total: 6 },
    metrics: [],
  } as ScorecardResult;
}

/**
 * Merge runtimeMetrics into scenario (shared pattern).
 */
function mergeRuntimeMetrics(
  scenario: unknown,
  runtimeMetrics?: Record<string, unknown>,
): unknown {
  return runtimeMetrics != null
    ? Object.assign({}, scenario as object, { _runtimeMetrics: runtimeMetrics })
    : scenario;
}

// ---------------------------------------------------------------------------
// Phase 27 — ENRG-01 baseline resolution helpers (D-02, D-03, D-04)
// score.ts owns ALL I/O for baseline resolution; energy.ts is pure computation.
// ---------------------------------------------------------------------------

/**
 * Helper 1 — Load the pre-run scenario from `outDir/scenario.yaml` (written by
 * bridge.ts at run start, Phase 26 D-07).  Falls back to the already-parsed
 * `fallback` object when the file is absent or YAML.parse fails.
 *
 * Structured diagnostics on failure (REVIEWS MEDIUM item).
 */
function loadPreRunScenario(outDir: string, fallback: unknown): unknown {
  const scenarioPath = join(outDir, 'scenario.yaml');
  if (!existsSync(scenarioPath)) return fallback;
  try {
    const raw = readFileSync(scenarioPath, 'utf8');
    return YAML.parse(raw) as unknown;
  } catch (err) {
    console.warn(
      `[score.ts] resolveBaselineInput: failed to parse ${scenarioPath} — falling back to in-memory scenario.`,
      err instanceof Error ? err.message : err,
    );
    return fallback;
  }
}

/**
 * Helper 2 — Detect fleet mode by inspecting the resolved scenario timeline.
 *
 * Returns true if ANY timeline event has action/type equal to one of the two
 * canonical fleet-mode markers emitted by scenario/generator.js:
 *   - `control.session.start`   (staggered_control_sessions, generator.js:317-330)
 *   - `program.enroll_then_session` (staggered_enroll_then_session, generator.js:262-273)
 *
 * Both `.action` and `.type` keys are checked to handle older scenario formats (Pitfall 2).
 * Grounded in REVIEWS HIGH item 6 — detection covers BOTH generator output shapes.
 */
function detectFleetMode(scenario: unknown): boolean {
  if (!scenario || typeof scenario !== 'object') return false;
  const timeline = (scenario as Record<string, unknown>)['timeline'];
  if (!Array.isArray(timeline)) return false;
  return timeline.some((e: unknown) => {
    if (!e || typeof e !== 'object') return false;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    return (
      action === 'control.session.start' ||
      action === 'program.enroll_then_session' ||
      type === 'control.session.start' ||
      type === 'program.enroll_then_session'
    );
  });
}

/**
 * Helper 3 — Extract fleet sessions from the resolved scenario timeline.
 *
 * Handles TWO distinct generator output shapes (REVIEWS HIGH item 6):
 *
 * (a) control.session.start / control.session.stop pairs (staggered_control_sessions):
 *     Each VCN gets a start event (action === 'control.session.start', target = 'vcn_N')
 *     and a stop event (action === 'control.session.stop', same target).
 *     Session = { vcnIndex, arrival_ms: start.offset_ms, departure_ms: stop.offset_ms }.
 *
 * (b) program.enroll_then_session single events (staggered_enroll_then_session):
 *     Each VCN gets one event (action === 'program.enroll_then_session', target = 'vcn_N')
 *     with params.session_duration_ms.
 *     Session = { vcnIndex, arrival_ms: offset_ms, departure_ms: offset_ms + session_duration_ms }.
 *
 * (c) control.session.start with params.session_duration_ms but no paired stop (Phase 31+):
 *     Bridge schedules stops dynamically; resolved_scenario.json has only start events.
 *     Session = { vcnIndex, arrival_ms: offset_ms, departure_ms: offset_ms + session_duration_ms }.
 */
function extractFleetSessions(scenario: unknown): FleetSession[] {
  if (!scenario || typeof scenario !== 'object') return [];
  const timeline = (scenario as Record<string, unknown>)['timeline'];
  if (!Array.isArray(timeline)) return [];

  const VCN_RE = /^vcn_(\d+)$/;

  // (a) Build start-offset map for control.session.start/stop pairs
  const startOffsetByTarget = new Map<string, number>(); // target → offset_ms
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action === 'control.session.start' || type === 'control.session.start') {
      const target = ev['target'] as string | undefined;
      const offset = ev['offset_ms'];
      if (typeof target === 'string' && typeof offset === 'number' && Number.isFinite(offset)) {
        startOffsetByTarget.set(target, offset);
      }
    }
  }

  const sessions: FleetSession[] = [];

  // (a) Pair control.session.start with matching control.session.stop
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action === 'control.session.stop' || type === 'control.session.stop') {
      const target = ev['target'] as string | undefined;
      const stopOffset = ev['offset_ms'];
      if (
        typeof target !== 'string' ||
        typeof stopOffset !== 'number' ||
        !Number.isFinite(stopOffset)
      ) continue;
      const startOffset = startOffsetByTarget.get(target);
      if (startOffset === undefined) continue;
      const m = VCN_RE.exec(target);
      if (!m) continue;
      const vcnIndex = parseInt(m[1], 10);
      if (!Number.isFinite(vcnIndex) || vcnIndex < 0) continue;
      sessions.push({ vcnIndex, arrival_ms: startOffset, departure_ms: stopOffset });
    }
  }

  // (b) Handle program.enroll_then_session single events
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action !== 'program.enroll_then_session' && type !== 'program.enroll_then_session') continue;
    const target = ev['target'] as string | undefined;
    const offset = ev['offset_ms'];
    const params = ev['params'] as Record<string, unknown> | undefined;
    const duration = params?.['session_duration_ms'];
    if (
      typeof target !== 'string' ||
      typeof offset !== 'number' ||
      !Number.isFinite(offset) ||
      typeof duration !== 'number' ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) continue;
    const m = VCN_RE.exec(target);
    if (!m) continue;
    const vcnIndex = parseInt(m[1], 10);
    if (!Number.isFinite(vcnIndex) || vcnIndex < 0) continue;
    sessions.push({ vcnIndex, arrival_ms: offset, departure_ms: offset + duration });
  }

  // (c) control.session.start with params.session_duration_ms but no paired stop.
  // Only emit sessions for starts that were NOT matched in shape (a) (no stop partner found).
  const pairedTargets = new Set(sessions.map((s) => `vcn_${s.vcnIndex}`));
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action !== 'control.session.start' && type !== 'control.session.start') continue;
    const target = ev['target'] as string | undefined;
    if (typeof target !== 'string' || pairedTargets.has(target)) continue;
    const offset = ev['offset_ms'];
    const params = ev['params'] as Record<string, unknown> | undefined;
    const duration = params?.['session_duration_ms'];
    if (
      typeof offset !== 'number' ||
      !Number.isFinite(offset) ||
      typeof duration !== 'number' ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) continue;
    const m = VCN_RE.exec(target);
    if (!m) continue;
    const vcnIndex = parseInt(m[1], 10);
    if (!Number.isFinite(vcnIndex) || vcnIndex < 0) continue;
    sessions.push({ vcnIndex, arrival_ms: offset, departure_ms: offset + duration });
  }

  return sessions;
}

/**
 * Helper 5 (internal) — Resolve per-VCN max charge power from EV model + EVSE registry.
 *
 * Formula: min(model.max_charge_a, evse.max_current_a) × evse.voltage_v / 1000
 * Falls back to DEFAULT_FALLBACK_KW (50) when either registry lookup fails (Pitfall 6).
 *
 * Cast at boundary via `as any` — ev_models.js is a JS module without a .d.ts
 * (proven pattern from server/bridge.ts:83 and server/routes.ts:73).
 */
function resolveMaxPowerKw(modelName: string, evseType: string): number {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const model = (EV_MODELS as any)[modelName];
  const evse = (EVSE_TYPES as any)[evseType];
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (!model || !evse) return DEFAULT_FALLBACK_KW;
  return (Math.min(model.max_charge_a, evse.max_current_a) * evse.voltage_v) / 1000;
}

/**
 * Helper 4 — Resolve per-VCN max power array from the pre-run scenario's generators block.
 *
 * Reads `ev_model_overrides` and `ev_model`/`evse_type` from the first generator
 * that carries EV model info. When generators is absent (visual-builder scenarios),
 * falls back to evModelConfigFallback (the EvModelConfig stored on the run record)
 * before using DEFAULT_FALLBACK_KW (50 kW).
 */
function resolveMaxPowerKwByVcn(
  preRunScenario: unknown,
  vcnCount: number,
  evModelConfigFallback?: EvModelConfig,
): number[] {
  const out: number[] = [];
  if (!preRunScenario || typeof preRunScenario !== 'object') {
    return resolveFromEvModelConfig(evModelConfigFallback, vcnCount);
  }
  const generators = (preRunScenario as Record<string, unknown>)['generators'];
  if (!Array.isArray(generators)) {
    return resolveFromEvModelConfig(evModelConfigFallback, vcnCount);
  }
  // Find the first generator that carries EV model config
  const gen = (generators as Record<string, unknown>[]).find(
    (g) => 'ev_model' in g || 'ev_model_overrides' in g,
  ) ?? {};

  const defaultModel = (gen['ev_model'] as string | undefined) ?? 'Chevy_Bolt_2017';
  const evseType = (gen['evse_type'] as string | undefined) ?? 'L2-240-32';
  const overrides = (gen['ev_model_overrides'] as Record<string, string> | undefined) ?? {};

  for (let i = 0; i < vcnCount; i++) {
    const key = `vcn_${i}`;
    const modelName = overrides[key] ?? defaultModel;
    out.push(resolveMaxPowerKw(modelName, evseType));
  }
  return out;
}

/**
 * Fallback for visual-builder scenarios that have no generators block.
 * Uses the EvModelConfig stored on the run record (bridge.ts lines 336-338).
 * Falls back to DEFAULT_FALLBACK_KW when config is absent.
 *
 * EvModelConfig carries only the EV model name, not the EVSE type — use the
 * same L2-240-32 default that generator-based scenarios assume when evse_type
 * is absent, so the two paths are equivalent.
 */
function resolveFromEvModelConfig(cfg: EvModelConfig | undefined, vcnCount: number): number[] {
  if (!cfg) return Array(vcnCount).fill(DEFAULT_FALLBACK_KW) as number[];
  const evseType = 'L2-240-32';
  const defaultPower = resolveMaxPowerKw(cfg.default, evseType);
  return Array.from({ length: vcnCount }, (_, i) => {
    const override = cfg.overrides[String(i)];
    return override ? resolveMaxPowerKw(override, evseType) : defaultPower;
  });
}

/**
 * Orchestrator — resolveBaselineInput(scenario, outDir): BaselineInput | undefined
 *
 * score.ts owns all I/O for baseline resolution (D-02 + CONTEXT.md discretion).
 * Reads outDir/scenario.yaml (pre-run scenario with generators block) via
 * loadPreRunScenario, falls back to the already-parsed `scenario` object.
 *
 * Steps:
 *   1. Load preRunScenario via loadPreRunScenario (YAML I/O owned here)
 *   2. Extract vcnCount — returns undefined if absent/invalid (no denominator for scp_coverage)
 *   3. Extract bucketMs using bridge.ts:449-451 precedence EXACTLY:
 *         model?.sample_interval_ms ?? time?.sample_interval_ms ?? 1000
 *      // bucketMs precedence mirrors server/bridge.ts:449-451 exactly. Fallback differs
 *      // (1000 ms for scoring vs 50 ms in bridge.ts) because scoring uses coarser
 *      // demand-envelope buckets, not per-tick physics intervals.
 *   4. detectFleetMode(scenario) — uses RESOLVED scenario (generators already expanded)
 *   5. extractFleetSessions(scenario) when fleet mode; else sessions = []
 *   6. resolveMaxPowerKwByVcn from preRunScenario generators block
 *   7. Return { sessions, maxPowerKwByVcn, vcnCount, bucketMs }
 *
 * Entire body is wrapped in try/catch so a malformed input cannot break scoring
 * (T-27-04-01 mitigated). Returns undefined on any error (energy fields serialize as null).
 *
 * Called from BOTH computeScorecardSync and streamScore with the SAME
 * scenarioWithMetrics input — single source of truth guarantees D-08 parity.
 */
function resolveBaselineInput(
  scenario: unknown,
  outDir: string,
  evModelConfig?: EvModelConfig,
): BaselineInput | undefined {
  try {
    // Step 1: load pre-run scenario (bridge.ts writes it to outDir at run start)
    const preRunScenario = loadPreRunScenario(outDir, scenario);

    // Step 2: vcnCount — required for scp_coverage_pct denominator
    const vcnCount = (preRunScenario as any)?.vcn_cohort?.count; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!Number.isFinite(vcnCount) || (vcnCount as number) <= 0) return undefined;

    // Step 3: bucketMs precedence mirrors server/bridge.ts:449-451 exactly. Fallback differs
    // (1000 ms for scoring vs 50 ms in bridge.ts) because scoring uses coarser
    // demand-envelope buckets, not per-tick physics intervals.
    const bucketMs: number =
      (preRunScenario as any)?.model?.sample_interval_ms ?? // eslint-disable-line @typescript-eslint/no-explicit-any
      (preRunScenario as any)?.time?.sample_interval_ms ?? // eslint-disable-line @typescript-eslint/no-explicit-any
      1000;

    // Step 4+5: fleet mode detection uses the RESOLVED scenario (generators expanded to timeline)
    const isFleet = detectFleetMode(scenario);
    const sessions: FleetSession[] = isFleet ? extractFleetSessions(scenario) : [];

    // Step 6: max power resolution uses preRunScenario (generators block has ev_model_overrides).
    // evModelConfig is the fallback for visual-builder scenarios that have no generators block.
    const maxPowerKwByVcn = resolveMaxPowerKwByVcn(preRunScenario, vcnCount as number, evModelConfig);

    // Step 7: return assembled baseline input
    return { sessions, maxPowerKwByVcn, vcnCount: vcnCount as number, bucketMs };
  } catch (err) {
    console.warn(
      '[score.ts] resolveBaselineInput: unexpected error — baseline fields will be null.',
      err instanceof Error ? err.message : err,
    );
    return undefined;
  }
}

/**
 * Assemble a ScorecardResult from 6 category results.
 * Used by both computeScorecardSync and streamScore to avoid duplicating ~90 lines.
 */
function assembleScorecard(
  runId: string,
  reliability: ReturnType<typeof computeReliability>,
  responsiveness: ReturnType<typeof computeResponsiveness>,
  fleet_performance: ReturnType<typeof computeFleetPerformance>,
  energy: ReturnType<typeof computeEnergy>,
  interoperability: ReturnType<typeof computeInteroperability>,
  platform_health: ReturnType<typeof computePlatformHealth>,
  vcnModelMap?: Record<string, string>,
  extraWarnings?: string[],
): ScorecardResult {
  const categoryStatuses: CategoryStatus[] = [
    reliability.status,
    responsiveness.status,
    fleet_performance.status,
    energy.status,
    interoperability.status,
    platform_health.status,
  ];

  let overall: CategoryStatus;
  if (
    typeof platform_health.safety_envelope_violations === 'number' &&
    platform_health.safety_envelope_violations > 0
  ) {
    overall = 'FAIL';
  } else {
    overall = worstStatus(categoryStatuses);
  }

  const overallStatus = overall === 'PASS'
    ? 'All categories passed'
    : overall === 'WARN'
    ? 'One or more categories have warnings'
    : overall === 'FAIL'
    ? 'One or more categories failed'
    : 'Insufficient data';

  const summary = { pass: 0, fail: 0, warn: 0, 'n/a': 0, total: categoryStatuses.length };
  for (const s of categoryStatuses) {
    if (s === 'PASS') summary.pass++;
    else if (s === 'FAIL') summary.fail++;
    else if (s === 'WARN') summary.warn++;
    else summary['n/a']++;
  }

  const categoryNames: Record<string, CategoryStatus> = {
    reliability: reliability.status,
    responsiveness: responsiveness.status,
    fleet_performance: fleet_performance.status,
    energy: energy.status,
    interoperability: interoperability.status,
    platform_health: platform_health.status,
  };

  const critical_failures: string[] = Object.entries(categoryNames)
    .filter(([, s]) => s === 'FAIL')
    .map(([name]) => name);

  const warnings: string[] = Object.entries(categoryNames)
    .filter(([, s]) => s === 'WARN')
    .map(([name]) => name);

  // Input-quality warnings (e.g. malformed telemetry) ride alongside the
  // category names so a degraded input cannot pass as a clean run (F082).
  if (extraWarnings) warnings.push(...extraWarnings);

  // Emit one metrics[] entry per individual metric key present on each category result.
  // This replaces the old per-category emission (details:{}) with per-metric entries
  // that carry populated details — enabling the UI's legacyMetricByName lookup and
  // the expand affordance in scorecard-categories.tsx (SCORE-04 gap closure, 28-05).
  const categoryResultMap: Record<string, ReturnType<typeof computeReliability> | ReturnType<typeof computeResponsiveness> | ReturnType<typeof computeFleetPerformance> | ReturnType<typeof computeEnergy> | ReturnType<typeof computeInteroperability> | ReturnType<typeof computePlatformHealth>> = {
    reliability,
    responsiveness,
    fleet_performance,
    energy,
    interoperability,
    platform_health,
  };

  const metrics: ScorecardResult['metrics'] = [];
  for (const categoryName of Object.keys(categoryNames)) {
    const categoryResult = categoryResultMap[categoryName] as Record<string, unknown>;
    const keys = CATEGORY_METRIC_KEYS[categoryName] ?? [];
    for (const key of keys) {
      const val = categoryResult[key];
      if (val === undefined || val === null) continue;
      metrics.push({
        name: key,
        status: categoryResult['status'] as string,
        value: typeof val === 'number' ? val : null,
        threshold: null,
        unit: null,
        reason: null,
        details: {
          value: val,
          threshold: null,
          status: categoryResult['status'] as string,
          category: categoryName,
          // Phase 29-01: D-02/D-03 — sibling count fields per metric key
          ...(key === 'event_reliability_pct' && {
            commands_confirmed: categoryResult['commands_confirmed'],
            commands_sent: categoryResult['commands_sent'],
          }),
          ...(key === 'session_start_success_rate' && {
            sessions_started_successfully: categoryResult['sessions_started_successfully'],
            sessions_started_total: categoryResult['sessions_started_total'],
          }),
          ...(key === 'auth_success_rate' && {
            auth_accepted: categoryResult['auth_accepted'],
            auth_sent: categoryResult['auth_sent'],
          }),
          ...(key === 'device_response_time_p95_s' && {
            scp_received_count: categoryResult['scp_received_count'],
          }),
          ...(key === 'curtailment_response_time_p95_s' && {
            curtailment_commands_confirmed: categoryResult['curtailment_commands_confirmed'],
            curtailment_commands_total: categoryResult['curtailment_commands_total'],
          }),
          // Phase 32: SCORE-06 diagnostics
          ...(key === 'uptime_pct' && {
            uptime_snapshots_total: categoryResult['uptime_snapshots_total'],
            uptime_snapshots_operational: categoryResult['uptime_snapshots_operational'],
          }),
          ...(key === 'session_start_success_rate' && (() => {
            const total = categoryResult['sessions_started_total'] as number | undefined;
            const successful = categoryResult['sessions_started_successfully'] as number | undefined;
            const failure_count =
              typeof total === 'number' && typeof successful === 'number'
                ? total - successful
                : undefined;
            return { failure_count };
          })()),
          ...(key === 'event_reliability_pct' && (() => {
            const sent = categoryResult['commands_sent'] as number | undefined;
            const confirmed = categoryResult['commands_confirmed'] as number | undefined;
            const unconfirmed_count =
              typeof sent === 'number' && typeof confirmed === 'number'
                ? sent - confirmed
                : undefined;
            return { unconfirmed_count };
          })()),
          ...(key === 'device_response_time_p95_s' && {
            device_response_time_p50_s: categoryResult['device_response_time_p50_s'],
            device_response_time_max_s: categoryResult['device_response_time_max_s'],
            worst_device_response_vcn_id: categoryResult['worst_device_response_vcn_id'],
            worst_device_response_latency_s: categoryResult['worst_device_response_latency_s'],
          }),
          ...(key === 'curtailment_response_time_p95_s' && {
            worst_curtailment_vcn_id: categoryResult['worst_curtailment_vcn_id'],
            worst_curtailment_latency_s: categoryResult['worst_curtailment_latency_s'],
          }),
          ...(key === 'raise_response_time_p95_s' && {
            raise_response_time_p50_s: categoryResult['raise_response_time_p50_s'],
            raise_event_count: categoryResult['raise_event_count'],
          }),
          // F136: `meter_accuracy_pct` used to surface metered_kwh vs physics_kwh
          // here. Its replacement, `sampling_fidelity_pct`, compares a
          // RECONSTRUCTED series against the register over one window, so
          // neither session total is the right pair for it. Both remain
          // available on the raw category result as diagnostics.
          ...(key === 'curtailment_effectiveness_pct' && (() => {
            const baseline = categoryResult['energy_baseline_kwh'] as number | null | undefined;
            const actual = categoryResult['session_energy_throughput_kwh'] as number | undefined;
            const energy_saved_kwh =
              typeof baseline === 'number' && typeof actual === 'number'
                ? Math.round((baseline - actual) * 1000) / 1000
                : undefined;
            return {
              baseline_kwh: baseline ?? undefined,
              actual_kwh: actual,
              energy_saved_kwh,
            };
          })()),
          ...(key === 'scp_coverage_pct' && (() => {
            const enrolled = categoryResult['vcns_enrolled'] as number | undefined;
            const withScp = categoryResult['vcns_with_scp_count'] as number | undefined;
            const vcns_without_scp =
              typeof enrolled === 'number' && typeof withScp === 'number'
                ? enrolled - withScp
                : undefined;
            return {
              vcns_enrolled: enrolled,
              vcns_with_scp_count: withScp,
              vcns_without_scp,
            };
          })()),
          ...(key === 'session_energy_throughput_kwh' && (() => {
            const sessions = categoryResult['sessions_count'] as number | undefined;
            const throughput = categoryResult['session_energy_throughput_kwh'] as number | undefined;
            const avg_kwh_per_session =
              typeof sessions === 'number' && sessions > 0 && typeof throughput === 'number'
                ? Math.round((throughput / sessions) * 1000) / 1000
                : undefined;
            return {
              sessions_count: sessions,
              avg_kwh_per_session,
            };
          })()),
          ...(key === 'energy_baseline_kwh' && {
            actual_kwh: categoryResult['session_energy_throughput_kwh'],
            sessions_count: categoryResult['sessions_count'],
          }),
          // Phase 32-03: SCORE-06 — interoperability + platform_health diagnostic fields
          ...(key === 'data_exchange_success_rate' && {
            calls_total: categoryResult['calls_total'],
            calls_matched: categoryResult['calls_matched'],
          }),
          ...(key === 'vcn_to_lms_ack_rate' && {
            vcn_to_lms_sent: categoryResult['vcn_to_lms_sent'],
            vcn_to_lms_acked: categoryResult['vcn_to_lms_acked'],
            vcn_to_lms_missed: categoryResult['vcn_to_lms_missed'],
          }),
          ...(key === 'lms_to_vcn_ack_rate' && {
            lms_to_vcn_sent: categoryResult['lms_to_vcn_sent'],
            lms_to_vcn_acked: categoryResult['lms_to_vcn_acked'],
            lms_to_vcn_missed: categoryResult['lms_to_vcn_missed'],
            // Phase 33 — cross-link to dispatch spread when transport is degraded
            scp_dispatch_degraded: categoryResult['scp_dispatch_degraded'],
            scp_dispatch_spread_s: categoryResult['scp_dispatch_spread_s'],
          }),
          ...(key === 'schema_compliance_rate' && {
            messages_total: categoryResult['messages_total'],
            schema_errors_count: categoryResult['schema_errors_count'],
          }),
          ...(key === 'protocol_conformance_pct' && {
            vcns_checked: categoryResult['vcns_checked'],
            vcns_passing: categoryResult['vcns_passing'],
          }),
          // Phase 33 — SCP dispatch spread diagnostic
          ...(key === 'scp_dispatch_spread_s' && {
            scp_dispatch_transition_count: categoryResult['scp_dispatch_transition_count'],
            scp_dispatch_degraded: categoryResult['scp_dispatch_degraded'],
          }),
          ...(key === 'scheduler_tick_drift_p99_ms' && {
            scheduler_tick_drift_p50_ms: categoryResult['scheduler_tick_drift_p50_ms'],
            scheduler_tick_drift_max_ms: categoryResult['scheduler_tick_drift_max_ms'],
            drift_events_over_10ms: categoryResult['drift_events_over_10ms'],
          }),
          ...(key === 'event_loop_lag_p99_ms' && {
            event_loop_lag_p50_ms: categoryResult['event_loop_lag_p50_ms'],
            event_loop_lag_max_ms: categoryResult['event_loop_lag_max_ms'],
            lag_events_over_25ms: categoryResult['lag_events_over_25ms'],
          }),
          ...(key === 'rss_peak_mb' && {
            rss_avg_mb: categoryResult['rss_avg_mb'],
            rss_at_end_mb: categoryResult['rss_at_end_mb'],
          }),
          ...(key === 'vcn_success_rate' && {
            vcns_total: categoryResult['vcns_total'],
            vcns_failed: categoryResult['vcns_failed'],
          }),
          ...(key === 'safety_envelope_violations' && {
            worst_violation_kw: categoryResult['worst_violation_kw'],
          }),
          // Phase 32-04: SCORE-06 — fleet_performance diagnostic fields
          ...(key === 'bid_fulfillment_pct' && {
            total_windows: categoryResult['bid_total_windows'],
            mean_error_pct: categoryResult['bid_mean_error_pct'],
            worst_interval_error_pct: categoryResult['bid_worst_interval_error_pct'],
          }),
          ...(key === 'sustained_delivery_pct' && {
            windows_compliant: categoryResult['sustained_windows_compliant'],
            windows_above_limit: categoryResult['sustained_windows_above'],
            windows_below_limit: categoryResult['sustained_windows_below'],
          }),
          ...(key === 'fleet_cap_compliance_pct' && {
            breach_count: categoryResult['cap_breach_count'],
            largest_breach_kw: categoryResult['cap_largest_breach_kw'],
          }),
          ...(key === 'rebound_severity_pct' && {
            max_rebound_kw: categoryResult['max_rebound_kw'],
            affected_vcns: categoryResult['rebound_affected_vcns'],
          }),
          ...(key === 'fleet_availability_pct' && {
            avg_vcns_enrolled: categoryResult['avg_vcns_enrolled'],
            avg_vcns_delivering: categoryResult['avg_vcns_delivering'],
          }),
        },
      });
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    generated_at: new Date().toISOString(),
    overall,
    overall_status: overallStatus,
    categories: {
      reliability,
      responsiveness,
      fleet_performance,
      energy,
      interoperability,
      platform_health,
    },
    critical_failures,
    warnings,
    summary,
    ...(vcnModelMap && Object.keys(vcnModelMap).length > 0 ? { vcn_model_map: vcnModelMap } : {}),
    metrics,
  };
}

// ---------------------------------------------------------------------------
// Streaming scorecard orchestrator
// ---------------------------------------------------------------------------

/**
 * Async streaming scorecard that makes a single readline pass over eventsPath.
 * Used by score.worker.ts when statSync(eventsPath).size > STREAMING_THRESHOLD_BYTES.
 *
 * Returns the exact same ScorecardResult shape as computeScorecardSync.
 * On small fixtures, the outputs are identical (verified by identity tests).
 */
export async function streamScore(
  eventsPath: string,
  runId: string,
  outDir: string,
  scenario: unknown,
  runtimeMetrics?: Record<string, unknown>,
  siteCapKw?: number,
  siteLimitSchedule?: SiteLimitSchedule,
  evModelConfig?: EvModelConfig,
): Promise<ScorecardResult> {
  if (!existsSync(eventsPath)) {
    return missingTelemetryScorecard(runId, eventsPath);
  }

  const scenarioWithMetrics = mergeRuntimeMetrics(scenario, runtimeMetrics);

  // Phase 27 — resolve baseline input once; inject into streaming energy accumulator
  // resolveBaselineInput is the SHARED source of truth called from BOTH paths (D-08 parity)
  const baselineInput = resolveBaselineInput(scenarioWithMetrics, outDir, evModelConfig);

  // Construct all 6 accumulators
  const reliabilityAcc = createReliabilityAccumulator();
  const responsivenessAcc = createResponsivenessAccumulator();
  const capKw = resolveSiteCapKw(scenario, siteCapKw);
  const fleetAcc = createFleetPerformanceAccumulator(scenarioWithMetrics, capKw, siteLimitSchedule);
  const energyAcc = createEnergyAccumulator(scenarioWithMetrics, baselineInput);
  const interopAcc = createInteroperabilityAccumulator(scenarioWithMetrics);
  const platformAcc = createPlatformHealthAccumulator(runtimeMetrics, capKw);

  // Single readline pass
  const fileStream = createReadStream(eventsPath, { encoding: 'utf-8' });
  const rl = createInterface({ input: fileStream, crlfDelay: Infinity });

  const vcnModelMap: Record<string, string> = {};
  let runStartLogicalS: number | undefined;
  let malformedLines = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    let event: TelemetryEvent;
    try {
      event = JSON.parse(line) as TelemetryEvent;
    } catch {
      malformedLines++;
      continue;
    }
    if (event.event_type === 'runtime.run_started' && runStartLogicalS === undefined) {
      runStartLogicalS = event.ts.logical_s;
    }
    reliabilityAcc.streamingAccumulate(event);
    responsivenessAcc.streamingAccumulate(event);
    fleetAcc.streamingAccumulate(event);
    energyAcc.streamingAccumulate(event);
    interopAcc.streamingAccumulate(event);
    platformAcc.streamingAccumulate(event);
    if (event.event_type === 'session.ev_model_config' && event.vcn_id) {
      const modelName = event.payload?.['model_name'];
      if (typeof modelName === 'string') {
        vcnModelMap[event.vcn_id] = modelName;
      }
    }
  }

  const reliability = reliabilityAcc.finalize();
  const responsiveness = responsivenessAcc.finalize();
  const fleet_performance = fleetAcc.finalize();
  const energy = energyAcc.finalize();
  const interoperability = interopAcc.finalize(runStartLogicalS);
  const platform_health = platformAcc.finalize();

  return assembleScorecard(
    runId,
    reliability,
    responsiveness,
    fleet_performance,
    energy,
    interoperability,
    platform_health,
    vcnModelMap,
    malformedLines > 0 ? [malformedLinesWarning(malformedLines)] : undefined,
  );
}

/** Out-param for `parseEvents` so a caller can see how much input was discarded. */
export interface ParseStats {
  malformedLines: number;
}

/**
 * Format the scorecard warning emitted when telemetry lines failed to parse.
 * A truncated or interleaved `events.jsonl` otherwise scores as a clean run (F082).
 */
export function malformedLinesWarning(count: number): string {
  return `telemetry: ${count} malformed line${count === 1 ? '' : 's'} skipped in events.jsonl — metrics are computed from an incomplete event stream`;
}

/**
 * Parse a JSONL telemetry file into an array of TelemetryEvent objects.
 * Reads in 64 MB chunks to avoid V8's ~512 MB string limit on large runs.
 * Blank lines are skipped. Lines that fail JSON.parse are skipped and counted
 * into `stats.malformedLines` when a `stats` object is supplied.
 */
export function parseEvents(
  telemetryPath: string,
  stats?: ParseStats,
): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  const CHUNK = 64 * 1024 * 1024; // 64 MB
  const buf = Buffer.allocUnsafe(CHUNK);
  const fd = openSync(telemetryPath, 'r');
  let leftover = '';
  let malformed = 0;
  try {
    let bytesRead: number;
    while ((bytesRead = readSync(fd, buf, 0, CHUNK, null)) > 0) {
      const chunk = leftover + buf.subarray(0, bytesRead).toString('utf-8');
      const newline = chunk.lastIndexOf('\n');
      if (newline === -1) {
        leftover = chunk;
        continue;
      }
      leftover = chunk.slice(newline + 1);
      for (const line of chunk.slice(0, newline).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed) as TelemetryEvent);
        } catch {
          malformed++;
        }
      }
    }
    // flush any remaining partial line
    if (leftover.trim()) {
      try {
        events.push(JSON.parse(leftover.trim()) as TelemetryEvent);
      } catch {
        malformed++;
      }
    }
  } finally {
    closeSync(fd);
  }
  if (stats) stats.malformedLines = malformed;
  return events;
}

/**
 * Synchronous scorecard computation — called from the worker thread.
 * Accepts a pre-parsed events array to avoid re-reading the file.
 */
export function computeScorecardSync(
  runId: string,
  outDir: string,
  scenario: unknown,
  runtimeMetrics?: Record<string, unknown>,
  preloadedEvents?: TelemetryEvent[],
  siteCapKw?: number,
  siteLimitSchedule?: SiteLimitSchedule,
  evModelConfig?: EvModelConfig,
): ScorecardResult {
  const eventsPath = join(outDir, 'telemetry', 'events.jsonl');

  // Graceful degradation: if events file is missing, return all-n/a scorecard
  if (!existsSync(eventsPath)) {
    return missingTelemetryScorecard(runId, eventsPath);
  }

  // Only the path that reads the file here can count discards; a preloaded
  // array has already lost that information (F082).
  const parseStats: ParseStats = { malformedLines: 0 };
  const events = preloadedEvents ?? parseEvents(eventsPath, parseStats);

  // Merge runtimeMetrics into scenario so category modules can access them
  const scenarioWithMetrics = mergeRuntimeMetrics(scenario, runtimeMetrics);

  // Phase 27 — resolve baseline input once; inject into sync energy computation
  // resolveBaselineInput is the SHARED source of truth called from BOTH paths (D-08 parity)
  const baselineInput = resolveBaselineInput(scenarioWithMetrics, outDir, evModelConfig);

  const reliability = computeReliability(events, scenarioWithMetrics);
  const responsiveness = computeResponsiveness(events, scenarioWithMetrics);
  const capKw = resolveSiteCapKw(scenario, siteCapKw);
  const fleet_performance = computeFleetPerformance(events, scenarioWithMetrics, capKw, siteLimitSchedule);
  const energy = computeEnergy(events, scenarioWithMetrics, baselineInput);
  const interoperability = computeInteroperability(events, scenarioWithMetrics);
  // F153: pass runtimeMetrics explicitly, exactly as the streaming path does at
  // `createPlatformHealthAccumulator(runtimeMetrics, capKw)`. This used to rely
  // on a `scenario._runtimeMetrics` fallback the streaming path did not have.
  const platform_health = computePlatformHealth(events, runtimeMetrics, capKw);

  const vcnModelMap: Record<string, string> = {};
  for (const event of events) {
    if (event.event_type === 'session.ev_model_config' && event.vcn_id) {
      const modelName = event.payload?.['model_name'];
      if (typeof modelName === 'string') {
        vcnModelMap[event.vcn_id] = modelName;
      }
    }
  }

  return assembleScorecard(
    runId,
    reliability,
    responsiveness,
    fleet_performance,
    energy,
    interoperability,
    platform_health,
    vcnModelMap,
    parseStats.malformedLines > 0
      ? [malformedLinesWarning(parseStats.malformedLines)]
      : undefined,
  );
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Async wrapper — spawns a child tsx process to run parseEvents + scoring
 * off the main event loop so Express stays responsive during large JSONL
 * reads (4M+ events at 1000 VCNs).
 */
export function computeScorecard(
  runId: string,
  outDir: string,
  scenario: unknown,
  runtimeMetrics?: Record<string, unknown>,
  siteCapKw?: number,
  evModelConfig?: EvModelConfig,
): Promise<ScorecardResult> {
  // Extract site_limit_schedule from the scenario object using ScenarioContent type
  // (REVIEWS MED #8 — no `as any` cast needed; ScenarioContent declares the optional field).
  const scenarioContent = scenario as ScenarioContent | null | undefined;
  const siteLimitSchedule = scenarioContent?.site_limit_schedule;

  const effectiveSiteCapKw = resolveSiteCapKw(scenario, siteCapKw);

  // Write args to a temp file to avoid ARG_MAX limits with large scenario objects.
  const argFile = join(tmpdir(), `scorecard-arg-${randomUUID()}.json`);
  writeFileSync(argFile, JSON.stringify({ runId, outDir, scenario, runtimeMetrics, siteCapKw: effectiveSiteCapKw, siteLimitSchedule, evModelConfig }));

  return new Promise((res, rej) => {
    // F145: from source, run the .ts worker under tsx. From a build, run the standalone
    // worker bundle under the SAME node binary already executing — `tsx` is a
    // devDependency and `score.worker.ts` is not shipped, so the old unconditional spawn
    // could never work in production.
    const workerScript = join(__dirname, scoreWorkerEntry(IS_BUNDLED));
    const command = IS_BUNDLED ? process.execPath : resolve(__dirname, '../node_modules/.bin/tsx');

    const child = spawn(command, [workerScript, '--arg-file', argFile], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: process.env,
    });

    // WR-04: guard against null stdout (e.g., stdio misconfiguration).
    // A null stdout would throw synchronously in the Promise executor, leaving
    // the temp argFile uncleaned. Reject early with explicit cleanup instead.
    if (!child.stdout) {
      try { unlinkSync(argFile); } catch { /**/ }
      rej(new Error("Scorecard worker: no stdout pipe"));
      return;
    }
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });

    child.on('close', (code) => {
      try { unlinkSync(argFile); } catch { /**/ }
      try {
        const msg = JSON.parse(output.trim()) as { ok: boolean; result?: ScorecardResult; error?: string };
        if (msg.ok) res(msg.result!);
        else rej(new Error(msg.error));
      } catch {
        rej(new Error(`Scorecard worker exited ${code}: ${output.slice(0, 200)}`));
      }
    });

    child.on('error', (err) => { try { unlinkSync(argFile); } catch { /**/ } rej(err); });
  });
}
