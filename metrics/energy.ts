// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { TelemetryEvent, EnergyResult, CategoryStatus } from './types.js';
// F045: extractPowerSamples/extractSetpointWindows are SHARED with
// fleet_performance.ts. They used to be private copies in both files, which is
// how the F013 rebase drift happened.
import { worstStatus, extractPowerSamples, extractSetpointWindows } from './types.js';
import { computeDemandEnvelope } from '../shared/demandEnvelope.js';
import type { FleetSession } from '../shared/demandEnvelope.js';

/**
 * Category 4 — Energy
 *
 * Computes reporting sampling fidelity (4.1), control signal resolution (4.2),
 * and session energy throughput (4.3).
 */

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/**
 * Injected by score.ts to drive Phase 27 baseline metrics.
 *
 * Edge-case contract (all handled by returning null in the associated
 * computeEnergy output field, NEVER by throwing):
 *   - sessions:            empty [] -> energy_baseline_kwh null; sessions with
 *                          arrival_ms >= departure_ms silently dropped by
 *                          the underlying demand-envelope sweep (T-15-09-02)
 *   - maxPowerKwByVcn:     empty [] -> energy_baseline_kwh null; sparse array
 *                          (length < vcnCount) silently drops sessions whose
 *                          vcnIndex is out of bounds (T-15-09-03)
 *   - vcnCount:            <= 0 or non-finite -> scp_coverage_pct null
 *   - bucketMs:            <= 0 or non-finite -> energy_baseline_kwh null
 *                          (division by zero and negative-width buckets are
 *                          rejected before calling computeDemandEnvelope)
 */
export interface BaselineInput {
  sessions: FleetSession[];
  maxPowerKwByVcn: number[];
  vcnCount: number;         // denominator for scp_coverage_pct (= scenario.vcn_cohort.count)
  bucketMs: number;         // scenario.sample_interval_ms ?? 1000
}

// ---------------------------------------------------------------------------
// Phase 27 baseline helpers (ENRG-01)
// ---------------------------------------------------------------------------

/**
 * Integrate the synthetic unmanaged-run demand envelope to produce a baseline kWh figure.
 *
 * Returns null when:
 *   - baselineInput is undefined
 *   - sessions array is empty
 *   - maxPowerKwByVcn array is empty
 *   - bucketMs is <= 0 or non-finite (rejects before calling computeDemandEnvelope)
 *   - the envelope produces zero buckets after degenerate-span / out-of-bounds filtering
 *
 * Rounding: Math.round(kwh * 1000) / 1000 (3 decimal places).
 */
/**
 * Session derivation from `vcn.state_transition`, shared by both scoring paths.
 *
 * vcn.state_transition payload contract — grounded in metrics/reliability.ts:65-66
 * (stateOf helper): values are strings; runtime emits lowercase
 * (active/enrolled/finishing), older fixtures use uppercase, so normalize both.
 * Session start = to_state === 'ACTIVE'. Session stop = from_state === 'ACTIVE'.
 * Always delete the arrival on departure so a multi-session VCN can re-arrive (D-03).
 * Non-`vcn_N` ids are tracked but skipped at push (regex gate, T-27-03-02).
 *
 * F151: this used to exist only inside `createEnergyAccumulator`, so CSMS-Injection
 * mode (empty `baselineInput.sessions`) produced a real baseline on the streaming
 * path and `null` on the sync path — the same run scored as "curtailment not
 * measurable" or not, depending only on telemetry file size. One collector now.
 */
const stateOf = (payload: Record<string, unknown>, key: 'from_state' | 'to_state'): string =>
  ((payload[key] as string | undefined) ?? '').toUpperCase();

interface SessionCollector {
  /** Feed one event; only `vcn.state_transition` is acted on. */
  accept(e: TelemetryEvent): void;
  /** Sessions closed so far. Open sessions are deliberately dropped (no synthetic departure). */
  readonly sessions: FleetSession[];
}

