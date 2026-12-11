// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * metrics/metadata.ts — Single source of truth for per-metric direction-of-good,
 * normalizability, unit, label, and rounding tolerance.
 *
 * Consumed by:
 *   - client/src/components/run/compare-scorecard.tsx (renders deltas with correct color)
 *   - client/src/components/run/compare-overlay-chart.tsx (per-VCN normalization)
 *   - any code that needs to know whether to normalize a metric by fleet size
 *
 * Plan 14-01 (Phase 14 / Run Comparison). See PLAN.md and RESEARCH §5.
 *
 * Rules (D-07, D-16):
 *   - direction_of_good
 *       "higher": _pct, _rate, success_rate, uptime, availability, fulfillment,
 *                 throughput_kwh — improvement when candidate > baseline
 *       "lower":  _s, _ms, _mb, drift, latency, ramp/activation times,
 *                 rebound_severity, rss_peak — improvement when candidate < baseline
 *       "exact_zero": safety_envelope_violations — improvement only when candidate === 0
 *   - normalizable
 *       true:  kW, kWh, count, sessions (e.g., session_energy_throughput_kwh,
 *              safety_envelope_violations)
 *       false: ALL _pct, _rate, _s, _ms, _mb — never divide a percentage or time
 *              metric by vcnCount (Pitfall #2)
 *   - rounding_tolerance
 *       default 0.005 (i.e. half a tenth of a percent) for percentage fields;
 *       omit (= 0) for time / count / energy fields.
 *
 * Timing-fidelity rename (folded todo, RESEARCH §6):
 *   - timing_fidelity_p99_ms — back-compat alias (old stored metricsJson)
 *   - scheduler_tick_drift_p99_ms — new primary (50ms scheduler tick drift)
 *   - handler_dispatch_latency_p99_ms — renamed handler-latency
 *   All three are PlatformHealth / lower / not normalizable / unit "ms".
 */

export type MetricCategory =
  | "reliability"
  | "responsiveness"
  | "fleet_performance"
  | "energy"
  | "interoperability"
  | "platform_health";

/**
 * "toward_100" added by F136 for `sampling_fidelity_pct`, which is TWO-SIDED:
 * 98% and 102% are equally imperfect reconstructions, and 102 → 104 is a
 * regression, not an improvement. Its predecessor `meter_accuracy_pct` was
 * two-sided too and was marked "higher", so compare view painted a worsening
 * over-read green. Do not reuse "higher" for a metric whose ideal is a value
 * rather than an extreme.
 */
export type DirectionOfGood = "higher" | "lower" | "exact_zero" | "toward_100";

export interface MetricMetadata {
  key: string;
  label: string;
  unit: string;
  category: MetricCategory;
  direction_of_good: DirectionOfGood;
  normalizable: boolean;
  /** Delta within ±tolerance renders as neutral verdict. */
  rounding_tolerance?: number;
}

/** Default tolerance for percentage fields (0.005 percentage points). */
const PCT_TOL = 0.005;

function pct(
  key: string,
  label: string,
  category: MetricCategory,
  direction: DirectionOfGood,
): MetricMetadata {
  return {
    key,
    label,
    unit: "%",
    category,
    direction_of_good: direction,
    normalizable: false,
    rounding_tolerance: PCT_TOL,
  };
}

function rate(
  key: string,
  label: string,
  category: MetricCategory,
  direction: DirectionOfGood,
): MetricMetadata {
  // Rates in the codebase use 0..1 (e.g. session_start_success_rate) or 0..100
  // depending on origin; both share normalizable=false and the same tolerance.
  return {
    key,
    label,
    unit: "rate",
    category,
    direction_of_good: direction,
    normalizable: false,
    rounding_tolerance: PCT_TOL,
  };
}

function seconds(
  key: string,
  label: string,
  category: MetricCategory,
): MetricMetadata {
  return {
    key,
    label,
    unit: "s",
    category,
    direction_of_good: "lower",
    normalizable: false,
  };
}

function ms(
  key: string,
  label: string,
  category: MetricCategory,
): MetricMetadata {
  return {
    key,
    label,
    unit: "ms",
    category,
    direction_of_good: "lower",
    normalizable: false,
  };
}

function mb(
  key: string,
  label: string,
  category: MetricCategory,
): MetricMetadata {
  return {
    key,
    label,
    unit: "MB",
    category,
    direction_of_good: "lower",
    normalizable: false,
  };
}

export const METRIC_METADATA: Record<string, MetricMetadata> = {
  // -------------------------------------------------------------------------
  // Reliability — higher is better
  // -------------------------------------------------------------------------
  uptime_pct: pct("uptime_pct", "Control Service Uptime", "reliability", "higher"),
  session_start_success_rate: rate(
    "session_start_success_rate",
    "Session Start Success Rate",
    "reliability",
    "higher",
  ),
  session_stop_success_rate: rate(
    "session_stop_success_rate",
    "Session Stop Success Rate",
    "reliability",
    "higher",
  ),
  event_reliability_pct: pct(
    "event_reliability_pct",
    "Event Response Reliability",
    "reliability",
    "higher",
  ),
  energy_delivery_reliability_pct: pct(
    "energy_delivery_reliability_pct",
    "Energy Delivery Reliability",
    "reliability",
    "higher",
  ),

  // -------------------------------------------------------------------------
  // Responsiveness — lower is better
  // -------------------------------------------------------------------------
  curtailment_response_time_p50_s: seconds(
    "curtailment_response_time_p50_s",
    "Curtailment Response Time (p50)",
    "responsiveness",
  ),
  curtailment_response_time_p95_s: seconds(
    "curtailment_response_time_p95_s",
    "Curtailment Response Time (p95)",
    "responsiveness",
  ),
  curtailment_response_time_max_s: seconds(
    "curtailment_response_time_max_s",
    "Curtailment Response Time (max)",
    "responsiveness",
  ),
  curtailment_event_count: {
    key: "curtailment_event_count",
    label: "Curtailment Events",
    category: "responsiveness",
    unit: "count",
    direction_of_good: "higher",
    normalizable: true,
  },
  raise_response_time_p50_s: seconds(
    "raise_response_time_p50_s",
    "Raise Response Time (p50)",
    "responsiveness",
  ),
  raise_response_time_p95_s: seconds(
    "raise_response_time_p95_s",
    "Raise Response Time (p95)",
    "responsiveness",
  ),
  raise_event_count: {
    key: "raise_event_count",
    label: "Raise Events",
    category: "responsiveness",
    unit: "count",
    direction_of_good: "higher",
    normalizable: true,
  },
  device_response_time_p50_s: seconds(
    "device_response_time_p50_s",
    "Device Response Time (p50)",
    "responsiveness",
  ),
  device_response_time_p95_s: seconds(
    "device_response_time_p95_s",
    "Device Response Time (p95)",
    "responsiveness",
  ),
  ramp_time_p50_s: seconds("ramp_time_p50_s", "Ramp Time (p50)", "responsiveness"),
  ramp_time_p95_s: seconds("ramp_time_p95_s", "Ramp Time (p95)", "responsiveness"),
  data_exchange_latency_p50_s: seconds(
    "data_exchange_latency_p50_s",
    "Data Exchange Latency (p50)",
    "responsiveness",
  ),
  data_exchange_latency_p95_s: seconds(
    "data_exchange_latency_p95_s",
    "Data Exchange Latency (p95)",
    "responsiveness",
  ),
  fault_report_latency_p50_s: seconds(
    "fault_report_latency_p50_s",
    "Fault Report Latency (p50)",
    "responsiveness",
  ),

  // -------------------------------------------------------------------------
  // Fleet Performance
  // -------------------------------------------------------------------------
  bid_fulfillment_pct: pct(
    "bid_fulfillment_pct",
    "Bid Fulfillment Rate",
    "fleet_performance",
    "higher",
  ),
  sustained_delivery_pct: pct(
    "sustained_delivery_pct",
    "Sustained Delivery Compliance",
    "fleet_performance",
    "higher",
  ),
  fleet_availability_pct: pct(
    "fleet_availability_pct",
    "Fleet Availability",
    "fleet_performance",
    "higher",
  ),
  // Fleet cap compliance — higher (more timestamps in-cap) is better
  fleet_cap_compliance_pct: pct(
    "fleet_cap_compliance_pct",
    "Fleet Cap Compliance",
    "fleet_performance",
    "higher",
  ),
  // Site cap compliance (CR-02): Opti-VGI envelope-based per-VCN cap compliance
  site_cap_compliance_pct: pct(
    "site_cap_compliance_pct",
    "Site Cap Compliance",
    "fleet_performance",
    "higher",
  ),
  // Site cap threshold — informational kW value; normalizable so per-VCN view is possible
  site_cap_kw_threshold: {
    key: "site_cap_kw_threshold",
    label: "Site Cap",
    unit: "kW",
    category: "fleet_performance",
    direction_of_good: "lower",
    normalizable: true,
  },
  // Rebound severity — smaller post-event overshoot is better
  rebound_severity_pct: pct(
    "rebound_severity_pct",
    "Rebound Severity",
    "fleet_performance",
    "lower",
  ),
  peak_load_reduction_pct: pct(
    "peak_load_reduction_pct",
    "Peak Load Reduction",
    "fleet_performance",
    "higher",
  ),

  // -------------------------------------------------------------------------
  // Energy
  // -------------------------------------------------------------------------
  // F136 — replaced `meter_accuracy_pct`, which could only ever report 100.
  sampling_fidelity_pct: pct("sampling_fidelity_pct", "Sampling Fidelity", "energy", "toward_100"),
  session_energy_throughput_kwh: {
    key: "session_energy_throughput_kwh",
    label: "Session Energy Throughput",
    unit: "kWh",
    category: "energy",
    direction_of_good: "higher",
    normalizable: true,
  },
  // Phase 27 — informational only (D-06). No PASS/WARN/FAIL threshold.
  // energy_baseline_kwh: synthetic demand; lower = less unmanaged consumption → lower is better
  energy_baseline_kwh: {
    key: "energy_baseline_kwh",
    label: "Energy Baseline",
    unit: "kWh",
    category: "energy",
    direction_of_good: "lower",
    normalizable: true,
  },
  // curtailment_effectiveness_pct: higher = more curtailment achieved
  curtailment_effectiveness_pct: pct(
    "curtailment_effectiveness_pct",
    "Curtailment Effectiveness",
    "energy",
    "higher",
  ),
  // scp_coverage_pct: fraction of VCNs that received SCP — higher is better
  scp_coverage_pct: pct(
    "scp_coverage_pct",
    "SCP Coverage",
    "energy",
    "higher",
  ),

  // -------------------------------------------------------------------------
  // Interoperability
  // -------------------------------------------------------------------------
  vcn_to_lms_ack_rate: rate(
    "vcn_to_lms_ack_rate",
    "VCN → LMS Ack Rate",
    "interoperability",
    "higher",
  ),
  lms_to_vcn_ack_rate: rate(
    "lms_to_vcn_ack_rate",
    "LMS → VCN Ack Rate",
    "interoperability",
    "higher",
  ),
  /** @deprecated back-compat alias for stored metricsJson — use vcn_to_lms_ack_rate */
  data_exchange_success_rate: rate(
    "data_exchange_success_rate",
    "Data Exchange Success Rate",
    "interoperability",
    "higher",
  ),
  schema_compliance_rate: rate(
    "schema_compliance_rate",
    "Schema Compliance Rate",
    "interoperability",
    "higher",
  ),
  auth_success_rate: rate(
    "auth_success_rate",
    "Auth Success Rate",
    "interoperability",
    "higher",
  ),
  protocol_conformance_pct: pct(
    "protocol_conformance_pct",
    "Protocol Conformance",
    "interoperability",
    "higher",
  ),
  // Phase 33 — SCP dispatch spread (transport diagnostic, lower is better)
  scp_dispatch_spread_s: seconds(
    "scp_dispatch_spread_s",
    "SCP Dispatch Spread",
    "interoperability",
  ),

  // -------------------------------------------------------------------------
  // Platform Health
  // -------------------------------------------------------------------------
  // Back-compat alias — old stored metricsJson still uses this key. Same shape
  // as scheduler_tick_drift_p99_ms (lower/ms/not normalizable).
  timing_fidelity_p99_ms: ms(
    "timing_fidelity_p99_ms",
    "Timing Fidelity (p99)",
    "platform_health",
  ),
  scheduler_tick_drift_p99_ms: ms(
    "scheduler_tick_drift_p99_ms",
    "Scheduler Tick Drift (p99)",
    "platform_health",
  ),
  handler_dispatch_latency_p99_ms: ms(
    "handler_dispatch_latency_p99_ms",
    "Handler Dispatch Latency (p99)",
    "platform_health",
  ),
  rss_peak_mb: mb("rss_peak_mb", "Peak RSS Memory", "platform_health"),
  event_loop_lag_p99_ms: ms(
    "event_loop_lag_p99_ms",
    "Event Loop Lag (p99)",
    "platform_health",
  ),
  vcn_success_rate: rate(
    "vcn_success_rate",
    "VCN Success Rate",
    "platform_health",
    "higher",
  ),
  // Counts of safety violations — only zero is acceptable; normalizable by fleet
  safety_envelope_violations: {
    key: "safety_envelope_violations",
    label: "Safety Envelope Violations",
    unit: "count",
    category: "platform_health",
    direction_of_good: "exact_zero",
    normalizable: true,
  },
};

// ---------------------------------------------------------------------------
// Delta + normalization helpers
// ---------------------------------------------------------------------------

export interface DeltaResult {
  delta: number;
  pct: number;
  verdict: "improvement" | "regression" | "neutral";
}

/**
 * Compare a candidate metric value against a baseline using the metric's
 * direction_of_good and rounding_tolerance from METRIC_METADATA.
 *
 * Returns:
 *   - delta   = candidate - baseline (raw difference in metric units)
 *   - pct     = (delta / baseline) * 100, or 0 when baseline === 0
 *   - verdict = "neutral" if |delta| ≤ tolerance, else "improvement" or
 *               "regression" per direction_of_good.
 *
 * For direction_of_good === "exact_zero" (safety_envelope_violations),
 * tolerance is ignored — only candidate === 0 counts as improvement.
 */
export function computeDelta(
  baseline: number,
  candidate: number,
  meta: MetricMetadata,
): DeltaResult {
  const delta = candidate - baseline;
  const pct = baseline !== 0 ? (delta / baseline) * 100 : 0;
  const tolerance = meta.rounding_tolerance ?? 0;

  if (meta.direction_of_good === "exact_zero") {
    // WR-07: (0, 0) is "no change", not an improvement — both runs are
    // equally good. Only paint green when candidate moves to 0 from a
    // non-zero baseline.
    if (baseline === 0 && candidate === 0) {
      return { delta, pct, verdict: "neutral" };
    }
    return {
      delta,
      pct,
      verdict: candidate === 0 ? "improvement" : "regression",
    };
  }

  if (Math.abs(delta) <= tolerance) {
    return { delta, pct, verdict: "neutral" };
  }

  // F136 — two-sided: judge the distance from 100, not the sign of the move.
  // Tolerance above already covers "the values barely differ"; this covers the
  // separate case of two values equidistant from 100 (98 vs 102).
  if (meta.direction_of_good === "toward_100") {
    const baselineErr = Math.abs(baseline - 100);
    const candidateErr = Math.abs(candidate - 100);
    if (candidateErr === baselineErr) return { delta, pct, verdict: "neutral" };
    return {
      delta,
      pct,
      verdict: candidateErr < baselineErr ? "improvement" : "regression",
    };
  }

  if (meta.direction_of_good === "higher") {
    return { delta, pct, verdict: delta > 0 ? "improvement" : "regression" };
  }
  // "lower"
  return { delta, pct, verdict: delta < 0 ? "improvement" : "regression" };
}

/**
 * Per-fleet-size normalization. Divides only when the metric is marked
 * normalizable: true (D-16). Returns the input value unchanged for
 * non-normalizable metrics OR when vcnCount ≤ 0 (avoid NaN/Infinity).
 *
 * Per-VCN view is the default in compare view (D-15); rates, latencies,
 * and memory metrics are NEVER normalized.
 */
export function normalizeMetric(
  value: number,
  vcnCount: number,
  meta: MetricMetadata,
): number {
  if (!meta.normalizable) return value;
  if (vcnCount <= 0) return value;
  return value / vcnCount;
}

/**
 * Quick lookup used by the overlay chart for power-series normalization
 * (e.g., when deciding whether to divide a kW series by the run's vcnCount).
 * Returns false for unknown keys.
 */
export function isNormalizable(key: string): boolean {
  return METRIC_METADATA[key]?.normalizable === true;
}
