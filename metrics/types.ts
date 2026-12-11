// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared TypeScript types for the VCN-BENCH metrics system.
 * All metric category modules and the score orchestrator import from here.
 */

// ---------------------------------------------------------------------------
// Core event type (matches JSONL telemetry structure)
// ---------------------------------------------------------------------------

export interface TelemetryEvent {
  event_type: string;
  vcn_id?: string | null;
  ts: {
    logical_s: number;
    iso?: string;
    wall_clock?: string;
  };
  payload: Record<string, unknown>;
  severity?: string;
  source?: { module: string };
}

// ---------------------------------------------------------------------------
// Verdict / status types
// ---------------------------------------------------------------------------

export type CategoryStatus = 'PASS' | 'WARN' | 'FAIL' | 'n/a';

export interface CategoryResult {
  status: CategoryStatus;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Per-category result interfaces
// ---------------------------------------------------------------------------

export interface ReliabilityResult extends CategoryResult {
  status: CategoryStatus;
  uptime_pct?: number;
  session_start_success_rate?: number;
  /**
   * Share of OCPP StopTransaction sends that the CSMS acknowledged.
   * Falls back to VCN state transitions only when a run has no OCPP layer
   * (stub adapter) — see `session_stop_source` and F130.
   */
  session_stop_success_rate?: number;
  /**
   * Set to `'state_transitions'` when the fallback produced the rate above.
   * That path cannot report below 100% (F130), so treat it as "not measured
   * against a CSMS" rather than as a result. Absent = real OCPP correlation.
   */
  session_stop_source?: 'state_transitions';
  sessions_stopped_acked?: number;
  sessions_stopped_total?: number;
  event_reliability_pct?: number;
  energy_delivery_reliability_pct?: number;
  // Phase 29-01: count fields (D-02) — optional for backward compat with stored metricsJson
  commands_confirmed?: number;
  commands_sent?: number;
  sessions_started_successfully?: number;
  sessions_started_total?: number;
  auth_accepted?: number;
  auth_sent?: number;
  auth_success_rate?: number;
  // Phase 32: SCORE-06 diagnostics
  uptime_snapshots_total?: number;
  uptime_snapshots_operational?: number;
}

export interface ResponsivenessResult extends CategoryResult {
  status: CategoryStatus;
  curtailment_response_time_p95_s?: number;
  curtailment_response_time_p50_s?: number;
  curtailment_response_time_max_s?: number;
  curtailment_event_count?: number;
  raise_response_time_p95_s?: number;
  raise_response_time_p50_s?: number;
  raise_event_count?: number;
  device_response_time_p50_s?: number;
  device_response_time_p95_s?: number;
  ramp_time_p50_s?: number;
  ramp_time_p95_s?: number;
  data_exchange_latency_p50_s?: number;
  data_exchange_latency_p95_s?: number;
  fault_report_latency_p50_s?: number;
  // Phase 29-01: count fields (D-02/D-03) — optional for backward compat with stored metricsJson
  curtailment_commands_confirmed?: number;
  curtailment_commands_total?: number;
  scp_received_count?: number;
  // Phase 32: SCORE-06 diagnostics
  device_response_time_max_s?: number;
  worst_curtailment_vcn_id?: string;
  worst_curtailment_latency_s?: number;
  worst_device_response_vcn_id?: string;
  worst_device_response_latency_s?: number;
}

export interface FleetPerformanceResult extends CategoryResult {
  status: CategoryStatus;
  bid_fulfillment_pct?: number;
  sustained_delivery_pct?: number;
  fleet_availability_pct?: number;
  rebound_severity_pct?: number;
  peak_load_reduction_pct?: number;
  fleet_cap_compliance_pct?: number;
  site_cap_compliance_pct?: number;  // CR-02: Opti-VGI envelope-based cap compliance; previously overwrote bid_fulfillment_pct
  site_cap_kw_threshold?: number;
  // Phase 32: SCORE-06 diagnostics — bid fulfillment window-level fields
  bid_total_windows?: number;
  bid_mean_error_pct?: number;
  bid_worst_interval_error_pct?: number;
  bid_worst_interval_timestamp?: number;
  // Phase 32: SCORE-06 diagnostics — sustained delivery direction split
  sustained_total_windows?: number;
  sustained_windows_compliant?: number;
  sustained_windows_above?: number;
  sustained_windows_below?: number;
  // Phase 32: SCORE-06 diagnostics — fleet cap breach tracking
  cap_breach_count?: number;
  cap_largest_breach_kw?: number;
  cap_largest_breach_timestamp?: number;
  // Phase 32: SCORE-06 diagnostics — rebound severity
  max_rebound_kw?: number;
  rebound_affected_vcns?: number;
  // Phase 32: SCORE-06 diagnostics — fleet availability averages
  avg_vcns_enrolled?: number;
  avg_vcns_delivering?: number;
}

export interface EnergyResult extends CategoryResult {
  status: CategoryStatus;
  /**
   * F136 — energy rebuilt from the REPORTED MeterValues power series, as a
   * percentage of the truth over that same window. 100 = the reporting
   * interval loses nothing. Replaced `meter_accuracy_pct`, which was
   * structurally 100. INFORMATIONAL: never graded, because fidelity is set by
   * the scenario's reporting interval and ramp rate, not by platform quality.
   */
  sampling_fidelity_pct?: number;
  session_energy_throughput_kwh?: number;
  /** Phase 27 — ENRG-01: synthetic unmanaged-run baseline (kWh). Null when BaselineInput absent or invalid. */
  energy_baseline_kwh?: number | null;
  /** Phase 27 — ENRG-01: curtailment effectiveness as a percentage. Null when baseline is null or actual is unavailable. */
  curtailment_effectiveness_pct?: number | null;
  /** Phase 27 — ENRG-01: fraction of VCNs that received a SetChargingProfile, as a percentage. Null when vcnCount <= 0. */
  scp_coverage_pct?: number | null;
  // Phase 32: SCORE-06 diagnostics
  sessions_count?: number;
  metered_kwh_total?: number;
  vcns_enrolled?: number;
  vcns_with_scp_count?: number;
}

export interface MissedMessage {
  action: string;
  vcn_id: string;
  logical_s: number;
}

export interface InteroperabilityResult extends CategoryResult {
  status: CategoryStatus;
  /** @deprecated use vcn_to_lms_ack_rate — kept for back-compat with stored metricsJson */
  data_exchange_success_rate?: number;
  schema_compliance_rate?: number;
  auth_success_rate?: number;
  protocol_conformance_pct?: number;
  // Phase 32: SCORE-06 diagnostics (back-compat)
  /** @deprecated use vcn_to_lms_sent / vcn_to_lms_acked */
  calls_total?: number;
  /** @deprecated use vcn_to_lms_sent / vcn_to_lms_acked */
  calls_matched?: number;
  messages_total?: number;
  schema_errors_count?: number;
  vcns_checked?: number;
  vcns_passing?: number;
  // Bidirectional ack metrics
  vcn_to_lms_ack_rate?: number;
  vcn_to_lms_sent?: number;
  vcn_to_lms_acked?: number;
  vcn_to_lms_missed?: MissedMessage[];
  lms_to_vcn_ack_rate?: number;
  lms_to_vcn_sent?: number;
  lms_to_vcn_acked?: number;
  lms_to_vcn_missed?: MissedMessage[];
  // Phase 33: SCP dispatch spread (LMS transport diagnostic)
  /** Max time between first and last VCN receiving a new SCP limit at a curtailment transition (seconds). */
  scp_dispatch_spread_s?: number;
  /** Number of site-limit step transitions evaluated for dispatch spread. */
  scp_dispatch_transition_count?: number;
  /** True when scp_dispatch_spread_s exceeds SCP_DISPATCH_SPREAD_THRESHOLD_S (5s). */
  scp_dispatch_degraded?: boolean;
}

export interface PlatformHealthResult extends CategoryResult {
  status: CategoryStatus;
  /**
   * Back-compat ALIAS — value === scheduler_tick_drift_p99_ms.
   * Kept so stored metricsJson from runs predating the Phase 14-02 split
   * still renders without losing the field name. New code SHOULD prefer
   * `scheduler_tick_drift_p99_ms` for the tick-cadence signal.
   */
  timing_fidelity_p99_ms?: number;
  /**
   * Phase 14-02: p99 of wall-clock scheduler tick drift in milliseconds.
   * Independent of handler execution time — measures cadence only.
   * Source: `rm.schedulerDriftMs` populated by `DeterministicScheduler.run()`.
   */
  scheduler_tick_drift_p99_ms?: number;
  rss_peak_mb?: number;
  event_loop_lag_p99_ms?: number;
  vcn_success_rate?: number;
  safety_envelope_violations?: number;
  // Phase 32: SCORE-06 diagnostics
  scheduler_tick_drift_p50_ms?: number;
  scheduler_tick_drift_max_ms?: number;
  drift_events_over_10ms?: number;
  event_loop_lag_p50_ms?: number;
  event_loop_lag_max_ms?: number;
  lag_events_over_25ms?: number;
  rss_avg_mb?: number;
  rss_at_end_mb?: number;
  vcns_total?: number;
  vcns_failed?: number;
  worst_violation_kw?: number;
}

// ---------------------------------------------------------------------------
// Top-level scorecard result
// ---------------------------------------------------------------------------

export interface ScorecardResult {
  schema_version: string;
  run_id: string;
  generated_at: string;
  overall: CategoryStatus;
  overall_status: string;
  categories: {
    reliability: ReliabilityResult;
    responsiveness: ResponsivenessResult;
    fleet_performance: FleetPerformanceResult;
    energy: EnergyResult;
    interoperability: InteroperabilityResult;
    platform_health: PlatformHealthResult;
  };
  critical_failures: string[];
  warnings: string[];
  summary: { pass: number; fail: number; warn: number; 'n/a': number; total: number };
  /** Maps vcnId → EV model name as observed from session.ev_model_config telemetry events. */
  vcn_model_map?: Record<string, string>;
  metrics: Array<{
    name: string;
    status: string;
    value: number | null;
    threshold: number | null;
    unit: string | null;
    reason: string | null;
    details: Record<string, unknown>;
  }>;
}

// ---------------------------------------------------------------------------
// Scenario timeline readers — SHARED (F045)
//
// `extractPowerSamples` and `extractSetpointWindows` were file-private copies
// in BOTH metrics/energy.ts and metrics/fleet_performance.ts. The power one was
// byte-identical; the window one differed by a single field. Because they were
// private, each carried the F001 `type`/`action` bug independently, and fixing
// one did not fix the other — which is exactly what happened: fleet_performance
// gained the F013 `runStartLogicalS` rebase and energy's copy did not, for eight
// months, under a comment claiming the two were "kept in lockstep".
//
// A comment cannot enforce lockstep. One function can.
// ---------------------------------------------------------------------------

/** One `model.power_output` telemetry sample, flattened for window arithmetic. */
export interface PowerSample {
  logicalS: number;
  powerKw: number;
  vcnId: string | null | undefined;
}

/**
 * A fleet-level setpoint window.
 *
 * Note there is no `vcn_id`: a produced scenario emits one setpoint event PER
 * VCN at the SAME offset, and those N events are ONE fleet window, not N. The
 * previous exported `SetpointWindow` in this file had a `vcn_id` and snake_case
 * fields, matched neither implementation, and had zero importers repo-wide — a
 * stale design that the real code had already moved past. Removed with F045.
 */
export interface SetpointWindow {
  id: string;
  tStartS: number;
  tEndS: number | null;
  targetKw: number;
  complianceThresholdPct: number;
}

/** Minimal structural view of a resolved scenario — only `timeline` is read. */
export interface ScenarioLike {
  timeline?: Array<Record<string, unknown>>;
}

export function extractPowerSamples(events: TelemetryEvent[]): PowerSample[] {
  const samples: PowerSample[] = [];
  for (const e of events) {
    if (e.event_type !== 'model.power_output') continue;
    samples.push({
      logicalS: e.ts.logical_s,
      powerKw: (e.payload.power_kw as number) ?? 0,
      vcnId: e.vcn_id,
    });
  }
  return samples;
}

/**
 * Derive fleet setpoint windows from a scenario timeline.
 *
 * Two shapes reach this function and BOTH must work:
 *
 *   produced  { action: 'control.setpoint', target: 'vcn_0', offset_ms,
 *               params: { setpoint_kw } }        <- scenario/loader.js:56
 *   legacy    { type: 'session.setpoint', t_s, data: { limit_kw } }
 *
 * The loader normalizes to `action` and never writes `type`, so matching on
 * `type` alone matched nothing on every real run and left sustained_delivery_pct
 * and rebound_severity_pct permanently absent (F001). Measured across every
 * stored resolved_scenario.json: 6,361 of 6,361 setpoint events use the produced
 * shape, none carries `t_s`, and none carries `event_window_id` — so the
 * positional `window_N` fallback below is the only path real data ever takes.
 *
 * @param runStartLogicalS Scenario offsets are RUN-RELATIVE; telemetry samples
 *   carry ABSOLUTE logical_s (a real run starts at 1783371347.781 with its
 *   setpoint at offset 15 s). Windows must be rebased or every boundary
 *   comparison is meaningless: unrebased, samples fail `logS < tEndS` for all
 *   but the open-ended final window, the whole run collapses into it, and
 *   per-window power sets merge. Defaults to 0 so relative-time fixtures work.
 */
export function extractSetpointWindows(
  scenario: unknown,
  runStartLogicalS = 0,
): SetpointWindow[] {
  if (!scenario || typeof scenario !== 'object') return [];
  const s = scenario as ScenarioLike;
  const timeline = s.timeline;
  if (!Array.isArray(timeline)) return [];

  const setpointGroups = new Map<number, { kws: number[]; id?: string; threshold?: number }>();

  for (const event of timeline) {
    const verb = (event['action'] ?? event['type']) as string | undefined;
    if (verb !== 'control.setpoint' && verb !== 'session.setpoint') continue;

    const p = ((event['params'] ?? event['data']) as Record<string, unknown>) ?? {};

    let tStartS = 0;
    if (typeof event['t_s'] === 'number') {
      tStartS = event['t_s'];
    } else if (typeof event['offset_ms'] === 'number') {
      tStartS = event['offset_ms'] / 1000;
    }

    const rawKw = p['setpoint_kw'] ?? p['limit_kw'];
    const targetKw = typeof rawKw === 'number' ? rawKw : 0;

    // Produced scenarios emit ONE setpoint event PER VCN, all at the same offset.
    // That is a single fleet window, not N windows — grouping by tStartS is what
    // makes the window non-degenerate. Without it, tEndS resolves to the next
    // window's identical tStartS, every window is zero-length, samplesInWindow
    // returns nothing, and the metrics stay undefined even with the key fixed.
    let g = setpointGroups.get(tStartS);
    if (!g) {
      g = { kws: [] };
      setpointGroups.set(tStartS, g);
    }
    g.kws.push(targetKw);
    // First non-null wins for the per-window annotations.
    if (g.id === undefined && typeof p['event_window_id'] === 'string') {
      g.id = p['event_window_id'];
    }
    if (g.threshold === undefined && typeof p['compliance_threshold_pct'] === 'number') {
      g.threshold = p['compliance_threshold_pct'];
    }
  }

  const windows: SetpointWindow[] = [];
  for (const [relStartS, g] of [...setpointGroups.entries()].sort((a, b) => a[0] - b[0])) {
    // MEAN, not sum: consumers compute the fleet target as `targetKw * vcnCount`
    // (see computeBidFulfillment). Mean x count reconstructs the true fleet sum for
    // a heterogeneous fleet, and collapses to the shared value for a uniform one.
    const targetKw = g.kws.reduce((a, b) => a + b, 0) / g.kws.length;
    windows.push({
      id: g.id ?? `window_${windows.length + 1}`,
      tStartS: relStartS + runStartLogicalS,
      tEndS: null,
      targetKw,
      complianceThresholdPct: g.threshold ?? 5, // default 5%
    });
  }

  // Fill tEndS for all but the last window
  for (let i = 0; i < windows.length - 1; i++) {
    windows[i].tEndS = windows[i + 1].tStartS;
  }

  return windows;
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Returns the p-th percentile from a sorted numeric array, nearest-rank with
 * ceiling. Array must be sorted ascending before calling.
 *
 * NEVER interpolates — the result is always a value that was actually observed.
 * That is the right shape for a latency SLO ("95% of responses came in under
 * this many seconds"), which is every caller today.
 *
 * F046: this is NOT the same thing as `median()` below, and `percentile(x, 50)`
 * is NOT `median(x)`. See the note on `median` for why both exist.
 *
 * F047: throws on an empty array rather than returning 0. A published
 * `p95 = 0 ms` is indistinguishable from a genuinely excellent run, so a silent
 * 0 here would be a fabricated PASS on a compliance artifact. Every one of the
 * current call sites is already inside a `length > 0` guard, so this is
 * unreachable today — the throw is what keeps it that way.
 */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    throw new RangeError(
      'percentile() called on an empty array — guard the call site with a length check; ' +
      'returning 0 would publish a fabricated result',
    );
  }
  const idx = Math.min(
    Math.max(Math.ceil((sorted.length * p) / 100) - 1, 0),
    sorted.length - 1,
  );
  return sorted[idx];
}

/**
 * True statistical median: interpolates (averages the two middle values) on an
 * even-length input. Sorts a copy, so the input need not be sorted.
 *
 * F046 — why this is not just `percentile(values, 50)`:
 *   median([10, 20])            === 15   (interpolated)
 *   percentile([10, 20], 50)    === 10   (an observed value)
 *
 * Both definitions are correct for different jobs. `percentile` answers "what
 * latency did 50% of requests beat", where inventing a number nobody measured
 * would be wrong. `median` answers "what is the middle of this distribution",
 * where interpolation is the textbook definition.
 *
 * F154 — this function's only caller, `control_signal_resolution_kw` in
 * energy.ts, was deleted 2026-09-28 (operator-ratified: the metric didn't
 * measure CSMS behavior). No current caller. Kept here, next to `percentile`,
 * so the median/percentile distinction stays documented for the next metric
 * that needs one.
 */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Returns the worst status from an array of CategoryStatus values.
 * Precedence: FAIL > WARN > PASS > n/a
 */
export function worstStatus(statuses: CategoryStatus[]): CategoryStatus {
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.includes('WARN')) return 'WARN';
  if (statuses.includes('PASS')) return 'PASS';
  return 'n/a';
}