function createSessionCollector(): SessionCollector {
  const arrivalByVcn = new Map<string, number>();
  const sessions: FleetSession[] = [];
  return {
    sessions,
    accept(e: TelemetryEvent) {
      if (e.event_type !== 'vcn.state_transition') return;
      const toState = stateOf(e.payload, 'to_state');
      const fromState = stateOf(e.payload, 'from_state');
      const vcnId = e.vcn_id ?? '__unknown__';
      const logicalMs = e.ts.logical_s * 1000;

      if (toState === 'ACTIVE') {
        arrivalByVcn.set(vcnId, logicalMs);
      } else if (fromState === 'ACTIVE') {
        if (arrivalByVcn.has(vcnId)) {
          const match = /^vcn_(\d+)$/.exec(vcnId);
          if (match !== null) {
            const vcnIndex = parseInt(match[1], 10);
            if (Number.isFinite(vcnIndex) && vcnIndex >= 0) {
              sessions.push({
                vcnIndex,
                arrival_ms: arrivalByVcn.get(vcnId)!,
                departure_ms: logicalMs,
              });
            }
          }
        }
        arrivalByVcn.delete(vcnId);
      }
    },
  };
}

/**
 * Phase 27 mode-exclusive session selection, shared by both paths (F151).
 *   Fleet mode     — `baselineInput.sessions` non-empty: use ONLY those, so a
 *                    scenario that also emits state transitions is not double-counted.
 *   CSMS Injection — `baselineInput.sessions` empty: use ONLY the derived sessions (D-03).
 *   No mode        — `baselineInput` undefined: baseline stays null.
 */
function resolveEffectiveBaselineInput(
  baselineInput: BaselineInput | undefined,
  derivedSessions: FleetSession[],
): BaselineInput | undefined {
  if (!baselineInput) return undefined;
  if (baselineInput.sessions.length > 0) return baselineInput;
  return { ...baselineInput, sessions: derivedSessions };
}

function computeBaselineKwh(baselineInput?: BaselineInput): number | null {
  if (baselineInput === undefined) return null;
  if (baselineInput.sessions.length === 0) return null;
  if (baselineInput.maxPowerKwByVcn.length === 0) return null;
  if (!Number.isFinite(baselineInput.bucketMs)) return null;
  if (baselineInput.bucketMs <= 0) return null;

  const buckets = computeDemandEnvelope(
    baselineInput.sessions,
    baselineInput.maxPowerKwByVcn,
    baselineInput.bucketMs,
  );

  if (buckets.length === 0) return null;

  const kwh = buckets.reduce((s, b) => s + b.kw * baselineInput.bucketMs / 3_600_000, 0);
  return Math.round(kwh * 1000) / 1000;
}

/**
 * Compute curtailment effectiveness as a percentage.
 *
 * Formula: round((baseline - actual) / baseline * 10000) / 100
 * Negative values are allowed (actual > baseline).
 *
 * Returns null when:
 *   - baselineKwh is null
 *   - baselineKwh === 0 (division by zero guard)
 *   - actualKwh is null, undefined, or non-finite
 */
function computeEffectiveness(
  baselineKwh: number | null,
  actualKwh: number | undefined,
): number | null {
  if (baselineKwh === null) return null;
  if (baselineKwh === 0) return null;
  if (actualKwh === null || actualKwh === undefined) return null;
  if (!Number.isFinite(actualKwh)) return null;
  return Math.round(((baselineKwh - actualKwh) / baselineKwh) * 10000) / 100;
}

/**
 * PASS/WARN/FAIL band for `scp_coverage_pct` — F137.
 *
 * Returns null (no verdict) unless curtailment was actually REQUESTED — see
 * `wasCurtailmentRequested`. A scenario with no setpoints legitimately dispatches
 * zero SetChargingProfiles, and grading that would fail every non-curtailment run.
 *
 * Bands: PASS >= 95, WARN >= 80, FAIL < 80. 95 rather than 100 because at 1000
 * VCNs a handful of CSMS messages are genuinely lost to AMQP saturation and
 * WebSocket teardown races — `interoperability.ts:193-199` documents the same
 * effect and excludes two actions for it.
 *
 * Why this metric is gated when its two Phase 27 siblings are NOT:
 * `energy_baseline_kwh` and `curtailment_effectiveness_pct` are scenario-shaped —
 * effectiveness measured 5.6% to 92.39% across stored runs purely because those
 * scenarios asked for different amounts of shedding, so no absolute threshold is
 * meaningful for them. Coverage is platform quality with a right answer: the
 * command either reached the fleet or it did not.
 *
 * Evidence this is worth grading (measured 2026-09-03 on archived v1.3 telemetry):
 * three 1000-VCN runs dispatched SCPs to 6, 1 and 0 VCNs respectively — 0.6%,
 * 0.1% and 0.0% coverage — and one of them is named `1000vcn-pass`. Opti-VGI only
 * manages pre-registered stations, so the rest of the fleet ran uncurtailed and
 * nothing in the scorecard said so.
 *
 * This NARROWS Phase 27's D-06 status-isolation invariant, which is a deliberate,
 * grep-gated, test-enforced decision. D-06 still holds for the other two fields.
 * Retired for this one on the evidence above; see 27-02/27-03 SUMMARY.
 */
function computeScpCoverageStatus(
  coveragePct: number | null,
  curtailmentRequested: boolean,
): CategoryStatus | null {
  if (!curtailmentRequested) return null;
  if (coveragePct === null || !Number.isFinite(coveragePct)) return null;
  if (coveragePct >= 95) return 'PASS';
  if (coveragePct >= 80) return 'WARN';
  return 'FAIL';
}

/**
 * Did the SCENARIO ask for curtailment? Decided from declared intent, never from
 * observed events.
 *
 * Two wrong guards were tried before this one, and both would have shipped bugs:
 *
 *   `baselineKwh !== null` — WRONG. A baseline exists for ANY fleet-mode scenario;
 *   it is merely "what this fleet would have drawn uncurtailed". It says nothing
 *   about whether curtailment was requested. The archived `1000vcn-pass` run is
 *   the counter-example: 1000 VCNs enrolling and charging with NO setpoint
 *   commands at all (its own RESULT.md records responsiveness and
 *   fleet_performance as n/a for exactly that reason). Only 6 VCNs saw an SCP
 *   because nothing curtailed them — and this guard would have failed the run for it.
 *
 *   `dispatch.command_sent` events — WRONG, and circular. That is an OUTCOME. A
 *   total dispatch failure emits no such events, so the one case the metric exists
 *   to catch would silently escape grading.
 *
 * Scenario intent is neither. If the scenario declares setpoints, curtailment was
 * asked for, and coverage answers whether it reached the fleet — however badly the
 * run went.
 */
function wasCurtailmentRequested(scenario: unknown): boolean {
  return extractSetpointWindows(scenario).length > 0;
}

/**
 * Scan events for adapter.msg_received SetChargingProfile messages and collect
 * the distinct vcn_id values into a Set.
 *
 * This is an independent scan per D-05 — energy.ts owns its own Set and does
 * not share state with other modules.
 */
function countScpVcns(events: TelemetryEvent[]): Set<string> {
  const result = new Set<string>();
  for (const e of events) {
    if (e.event_type !== 'adapter.msg_received') continue;
    if (e.payload?.['action'] !== 'SetChargingProfile') continue;
    if (typeof e.vcn_id === 'string' && e.vcn_id.length > 0) {
      result.add(e.vcn_id);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


interface EnergyAccumulator {
  deliveredKwh: number;
  meteredKwh: number;
}

function extractEnergyAccumulators(events: TelemetryEvent[]): EnergyAccumulator[] {
  const accumulators: EnergyAccumulator[] = [];
  for (const e of events) {
    if (e.event_type !== 'session.energy_accumulator') continue;
    const deliveredKwh = (e.payload.delivered_kwh as number) ?? 0;
    const meteredKwh = (e.payload.metered_kwh as number) ?? 0;
    accumulators.push({ deliveredKwh, meteredKwh });
  }
  return accumulators;
}

/**
 * Sync-path twin of the streaming meter-sample state (F136). Folds through the
 * SAME `accumulateMeterSample` the accumulator uses, so the two paths cannot
 * disagree by construction — F044 exists because they have before.
 *
 * `session.ev_model_config` is emitted once per VCN at session start, and only
 * when a physics simulator was created (adapters/ocpp16j/index.ts:620), which
 * makes it the marker for "this VCN's register is a real integral".
 */
function extractMeterSeries(events: TelemetryEvent[]): {
  seriesByVcn: Map<string, MeterSeries>;
  physicsVcns: Set<string>;
} {
  const seriesByVcn = new Map<string, MeterSeries>();
  const physicsVcns = new Set<string>();

  for (const e of events) {
    if (typeof e.vcn_id !== 'string' || e.vcn_id.length === 0) continue;

    if (e.event_type === 'model.meter_sample') {
      accumulateMeterSample(
        seriesByVcn,
        e.vcn_id,
        e.ts.logical_s,
        (e.payload.power_kw as number) ?? 0,
        (e.payload.energy_kwh as number) ?? 0,
      );
    } else if (e.event_type === 'session.ev_model_config') {
      physicsVcns.add(e.vcn_id);
    }
  }

  return { seriesByVcn, physicsVcns };
}

// ---------------------------------------------------------------------------
// Metric 4.1 — Reporting Sampling Fidelity
//
// F136 replaced `meter_accuracy_pct` here. That metric was
// `mean(metered_kwh / delivered_kwh)`, and it could only ever report 100:
// before F135 both sides evaluated the identical `powerKw * deltaS / 3.6`
// expression two lines apart, and after F135 both read the same 50 ms
// trapezoidal register (adapters/ocpp16j/physics_integration.ts:396,:475).
// It read exactly 100 in 45 of the 53 scorecards on disk; the other 8 were
// stub sessions where it was arbitrary rather than meaningful (one reads
// 22592%). Modelling a real meter error was rejected — it would invent an
// accuracy class from no data, and it would grade OUR simulator rather than
// the CSMS under test, which is not what a customer is validating.
//
// What is measured instead: the cost of the REPORTING interval. Reconstruct
// energy from the reported `Power.Active.Import` series the way a downstream
// consumer would, and compare it against the truth over exactly that same
// window. This answers a real question — "what does my chosen
// meterValuesIntervalSeconds cost me in accuracy?" — and it is a different
// question from meter accuracy, hence the rename.
//
// UNGATED, deliberately. Fidelity is set by the reporting interval and by how
// hard the scenario ramps, both of which are scenario choices, not platform
// quality. An absolute threshold would fail a correct run that samples slowly
// on purpose — the same trap that made grading `curtailment_effectiveness_pct`
// a bug in F137. So this returns no status and joins INFORMATIONAL_METRICS.
// If a post-F135 run ever shows a spread worth gating, gate it then, on data.
// ---------------------------------------------------------------------------

/**
 * Per-VCN reconstruction state, folded incrementally so the sync and streaming
 * paths can share one accumulator and cannot drift (F044).
 * O(N_vcns), not O(N_samples).
 */
interface MeterSeries {
  firstEnergyKwh: number;
  lastEnergyKwh: number;
  lastLogicalS: number;
  lastPowerKw: number;
  reconstructedKwh: number;
  count: number;
}

/**
 * Fold one `model.meter_sample` into the per-VCN series.
 *
 * Trapezoidal, not rectangular: the rectangle rule is biased by half a step of
 * ramp on every interval, and a ramp is exactly where sampling error lives —
 * the same reasoning that picked trapezoid for the 50 ms integral in F135.
 */
function accumulateMeterSample(
  seriesByVcn: Map<string, MeterSeries>,
  vcnId: string,
  logicalS: number,
  powerKw: number,
  energyKwh: number,
): void {
  const s = seriesByVcn.get(vcnId);
  if (s === undefined) {
    seriesByVcn.set(vcnId, {
      firstEnergyKwh: energyKwh,
      lastEnergyKwh: energyKwh,
      lastLogicalS: logicalS,
      lastPowerKw: powerKw,
      reconstructedKwh: 0,
      count: 1,
    });
    return;
  }

  // dt <= 0 means a duplicate or out-of-order sample; contributing it would
  // subtract energy from the reconstruction. Skip the interval, keep the count.
  const dtS = logicalS - s.lastLogicalS;
  if (dtS > 0) {
    s.reconstructedKwh += ((powerKw + s.lastPowerKw) / 2) * dtS / 3600;
    s.lastLogicalS = logicalS;
    s.lastPowerKw = powerKw;
    s.lastEnergyKwh = energyKwh;
  }
  s.count += 1;
}

function computeSamplingFidelity(
  seriesByVcn: Map<string, MeterSeries>,
  physicsVcns: Set<string>,
): { pct: number | undefined } {
  const ratios: number[] = [];

  for (const [vcnId, s] of seriesByVcn) {
    // Stub sessions advance the register by a FIXED `meterValueWhIncrement`
    // that is unrelated to the reported power
    // (adapters/ocpp16j/physics_integration.ts:408), so their ratio is
    // arbitrary rather than a fidelity measurement. That is the 22592% in
    // runs/b844062f-.../metrics/scorecard.json. Physics sessions only.
    if (!physicsVcns.has(vcnId)) continue;

    // Two samples bound one interval, which the reconstruction reproduces
    // exactly; three is the minimum that can disagree with the truth.
    if (s.count < 3) continue;

    // Truth over EXACTLY the reconstructed window, taken from the reported
    // register endpoints. Using the session total instead would compare
    // different spans: the first sample lands one interval after the session
    // starts, and that boundary gap alone reads as ~9% on a 160 s session —
    // an artifact of the window, not of the sampling.
    const trueKwh = s.lastEnergyKwh - s.firstEnergyKwh;
    if (trueKwh <= 0) continue;

    ratios.push((s.reconstructedKwh / trueKwh) * 100);
  }

  if (ratios.length === 0) return { pct: undefined };

  const mean = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  return { pct: Math.round(mean * 100) / 100 };
}

// ---------------------------------------------------------------------------
// Metric 4.3 — Session Energy Throughput
// ---------------------------------------------------------------------------

function computeSessionEnergyThroughput(accumulators: EnergyAccumulator[]): {
  totalKwh: number | undefined;
  status: CategoryStatus | null;
} {
  if (accumulators.length === 0) return { totalKwh: undefined, status: null };

  const total = accumulators.reduce((sum, a) => sum + a.deliveredKwh, 0);
  const rounded = Math.round(total * 1000) / 1000;

  const status: CategoryStatus = total > 0 ? 'PASS' : 'WARN';
  return { totalKwh: rounded, status };
}

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

/** Return type of {@link createEnergyAccumulator} — streaming accumulator interface for Category 4. */
export interface EnergyStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  finalize(): EnergyResult;
}

/**
 * Factory that creates a streaming accumulator for Category 4 (Energy).
 * Use createEnergyAccumulator when the telemetry file exceeds the 500 MB dual-path gate
 * (Phase 25) — it processes events one at a time in O(1) memory per event.
 *
 * scenario is captured at construction time so window boundaries are known before streaming.
 * baselineInput is captured at construction time; its sessions.length determines mode at
 * construction time (fleet vs CSMS Injection — EXCLUSIVE mode selection, REVIEWS HIGH item 3).
 * State is O(N_energy_events) + O(N_vcns × N_windows × N_distinct_power_levels) — bounded.
 */
export function createEnergyAccumulator(scenario?: unknown, baselineInput?: BaselineInput): EnergyStreamAccumulator {
  // 4.1 Reporting sampling fidelity (F136) — O(N_vcns), folded incrementally
  const seriesByVcn = new Map<string, MeterSeries>();
  const physicsVcns = new Set<string>();

  // Session totals — feed throughput (4.3) and the metered_kwh_total diagnostic
  const accumulatorsList: EnergyAccumulator[] = []; // bounded by N_energy_events

  // 4.3 Session energy throughput
  let totalDeliveredKwh = 0;

  // Phase 27 — ENRG-01 owned state (D-05 + the project's owned-Maps invariant).
  // Each variable is exclusively owned by this closure; no other module reads or writes them.
  //
  // vcn.state_transition payload contract — grounded in metrics/reliability.ts:65-66 (stateOf helper):
  //   Values are strings; runtime emits lowercase (active/enrolled/finishing);
  //   older fixtures use uppercase; normalize both via .toUpperCase().
  //   Canonical values used here: ACTIVE (charging session), ENROLLED (ready, not charging),
  //   STOPPED / IDLE / FINISHING (session ended).
  //   Session start = to_state === 'ACTIVE'. Session stop = from_state === 'ACTIVE'.
  //   See metrics/reliability.ts:65-66 stateOf helper for the same pattern (REVIEWS HIGH item 4).
  const sessionCollector = createSessionCollector();         // D-03 sessions, shared machine (F151)
  const vcnsWithScp = new Set<string>();                    // SCP coverage counter (D-05)
  let sawPowerOutput = false;                               // hasPowerData proxy (F154)

  return {
    streamingAccumulate(e: TelemetryEvent) {
      if (e.event_type === 'session.energy_accumulator') {
        const deliveredKwh = (e.payload.delivered_kwh as number) ?? 0;
        const meteredKwh = (e.payload.metered_kwh as number) ?? 0;
        accumulatorsList.push({ deliveredKwh, meteredKwh });
        totalDeliveredKwh += deliveredKwh;
      } else if (e.event_type === 'model.meter_sample') {
        // F136 — same fold as the sync path's extractMeterSeries, deliberately
        // sharing one function so the two cannot drift (F044).
        if (typeof e.vcn_id !== 'string' || e.vcn_id.length === 0) return;
        accumulateMeterSample(
          seriesByVcn,
          e.vcn_id,
          e.ts.logical_s,
          (e.payload.power_kw as number) ?? 0,
          (e.payload.energy_kwh as number) ?? 0,
        );
      } else if (e.event_type === 'session.ev_model_config') {
        if (typeof e.vcn_id === 'string' && e.vcn_id.length > 0) physicsVcns.add(e.vcn_id);
      } else if (e.event_type === 'model.power_output') {
        // Presence-only: mirrors the sync path's `powerSamples.length > 0` for
        // the hasPowerData n/a gate below. No per-window binning needed now
        // that control signal resolution (F154) is gone.
        sawPowerOutput = true;
      } else if (e.event_type === 'vcn.state_transition') {
        // Shared state machine — see createSessionCollector (F151).
        sessionCollector.accept(e);
      } else if (e.event_type === 'adapter.msg_received') {
        // SCP coverage tracking — Set semantics prevent double-count (D-05)
        if (e.payload?.['action'] === 'SetChargingProfile' &&
            typeof e.vcn_id === 'string' && e.vcn_id.length > 0) {
          vcnsWithScp.add(e.vcn_id);
        }
      }
    },

    finalize(): EnergyResult {
      const hasPowerData = sawPowerOutput;
      const hasEnergyData = accumulatorsList.length > 0;

      // Early return for empty stream — D-06: the 3 new Phase 27 fields are ABSENT
      // (not null) from this early-return path, matching sync-path behavior in Plan 02 Test A.
      if (!hasPowerData && !hasEnergyData) return { status: 'n/a' };

      // 4.1 Reporting sampling fidelity — informational, contributes NO status
      const fidelity = computeSamplingFidelity(seriesByVcn, physicsVcns);

      // 4.3 Session energy throughput
      const throughput = computeSessionEnergyThroughput(accumulatorsList);

      // Phase 27 mode-exclusive session selection — see resolveEffectiveBaselineInput.
      // F137 hoisted this above the statuses array: scp_coverage_pct contributes to
      // the verdict, so its inputs must exist before worstStatus.
      const baselineKwh = computeBaselineKwh(
        resolveEffectiveBaselineInput(baselineInput, sessionCollector.sessions),
      );
      const vcnCount =
        (baselineInput?.vcnCount != null &&
          Number.isFinite(baselineInput.vcnCount) &&
          baselineInput.vcnCount > 0)
          ? baselineInput.vcnCount
          : 0;
      const scpCoveragePct =
        vcnCount > 0 ? Math.round((vcnsWithScp.size / vcnCount) * 10000) / 100 : null;
      const scpCoverageStatus = computeScpCoverageStatus(
        scpCoveragePct,
        // Scenario is fixed for the life of the accumulator; intent cannot change mid-stream.
        wasCurtailmentRequested(scenario),
      );

      // Collect statuses. D-06 status isolation still holds for energy_baseline_kwh
      // and curtailment_effectiveness_pct; scp_coverage_pct was narrowed out of it
      // by F137 and DOES contribute. Sync path mirrors this exactly.
      // F136: sampling fidelity is NOT here on purpose — see Metric 4.1.
      const statuses: CategoryStatus[] = [];
      if (throughput.status) statuses.push(throughput.status);
      if (scpCoverageStatus) statuses.push(scpCoverageStatus);

      if (statuses.length === 0) return { status: 'n/a' };

      const overall = worstStatus(statuses);
      const result: EnergyResult = { status: overall };
      if (fidelity.pct !== undefined) result.sampling_fidelity_pct = fidelity.pct;
      if (throughput.totalKwh !== undefined) result.session_energy_throughput_kwh = throughput.totalKwh;

      // Phase 32: SCORE-06 diagnostics — accumulator totals
      if (accumulatorsList.length > 0) {
        result.sessions_count = accumulatorsList.length;
        result.metered_kwh_total = Math.round(
          accumulatorsList.reduce((s, a) => s + a.meteredKwh, 0) * 1000,
        ) / 1000;
      }

      // Phase 27 fields — all three computed above (F137 hoist); assigned here so
      // the emitted key ORDER is unchanged. Behavior Test 10 asserts byte-identical
      // JSON across two identical calls, which key order would break.
      result.energy_baseline_kwh = baselineKwh;
      result.curtailment_effectiveness_pct = computeEffectiveness(baselineKwh, throughput.totalKwh);
      result.scp_coverage_pct = scpCoveragePct;

      // Phase 32: SCORE-06 diagnostics — vcns_enrolled and vcns_with_scp_count
      if (vcnCount > 0) result.vcns_enrolled = vcnCount;
      if (vcnsWithScp.size > 0) result.vcns_with_scp_count = vcnsWithScp.size;

      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export function computeEnergy(
  events: TelemetryEvent[],
  scenario?: unknown,
  baselineInput?: BaselineInput,
): EnergyResult {
  if (events.length === 0) return { status: 'n/a' };

  const powerSamples = extractPowerSamples(events);
  const accumulators = extractEnergyAccumulators(events);

  // Check if there's any relevant data
  const hasPowerData = powerSamples.length > 0;
  const hasEnergyData = accumulators.length > 0;

  if (!hasPowerData && !hasEnergyData) return { status: 'n/a' };

  const { seriesByVcn, physicsVcns } = extractMeterSeries(events);
  const fidelity = computeSamplingFidelity(seriesByVcn, physicsVcns);
  const throughput = computeSessionEnergyThroughput(accumulators);

  // F137: coverage must be computed BEFORE worstStatus so it can contribute.
  // The other two Phase 27 fields stay after it, per the narrowed D-06.
  // F151 — CSMS-Injection mode derives its sessions from vcn.state_transition,
  // the same way the streaming path does. Without this the sync path returned a
  // null baseline (and so a null curtailment_effectiveness_pct) for exactly the
  // runs the streaming path graded.
  const sessionCollector = createSessionCollector();
  for (const e of events) sessionCollector.accept(e);
  const baselineKwh = computeBaselineKwh(
    resolveEffectiveBaselineInput(baselineInput, sessionCollector.sessions),
  );
  const vcnsWithScp = countScpVcns(events);
  const vcnCount =
    baselineInput?.vcnCount != null &&
    Number.isFinite(baselineInput.vcnCount) &&
    baselineInput.vcnCount > 0
      ? baselineInput.vcnCount
      : 0;
  const scpCoveragePct =
    vcnCount > 0 ? Math.round((vcnsWithScp.size / vcnCount) * 10000) / 100 : null;
  const scpCoverageStatus = computeScpCoverageStatus(scpCoveragePct, wasCurtailmentRequested(scenario));

  // Collect defined statuses.
  // F136: sampling fidelity is NOT here on purpose — see Metric 4.1.
  const statuses: CategoryStatus[] = [];
  if (throughput.status) statuses.push(throughput.status);
  if (scpCoverageStatus) statuses.push(scpCoverageStatus);

  if (statuses.length === 0) return { status: 'n/a' };

  const overall = worstStatus(statuses);

  const result: EnergyResult = { status: overall };
  if (fidelity.pct !== undefined) result.sampling_fidelity_pct = fidelity.pct;
  if (throughput.totalKwh !== undefined)
    result.session_energy_throughput_kwh = throughput.totalKwh;

  // Phase 27 — ENRG-01 fields. D-06 status isolation still holds for these TWO:
  // both are scenario-shaped, so no absolute threshold is meaningful for them.
  // `scp_coverage_pct` was narrowed out of D-06 by F137 and is graded above.
  result.energy_baseline_kwh = baselineKwh;
  result.curtailment_effectiveness_pct = computeEffectiveness(baselineKwh, throughput.totalKwh);
  result.scp_coverage_pct = scpCoveragePct;

  // Phase 32: SCORE-06 diagnostics — accumulator totals (sync path)
  if (accumulators.length > 0) {
    result.sessions_count = accumulators.length;
    result.metered_kwh_total = Math.round(
      accumulators.reduce((s, a) => s + a.meteredKwh, 0) * 1000,
    ) / 1000;
  }
  if (vcnCount > 0) result.vcns_enrolled = vcnCount;
  if (vcnsWithScp.size > 0) result.vcns_with_scp_count = vcnsWithScp.size;

  return result;
}
