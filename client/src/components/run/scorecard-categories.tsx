// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { Info, ArrowRight } from "lucide-react";
import { VERDICT_VARIANTS, MetricStatusIcon } from "@/lib/status";
import { MISSING_DASH } from "@/lib/format";
import { MissingValue } from "@/components/missing-value";
import { Badge } from "@/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import {
  Tooltip as UiTooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

// ---- Types ----------------------------------------------------------------

export interface ScorecardMetric {
  name: string;
  status: "pass" | "fail" | "n/a";
  value?: number | null;
  threshold?: number | null;
  unit?: string | null;
  reason?: string | null;
  details?: Record<string, unknown>;
}

interface CategoryResult {
  status: "PASS" | "WARN" | "FAIL" | "n/a";
  [key: string]: unknown;
}

export interface NewScorecard {
  schema_version: string;
  overall: "PASS" | "WARN" | "FAIL";
  overall_status: string;
  categories: Record<string, CategoryResult>;
  critical_failures: string[];
  warnings: string[];
  summary: { pass: number; fail: number; warn?: number; "n/a": number; total: number };
  /** vcnId → EV model name, from session.ev_model_config telemetry events. */
  vcn_model_map?: Record<string, string>;
  metrics?: ScorecardMetric[];
}

interface ScorecardCategoriesProps {
  scorecard: NewScorecard;
}

// ---- Constants ------------------------------------------------------------

export const CATEGORY_LABELS: Record<string, string> = {
  reliability: "Reliability",
  responsiveness: "Responsiveness",
  fleet_performance: "Fleet Performance",
  energy: "Energy",
  interoperability: "Interoperability",
  platform_health: "Platform Health",
};

const METRIC_DESCRIPTIONS: Record<string, string> = {
  // Reliability
  uptime_pct: "Percentage of VCNs that maintained an active charging session for the full run duration.",
  session_start_success_rate: "Fraction of session-start requests that were successfully accepted by the CSMS.",
  session_stop_success_rate: "Fraction of session-stop requests that received a valid acknowledgement from the CSMS.",
  event_reliability_pct: "Fraction of demand-change control events that were acknowledged by the CSMS within the response timeout.",
  energy_delivery_reliability_pct: "Fraction of VCN sessions in which non-zero energy was delivered before session end.",

  // Responsiveness
  curtailment_response_time_p95_s: "95th-percentile time for a VCN to reduce its power to at or below the new limit after receiving a curtailment command. Measured from command dispatch to power confirmed at the new level. PASS: <=5s. FAIL: >5s.",
  curtailment_response_time_p50_s: "Median curtailment settlement time. A curtailment command is one where the new limit drops below the VCN's current power draw, requiring a power reduction.",
  curtailment_response_time_max_s: "Slowest curtailment settlement observed across the run.",
  curtailment_event_count: "Number of control commands classified as curtailment (new limit below VCN current power). Only these commands contribute to curtailment response time metrics.",
  raise_response_time_p95_s: "95th-percentile time from a raise command (new limit above current power) to the first measurable increase in VCN power output. Informational. No threshold.",
  raise_response_time_p50_s: "Median raise response time. Measures how quickly VCNs take advantage of a higher power limit. Informational. No threshold.",
  raise_event_count: "Number of control commands classified as raises (new limit at or above VCN current power). Informational. Not scored.",
  device_response_time_p50_s: "Median time from when a control command is received by the VCN to when power is confirmed at the new level. Isolates protocol and device handshake latency, excluding upstream scheduling delay.",
  device_response_time_p95_s: "95th-percentile time from control command receipt to power confirmed at the new level. Measures how long protocol command handling takes on the device side. Informational. No threshold.",
  ramp_time_p50_s: "Median time for a VCN's power output to travel from its prior level to within 10% of the new limit after a control command.",
  ramp_time_p95_s: "95th-percentile ramp time. How long it takes 95% of VCNs to fully settle at a new limit. Informational. No threshold.",
  data_exchange_latency_p50_s: "Median round-trip latency for any control message exchange, measuring raw CSMS message-handling speed.",
  data_exchange_latency_p95_s: "95th-percentile round-trip latency across all control message types. Informational. No threshold.",
  fault_report_latency_p50_s: "Median time from a VCN reporting a fault status to the CSMS replying with an acknowledgement.",

  // Fleet Performance
  bid_fulfillment_pct: "How closely the fleet matched the contracted power limit, averaged over all control intervals. 100% means the fleet delivered exactly the requested power.",
  sustained_delivery_pct: "Fraction of 30-second windows during the run in which the fleet stayed within ±10% of the active limit for the full window.",
  fleet_availability_pct: "Fraction of VCNs that were enrolled and actively delivering power at any given moment, averaged over the run duration.",
  rebound_severity_pct: "Peak power overshoot above the prior limit in the 60 seconds after a curtailment command. Lower is better; 0% means no rebound.",
  peak_load_reduction_pct: "Maximum single-step reduction in aggregate fleet power achieved during the run, relative to the pre-curtailment baseline.",
  fleet_cap_compliance_pct: "Fraction of 1-second physics model snapshots where the aggregate fleet power stayed at or below the declared site limit (5% tolerance). Uses physics model output, not MeterValues; captures transient overages that coarse metering misses. PASS: >=95%. WARN: >=80%. FAIL: <80%. Only computed when a Site Limit is set.",
  site_cap_compliance_pct: "Share of samples where each charger stayed within the site power envelope dispatched by the site controller. Reported for curtailment runs that have no explicit limit windows. PASS: >=95%. WARN: >=90%. FAIL: <90%.",
  site_cap_kw_threshold: "Declared site limit (kW) used for fleet limit compliance validation. Set in the scenario Properties panel. Informational only.",

  // Energy
  sampling_fidelity_pct: "How much energy detail the MeterValues reporting interval preserves. Energy rebuilt from the reported power series, as a percentage of the true energy over that same window. 100% means the interval loses nothing; further from 100% means a shorter interval would report more faithfully. Informational only - fidelity is set by your reporting interval and ramp rate, not by CSMS quality.",
  session_energy_throughput_kwh: "Total energy delivered across all VCN sessions during the run, as measured by the physics model ground truth.",
  energy_baseline_kwh: "Synthetic unmanaged fleet energy demand computed from the EV physics model. Represents what the fleet would have consumed without any CSMS control.",
  curtailment_effectiveness_pct: "Percentage reduction in fleet energy demand achieved by the CSMS relative to the unmanaged baseline. Positive = energy saved. Negative = fleet consumed more than baseline.",
  scp_coverage_pct: "Fraction of enrolled VCNs that received at least one control command from the CSMS during the run.",

  // Interoperability
  vcn_to_lms_ack_rate: "Fraction of VCN-initiated requests (BootNotification, StartTransaction, MeterValues, etc.) that received an acknowledgement from the LMS within the timeout.",
  lms_to_vcn_ack_rate: "Fraction of LMS-initiated commands (SetChargingProfile, RemoteStart, etc.) that received an acknowledgement from the VCN. Only computed when the LMS sent commands.",
  data_exchange_success_rate: "Fraction of VCN-initiated requests that received a well-formed response from the LMS. Back-compat alias for VCN → LMS Ack Rate.",
  schema_compliance_rate: "Fraction of messages (both directions) whose payload matched the expected protocol schema without unknown or missing required fields.",
  auth_success_rate: "Fraction of device authentication requests that were accepted by the LMS.",
  protocol_conformance_pct: "Composite score across all protocol conformance checks: message ordering, required fields, valid enum values, and response types.",
  scp_dispatch_spread_s: "Time between the first and last VCN receiving a new SetChargingProfile at a curtailment step transition. A spread above 5s indicates LMS transport degradation (e.g. RPC serialization under CALLERROR load). The curtailment step shape reflects delivery stagger, not algorithm failure.",

  // Platform Health
  timing_fidelity_p99_ms: "99th-percentile deviation of the simulation scheduler's tick from the ideal wall-clock interval. Measures simulation clock accuracy under load.",
  scheduler_tick_drift_p99_ms: "99th-percentile difference between actual and expected scheduler tick times. High drift indicates the simulation process is CPU-bound.",
  handler_dispatch_latency_p99_ms: "99th-percentile time from when an inbound message arrives to when the handler begins executing. Informational. No threshold.",
  rss_peak_mb: "Peak resident set size (RSS) of the simulation process during the run. RSS is the amount of physical RAM the process is actively holding, excluding swap and virtual memory. Used to verify the platform stays within the host memory budget.",
  event_loop_lag_p99_ms: "99th-percentile event loop lag measured by a dedicated probe timer. Values above 100 ms indicate the process is CPU-bound.",
  vcn_success_rate: "Fraction of VCNs that completed the run without a fatal error (session crash, connection failure, or unhandled exception).",
  safety_envelope_violations: "Count of control commands that would have exceeded the site's contracted power limit. Should always be 0.",
};

/** Descriptions for the diagnostic sub-row mini-cards inside each metric card. */
const EXPAND_ROW_DESCRIPTIONS: Record<string, string> = {
  Threshold: "The pass/warn/fail boundary for this metric.",
  Coverage: "Number of events confirmed out of total events sent.",
  // Uptime
  "Snapshots total": "Total fleet availability snapshots captured during the run.",
  "Snapshots operational": "Snapshots in which at least one VCN was actively delivering power.",
  // Session
  "Failed sessions": "Number of session-start attempts that did not receive an accepted response.",
  // Event reliability
  Unconfirmed: "Control events that were sent but never acknowledged by the CSMS.",
  // Responsiveness timing sibling rows
  "Curtailment Response Time P50 S": "Median curtailment settlement time across all curtailment events in the run.",
  "Curtailment Response Time Max S": "Slowest curtailment settlement observed across the run.",
  "Curtailment Event Count": "Number of commands classified as curtailment (new limit below current VCN power).",
  "Raise Response Time P50 S": "Median raise response time across all raise events in the run.",
  "Raise Event Count": "Number of commands classified as raises (new limit at or above current VCN power).",
  "Device Response Time P50 S": "Median time from control command receipt to power confirmed at the new level.",
  "Device Response Time Max S": "Slowest protocol command latency observed across the run.",
  // Device response time
  "Worst VCN": "The VCN with the highest individual response latency for this metric.",
  "Worst latency": "The highest individual response latency observed across all VCNs.",
  // Control commands received
  "Control commands": "Number of control commands received by VCNs from the CSMS during the run.",
  // Meter accuracy
  Metered: "Energy reported by the CSMS via metering messages.",
  Physics: "Energy computed by the physics model (ground truth).",
  // Curtailment effectiveness
  Baseline: "Synthetic unmanaged-fleet energy demand. This is what the fleet would have consumed without CSMS control.",
  Actual: "Energy actually delivered by the fleet during the run.",
  "Energy saved": "Difference between baseline and actual: how much energy the CSMS curtailed.",
  // SCP coverage
  "Enrolled VCNs": "Number of VCNs that enrolled in the run.",
  "VCNs with SCP": "VCNs that received at least one control command from the CSMS.",
  "VCNs without SCP": "VCNs that never received a control command. The CSMS did not manage them.",
  // Session energy throughput
  Sessions: "Number of VCN sessions that contributed energy to the total.",
  "Avg per session": "Average energy delivered per VCN session.",
  // Energy baseline
  "Actual delivered": "Energy actually delivered during the run.",
  // Data exchange
  "Calls sent": "Total control messages sent by the simulation to the CSMS.",
  "Results matched": "Responses that matched the expected format and arrived within the timeout.",
  // Schema compliance
  Messages: "Total messages exchanged in both directions.",
  "Schema errors": "Messages whose payload failed schema validation.",
  // Protocol conformance
  "VCNs checked": "Number of VCNs included in the protocol conformance check.",
  "VCNs passing": "VCNs that passed all protocol conformance checks.",
  // Scheduler tick drift
  p50: "Median value, the midpoint of the distribution across all observations.",
  Max: "Highest single value observed across the run.",
  "Spikes >10ms": "Number of scheduler ticks that exceeded a 10 ms drift threshold.",
  "Spikes >25ms": "Number of event loop lag measurements that exceeded a 25 ms threshold.",
  // RSS
  "Avg RSS": "Average physical RAM held by the process (resident set size) across all samples taken during the run.",
  "End RSS": "Physical RAM held by the process (resident set size) at the moment the run completed.",
  // VCN success
  "Total VCNs": "Total number of VCNs that participated in the run.",
  "Failed VCNs": "VCNs that encountered a fatal error before completing the run.",
  // Safety
  "Largest violation": "Largest single power excess above the site limit observed during the run.",
  // Bid fulfillment
  Windows: "Total number of 30-second measurement windows evaluated.",
  "Mean error": "Average absolute deviation between fleet power and the active limit, across all windows.",
  "Worst window error": "Largest single-window deviation. This is the worst-performing interval in the run.",
  // Sustained delivery
  "Over target": "Windows where the fleet exceeded the limit by more than 10%.",
  "Under target": "Windows where the fleet fell short of the limit by more than 10%.",
  // SCP dispatch spread
  "Transitions evaluated": "Number of site-limit step transitions evaluated for dispatch spread.",
  "Transport degraded": "Whether the SCP dispatch spread exceeded the 5s threshold, indicating LMS transport degradation.",
  // Fleet cap compliance
  Breaches: "Number of timestamps where the fleet exceeded the declared site limit.",
  "Largest breach": "Peak excess above the site limit observed at any single timestamp.",
  // Rebound
  "Max rebound": "Peak power overshoot above the pre-curtailment limit in the rebound window.",
  "Affected VCNs": "Number of VCNs that contributed to the rebound overshoot.",
  // Fleet availability
  "Avg enrolled": "Average number of VCNs enrolled in the run at any given moment.",
  "Avg delivering": "Average number of VCNs actively delivering power at any given moment.",
};

// SYNC CONTRACT (HIGH-2 in 28-REVIEWS.md): The INFORMATIONAL_METRICS Set MUST remain
// in sync with metricVerdict's return-null cases. After adding any new metric to score.ts
// with a return-null verdict, update this Set. Test 7 in scorecard-categories.test.tsx
// will catch divergence.
export const INFORMATIONAL_METRICS = new Set<string>([
  // Fleet Performance — informational (site cap threshold display)
  "site_cap_kw_threshold",
  // Responsiveness — no threshold
  "curtailment_response_time_p50_s",
  "curtailment_response_time_max_s",
  "curtailment_event_count",
  "raise_response_time_p95_s",
  "raise_response_time_p50_s",
  "raise_event_count",
  "device_response_time_p50_s",
  "device_response_time_p95_s",
  "ramp_time_p50_s",
  "ramp_time_p95_s",
  "data_exchange_latency_p50_s",
  "data_exchange_latency_p95_s",
  "handler_dispatch_latency_p99_ms",
  // Energy — no threshold
  "session_energy_throughput_kwh",
  // F136 — replaced the structurally-100 `meter_accuracy_pct`. Informational:
  // sampling fidelity is set by the scenario's reporting interval and ramp
  // rate, not by platform quality, so no absolute band is meaningful.
  "sampling_fidelity_pct",
  // Phase 27 — informational only, no PASS/WARN/FAIL threshold (D-06)
  "energy_baseline_kwh",
  "curtailment_effectiveness_pct",
  // "scp_coverage_pct" REMOVED 2026-09-03 (F137): it is now graded
  // PASS >= 95 / WARN >= 80 / FAIL < 80. Test 7 enforces that this Set and
  // metricVerdict's return-null cases stay in sync, so both moved together.
  // Fault report latency — informational (falls through to default: return null in metricVerdict)
  "fault_report_latency_p50_s",
  // Phase 33 — SCP dispatch spread is diagnostic context, not a scored metric
  "scp_dispatch_spread_s",
]);

export const METRIC_LABELS: Record<string, string> = {
  // Legacy labels (kept for backward compatibility)
  timing_fidelity: "Timing Fidelity",
  tracking_error: "Tracking Error",
  protocol_conformance: "Protocol Conformance",
  scale_capacity: "Scale Capacity",
  reproducibility: "Reproducibility",

  // Reliability (Cat 1)
  uptime_pct: "Control Service Uptime",
  session_start_success_rate: "Session Start Success Rate",
  session_stop_success_rate: "Session Stop Success Rate",
  event_reliability_pct: "Event Response Reliability",
  energy_delivery_reliability_pct: "Energy Delivery Reliability",

  // Responsiveness (Cat 2)
  curtailment_response_time_p95_s: "Curtailment Response Time (p95)",
  curtailment_response_time_p50_s: "Curtailment Response Time (p50)",
  curtailment_response_time_max_s: "Curtailment Response Time (max)",
  curtailment_event_count: "Curtailment Events",
  raise_response_time_p95_s: "Raise Response Time (p95)",
  raise_response_time_p50_s: "Raise Response Time (p50)",
  raise_event_count: "Raise Events",
  device_response_time_p50_s: "Protocol Command Latency (p50)",
  device_response_time_p95_s: "Protocol Command Latency (p95)",
  ramp_time_p50_s: "Ramp Time (p50)",
  ramp_time_p95_s: "Ramp Time (p95)",
  data_exchange_latency_p50_s: "Data Exchange Latency (p50)",
  data_exchange_latency_p95_s: "Data Exchange Latency (p95)",
  fault_report_latency_p50_s: "Fault Report Latency (p50)",

  // Fleet Performance (Cat 3)
  bid_fulfillment_pct: "Bid Fulfillment Rate",
  sustained_delivery_pct: "Sustained Delivery Compliance",
  fleet_availability_pct: "Fleet Availability",
  rebound_severity_pct: "Rebound Severity",
  peak_load_reduction_pct: "Peak Load Reduction",
  fleet_cap_compliance_pct: "Fleet Limit Compliance",
  site_cap_compliance_pct: "Site Limit Compliance",
  site_cap_kw_threshold: "Site Limit",

  // Energy (Cat 4)
  sampling_fidelity_pct: "Sampling Fidelity",
  session_energy_throughput_kwh: "Session Energy Throughput",
  // Phase 27 — informational only (D-06)
  energy_baseline_kwh: "Energy Baseline",
  curtailment_effectiveness_pct: "Curtailment Effectiveness",
  scp_coverage_pct: "SCP Coverage",

  // Interoperability (Cat 5)
  vcn_to_lms_ack_rate: "VCN → LMS Ack Rate",
  lms_to_vcn_ack_rate: "LMS → VCN Ack Rate",
  data_exchange_success_rate: "Data Exchange Success Rate",
  schema_compliance_rate: "Schema Compliance Rate",
  auth_success_rate: "Auth Success Rate",
  protocol_conformance_pct: "Protocol Conformance",
  scp_dispatch_spread_s: "SCP Dispatch Spread",

  // Platform Health (Cat 6)
  timing_fidelity_p99_ms: "Timing Fidelity (p99)",
  scheduler_tick_drift_p99_ms: "Scheduler Tick Drift (p99)",
  handler_dispatch_latency_p99_ms: "Handler Dispatch Latency (p99)",
  rss_peak_mb: "Peak RSS Memory",
  event_loop_lag_p99_ms: "Event Loop Lag (p99)",
  vcn_success_rate: "VCN Success Rate",
  safety_envelope_violations: "Safety Envelope Violations",
};

/**
 * Returns a short threshold string for a metric value.
 * Exported alias for the expand-panel renderer (D-01).
 * Same logic as metricThresholdHint — no duplication.
 */
export function thresholdLabel(key: string, value: unknown): string | null {
  return metricThresholdHint(key, value);
}

/** Returns a short threshold string for a metric value, shown on FAIL/WARN. */
function metricThresholdHint(key: string, value: unknown): string | null {
  if (typeof value !== "number") return null;
  switch (key) {
    // Reliability uptime + event reliability: PASS >=95%, WARN >=90%
    case "uptime_pct":
    case "event_reliability_pct":
      if (value < 90) return ">=90% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    // Reliability session rates: PASS >=95%, WARN >=80%
    case "session_start_success_rate":
    case "session_stop_success_rate":
    case "energy_delivery_reliability_pct":
      if (value < 80) return ">=80% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    case "fleet_cap_compliance_pct":
      if (value < 80) return ">=80% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    // Site cap compliance (CR-02): PASS >=95%, WARN >=90% (matches computeSiteCapCompliance thresholds)
    case "site_cap_compliance_pct":
      if (value < 90) return ">=90% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    case "site_cap_kw_threshold":
      return null;
    // Fleet performance pct metrics: PASS >=95%, WARN >=90%
    case "bid_fulfillment_pct":
    case "sustained_delivery_pct":
    case "fleet_availability_pct":
      if (value < 90) return ">=90% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    // Rebound severity - lower is better: FAIL >20%, WARN >10%
    case "rebound_severity_pct":
      if (value > 20) return "<=20% warn, <=10% pass";
      if (value > 10) return "threshold <=10%";
      return null;
    // Energy - sampling_fidelity_pct has NO threshold hint on purpose (F136):
    // it is informational, so it must not imply a band it is not graded on.
    // Responsiveness - curtailment response: FAIL >5s
    case "curtailment_response_time_p95_s":
      if (value > 5) return "threshold ≤5s";
      return null;
    // Informational responsiveness metrics - no scoring threshold
    case "curtailment_response_time_p50_s":
    case "curtailment_response_time_max_s":
    case "raise_response_time_p95_s":
    case "raise_response_time_p50_s":
    case "device_response_time_p95_s":
    case "ramp_time_p95_s":
    case "data_exchange_latency_p95_s":
      return null;
    // Interoperability - ack rates + schema + auth: PASS >=99%, WARN >=95%
    case "vcn_to_lms_ack_rate":
    case "lms_to_vcn_ack_rate":
    case "data_exchange_success_rate":
    case "schema_compliance_rate":
    case "auth_success_rate":
      if (value < 95) return ">=95% warn, >=99% pass";
      if (value < 99) return "threshold >=99%";
      return null;
    // Protocol conformance: PASS >=95%, WARN >=90%
    case "protocol_conformance_pct":
      if (value < 90) return ">=90% warn, >=95% pass";
      if (value < 95) return "threshold >=95%";
      return null;
    // Platform health - scheduler tick drift: PASS <5ms, WARN <10ms
    case "scheduler_tick_drift_p99_ms":
    case "timing_fidelity_p99_ms":
      if (value >= 10) return "<=10ms warn, <=5ms pass";
      if (value >= 5) return "threshold <=5ms";
      return null;
    // Platform health - event loop lag: PASS <50ms, WARN <100ms
    case "event_loop_lag_p99_ms":
      if (value >= 100) return "<=100ms warn, <=50ms pass";
      if (value >= 50) return "threshold <=50ms";
      return null;
    // Informational - no scoring verdict
    case "handler_dispatch_latency_p99_ms":
      return null;
    // Platform health - RSS: PASS <512MB, WARN <1024MB
    case "rss_peak_mb":
      if (value >= 1024) return "<=1024 MB warn, <=512 MB pass";
      if (value >= 512) return "threshold <=512 MB";
      return null;
    // Platform health - VCN success rate: PASS >=99%, WARN >=95%
    case "vcn_success_rate":
      if (value < 95) return ">=95% warn, >=99% pass";
      if (value < 99) return "threshold >=99%";
      return null;
    case "safety_envelope_violations":
      return value > 0 ? "threshold = 0" : null;
    default:
      return null;
  }
}

export const CATEGORY_METRIC_MAP: Record<string, string[]> = {
  reliability: ["uptime_pct", "event_reliability_pct", "session_start_success_rate"],
  responsiveness: ["curtailment_response_time_p95_s", "curtailment_response_time_p50_s", "raise_response_time_p95_s", "raise_response_time_p50_s", "device_response_time_p95_s"],
  fleet_performance: ["fleet_cap_compliance_pct", "site_cap_compliance_pct", "bid_fulfillment_pct", "sustained_delivery_pct", "rebound_severity_pct", "fleet_availability_pct"],
  energy: ["sampling_fidelity_pct", "session_energy_throughput_kwh", "curtailment_effectiveness_pct", "scp_coverage_pct"],
  interoperability: ["vcn_to_lms_ack_rate", "lms_to_vcn_ack_rate", "schema_compliance_rate", "protocol_conformance_pct", "scp_dispatch_spread_s"],
  platform_health: ["safety_envelope_violations", "vcn_success_rate", "scheduler_tick_drift_p99_ms", "event_loop_lag_p99_ms", "rss_peak_mb"],
};

// ---- Group tiles (Phase 49 Plan 04) ----------------------------------------

/** Canonical tile display order — Run Detail v8.dc.html JS order G (line 248). */
const REFERENCE_CATEGORY_ORDER = [
  "energy",
  "reliability",
  "responsiveness",
  "platform_health",
  "interoperability",
  "fleet_performance",
];

/**
 * Headline metric + label shown on each group tile.
 * Run Detail v8.dc.html JS :248-255 (reference tile rules).
 */
export const CATEGORY_HEADLINE: Record<string, { key: string; label: string }> = {
  energy: { key: "scp_coverage_pct", label: "SCP coverage" },
  reliability: { key: "uptime_pct", label: "Uptime, response, session start" },
  responsiveness: { key: "raise_response_time_p95_s", label: "Raise response p95" },
  platform_health: { key: "event_loop_lag_p99_ms", label: "Event loop lag p99" },
  interoperability: { key: "protocol_conformance_pct", label: "Acks, schema, conformance" },
  fleet_performance: { key: "fleet_cap_compliance_pct", label: "Fleet limit compliance" },
};

/**
 * Orders category keys per the reference order (unknown keys appended), then
 * stably partitions FAIL categories first (Run Detail v8.dc.html JS :248).
 */
function orderCategoryKeys(categories: Record<string, CategoryResult>): string[] {
  const keys = Object.keys(categories);
  const known = REFERENCE_CATEGORY_ORDER.filter((k) => keys.includes(k));
  const unknown = keys.filter((k) => !REFERENCE_CATEGORY_ORDER.includes(k));
  const ordered = [...known, ...unknown];
  const failing = ordered.filter((k) => categories[k]?.status === "FAIL");
  const rest = ordered.filter((k) => categories[k]?.status !== "FAIL");
  return [...failing, ...rest];
}

/** Default selection: first FAIL group, else "fleet_performance" when present, else the first key. */
function defaultSelectedCategory(
  orderedKeys: string[],
  categories: Record<string, CategoryResult>
): string {
  const firstFail = orderedKeys.find((k) => categories[k]?.status === "FAIL");
  if (firstFail) return firstFail;
  if ("fleet_performance" in categories) return "fleet_performance";
  return orderedKeys[0];
}

/** "reliability" -> "Reliability", "fleet_performance" -> "Fleet performance" (sentence case). */
function sentenceCaseCategory(key: string): string {
  const label = CATEGORY_LABELS[key] ?? snakeToTitle(key);
  if (label.length === 0) return label;
  return label.charAt(0).toUpperCase() + label.slice(1).toLowerCase();
}

/** Tile/badge result word: Pass / Fail / Warning / Info only (for "n/a" or unknown). */
function categoryResultWord(status: string): string {
  if (status === "PASS") return "Pass";
  if (status === "FAIL") return "Fail";
  if (status === "WARN") return "Warning";
  return "Info only";
}

/** Text colour class matching categoryResultWord's status. */
function categoryResultColorClass(status: string): string {
  if (status === "PASS") return "text-status-pass";
  if (status === "FAIL") return "text-status-fail";
  if (status === "WARN") return "text-status-warn";
  return "text-text-4";
}

/** Panel-header status-dot background colour matching categoryResultWord's status. */
function categoryDotClass(status: string): string {
  if (status === "PASS") return "bg-status-pass";
  if (status === "FAIL") return "bg-status-fail";
  if (status === "WARN") return "bg-status-warn";
  return "bg-line-3";
}

interface CategoryHeadlineResult {
  /** Formatted value string, or null when no value is available anywhere. */
  formatted: string | null;
  label: string;
}

/**
 * Headline value for a tile: when the category FAILED, the first
 * CATEGORY_METRIC_MAP key that itself verdicts FAIL — showing a passing
 * metric (e.g. event loop lag) next to a "Fail" tile while the metric that
 * actually failed (e.g. VCN success rate) sits unlabelled below was
 * confusing enough to report as a bug. Otherwise, the category's fixed
 * CATEGORY_HEADLINE key; if that key has no value, the first
 * CATEGORY_METRIC_MAP key with a non-null value; if none, missing (caller
 * renders MissingValue with the returned label).
 */
function computeCategoryHeadline(category: string, data: CategoryResult): CategoryHeadlineResult {
  const headline = CATEGORY_HEADLINE[category];
  const primaryKeys = CATEGORY_METRIC_MAP[category] ?? [];

  if (data.status === "FAIL") {
    for (const key of primaryKeys) {
      const value = data[key];
      if (value != null && metricVerdict(key, value) === "FAIL") {
        return { formatted: formatMetricValue(key, value), label: METRIC_LABELS[key] ?? snakeToTitle(key) };
      }
    }
  }

  if (headline) {
    const value = data[headline.key];
    if (value != null) {
      return { formatted: formatMetricValue(headline.key, value), label: headline.label };
    }
  }
  for (const key of primaryKeys) {
    const value = data[key];
    if (value != null) {
      return { formatted: formatMetricValue(key, value), label: METRIC_LABELS[key] ?? snakeToTitle(key) };
    }
  }
  return { formatted: null, label: headline?.label ?? CATEGORY_LABELS[category] ?? category };
}

/** "{n} metrics, {p} pass[, {f} fail][, {w} warning(s)]" — Run Detail v8.dc.html JS :254. */
function computeCategorySummary(category: string, data: CategoryResult): string {
  const primaryKeySet = new Set(CATEGORY_METRIC_MAP[category] ?? []);
  const entries = Object.entries(data).filter(([k, v]) => primaryKeySet.has(k) && v != null);
  let pass = 0;
  let fail = 0;
  let warn = 0;
  for (const [key, value] of entries) {
    const verdict = metricVerdict(key, value);
    if (verdict === "PASS") pass++;
    else if (verdict === "FAIL") fail++;
    else if (verdict === "WARN") warn++;
  }
  let summary = `${entries.length} metrics, ${pass} pass`;
  if (fail > 0) summary += `, ${fail} fail`;
  if (warn > 0) summary += `, ${warn} warning${warn === 1 ? "" : "s"}`;
  return summary;
}

interface MiniBarSpec {
  key: string;
  colorClass: string;
  tooltip: string;
}

/** "Pass" / "Fail" / "Warning" / "Informational" for a single metric's mini-bar tooltip. */
function miniBarVerdictWord(verdict: "PASS" | "WARN" | "FAIL" | null): string {
  if (verdict === "PASS") return "Pass";
  if (verdict === "FAIL") return "Fail";
  if (verdict === "WARN") return "Warning";
  return "Informational";
}

/**
 * One mini-bar per primary metric present in the category, rendered on each
 * tile below the headline label. All bars are the same fixed height now —
 * height used to track the metric's own value for `_pct`/`_rate` keys (and a
 * fixed short stub for everything else), which made most bars in a category
 * meaningless at a glance (operator-reported confusion: "light and dark grey,
 * tall and short — not intuitive"). Colour still carries the real signal
 * (PASS line-3, FAIL status-fail, WARN status-warn, informational line-2),
 * and each bar now has a hover tooltip naming the metric and its value so the
 * colour isn't the only way to find out what it means.
 */
function computeMiniBars(category: string, data: CategoryResult): MiniBarSpec[] {
  const primaryKeySet = new Set(CATEGORY_METRIC_MAP[category] ?? []);
  const entries = Object.entries(data).filter(([k, v]) => primaryKeySet.has(k) && v != null);

  return entries.map(([key, value]) => {
    const verdict = metricVerdict(key, value);
    const colorClass =
      verdict === "PASS"
        ? "bg-line-3"
        : verdict === "FAIL"
          ? "bg-status-fail"
          : verdict === "WARN"
            ? "bg-status-warn"
            : "bg-line-2";

    const label = METRIC_LABELS[key] ?? snakeToTitle(key);
    const tooltip = `${label}: ${formatMetricValue(key, value)} (${miniBarVerdictWord(verdict)})`;

    return { key, colorClass, tooltip };
  });
}

// ---- Value formatting -----------------------------------------------------

function snakeToTitle(key: string): string {
  return key
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function formatMetricValue(key: string, value: unknown): string {
  if (value == null) return MISSING_DASH;
  if (typeof value !== "number") return String(value);

  if (key.endsWith("_pct") || key.endsWith("_rate")) {
    return `${value.toFixed(1)}%`;
  }
  if (key.endsWith("_s")) {
    return `${value.toFixed(3)} s`;
  }
  if (key.endsWith("_ms")) {
    return `${value.toFixed(1)} ms`;
  }
  if (key.endsWith("_kw") || key.endsWith("_kw_threshold")) {
    return `${value.toFixed(1)} kW`;
  }
  if (key.endsWith("_kwh")) {
    return `${value.toFixed(2)} kWh`;
  }
  if (key.endsWith("_mb")) {
    return `${value.toFixed(1)} MB`;
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(3);
}

// ---- Sub-components -------------------------------------------------------

/** Returns PASS/WARN/FAIL for a metric field, or null for informational metrics. */
function metricVerdict(key: string, value: unknown): "PASS" | "WARN" | "FAIL" | null {
  if (typeof value !== "number") return null;
  switch (key) {
    case "uptime_pct":
    case "event_reliability_pct":
      if (value < 90) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "session_start_success_rate":
    case "session_stop_success_rate":
    case "energy_delivery_reliability_pct":
      if (value < 80) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "fleet_cap_compliance_pct":
      if (value < 80) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    // Site cap compliance (CR-02): PASS >=95%, WARN >=90% (matches computeSiteCapCompliance thresholds)
    case "site_cap_compliance_pct":
      if (value < 90) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "site_cap_kw_threshold":
      return null;
    case "bid_fulfillment_pct":
    case "sustained_delivery_pct":
    case "fleet_availability_pct":
      if (value < 90) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "rebound_severity_pct":
      if (value > 20) return "FAIL";
      if (value > 10) return "WARN";
      return "PASS";
    // F136: `sampling_fidelity_pct` has NO case here — it is in
    // INFORMATIONAL_METRICS and falls through to `default: return null`.
    // Test 7 enforces that the Set and this switch stay in sync.
    case "curtailment_response_time_p95_s":
      if (value > 5) return "FAIL";
      return "PASS";
    // Informational — no threshold
    case "curtailment_response_time_p50_s":
    case "curtailment_response_time_max_s":
    case "curtailment_event_count":
    case "raise_response_time_p95_s":
    case "raise_response_time_p50_s":
    case "raise_event_count":
    case "device_response_time_p50_s":
    case "device_response_time_p95_s":
    case "ramp_time_p50_s":
    case "ramp_time_p95_s":
    case "data_exchange_latency_p50_s":
    case "data_exchange_latency_p95_s":
    case "handler_dispatch_latency_p99_ms":
    case "session_energy_throughput_kwh":
    // Phase 27 — informational, no PASS/WARN/FAIL threshold (D-06). Both remaining
    // fields are scenario-shaped: curtailment effectiveness measured 5.6%-92.39%
    // across stored runs purely from how much shedding each scenario ASKED for, so
    // an absolute threshold would fail a correct gentle-DR run. scp_coverage_pct
    // was narrowed OUT of D-06 by F137 — see its case below.
    case "energy_baseline_kwh":
    case "curtailment_effectiveness_pct":
      return null;
    // F137: graded. MUST match computeScpCoverageStatus in metrics/energy.ts —
    // PASS >= 95, WARN >= 80, FAIL < 80. Four copies of every threshold exist in
    // this repo (F042) and nothing enforces agreement, so change both together.
    // Note the server also withholds a verdict entirely when no curtailment was
    // requested; here that arrives as an absent metric, not a value.
    case "scp_coverage_pct":
      if (value < 80) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "vcn_to_lms_ack_rate":
    case "lms_to_vcn_ack_rate":
    case "data_exchange_success_rate":
    case "schema_compliance_rate":
    case "auth_success_rate":
      if (value < 95) return "FAIL";
      if (value < 99) return "WARN";
      return "PASS";
    case "protocol_conformance_pct":
      if (value < 90) return "FAIL";
      if (value < 95) return "WARN";
      return "PASS";
    case "scheduler_tick_drift_p99_ms":
    case "timing_fidelity_p99_ms":
      if (value >= 10) return "FAIL";
      if (value >= 5) return "WARN";
      return "PASS";
    case "event_loop_lag_p99_ms":
      if (value >= 100) return "FAIL";
      if (value >= 50) return "WARN";
      return "PASS";
    case "rss_peak_mb":
      if (value >= 1024) return "FAIL";
      if (value >= 512) return "WARN";
      return "PASS";
    case "vcn_success_rate":
      if (value < 95) return "FAIL";
      if (value < 99) return "WARN";
      return "PASS";
    case "safety_envelope_violations":
      return value > 0 ? "FAIL" : "PASS";
    default:
      return null;
  }
}

interface MissedMessage {
  action: string;
  vcn_id: string;
  logical_s: number;
}

function MissedMessagesSheet({
  open,
  onClose,
  title,
  messages,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  messages: MissedMessage[];
}) {
  // logical_s values are already run-relative seconds (normalized in the backend
  // by subtracting runtime.run_started logical_s before storing in the scorecard).
  const tFirst = messages.length > 0 ? messages[0].logical_s : 0;
  const tLast = messages.length > 0 ? messages[messages.length - 1].logical_s : 0;

  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent side="right" className="w-full sm:max-w-xl overflow-y-auto">
        <SheetHeader className="mb-4">
          <SheetTitle className="text-sm font-medium">{title}</SheetTitle>
          <p className="text-xs text-text-4">
            {messages.length} message{messages.length !== 1 ? "s" : ""} sent without acknowledgement
          </p>
          {messages.length > 0 && (
            <div className="flex gap-4 mt-2 text-xs font-mono text-text-4">
              <span>First: <span className="text-text-1">T+{tFirst.toFixed(1)} s</span></span>
              <span>Last: <span className="text-text-1">T+{tLast.toFixed(1)} s</span></span>
            </div>
          )}
        </SheetHeader>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-line-1 text-text-4">
                <th className="text-left py-1.5 pr-4 font-medium">Message Type</th>
                <th className="text-left py-1.5 pr-4 font-medium">VCN</th>
                <th className="text-right py-1.5 font-medium">T + (s)</th>
              </tr>
            </thead>
            <tbody>
              {messages.map((m, i) => (
                <tr key={i} className="border-b border-line-1 hover:bg-surface-2">
                  <td className="py-1.5 pr-4 font-mono">{m.action}</td>
                  <td className="py-1.5 pr-4 font-mono text-text-4">{m.vcn_id || <MissingValue className="text-text-4" />}</td>
                  <td className="py-1.5 text-right font-mono text-text-4">{m.logical_s.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function MissedCell({
  count,
  messages,
  title,
}: {
  count: number;
  messages: MissedMessage[] | undefined;
  title: string;
}) {
  const [open, setOpen] = React.useState(false);

  if (count === 0) {
    return <span className="text-status-pass font-mono">0</span>;
  }

  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        <span className="text-status-warn font-mono font-medium">{count}</span>
        {messages && messages.length > 0 && (
          <button
            type="button"
            className="inline-flex h-auto items-center gap-1 py-0 px-1 text-xs text-text-4 hover:text-text-1 cursor-pointer"
            onClick={() => setOpen(true)}
            aria-label={`View ${count} missed messages`}
          >
            <ArrowRight className="h-3 w-3" />
            View
          </button>
        )}
      </span>
      {messages && (
        <MissedMessagesSheet
          open={open}
          onClose={() => setOpen(false)}
          title={title}
          messages={messages}
        />
      )}
    </>
  );
}

/**
 * Structured key-value expand table — renders Threshold / Coverage / timing siblings / OCPP rows.
 * All values pass through React JSX auto-escaping — no dangerouslySetInnerHTML (T-29-01-01).
 * showHeadline=false suppresses the headline value+verdict banner (used inside metric cards).
 */
function MetricExpandTable({
  metricKey,
  details,
  showHeadline = true,
  vcnModelMap,
}: {
  metricKey: string;
  details: Record<string, unknown>;
  showHeadline?: boolean;
  vcnModelMap?: Record<string, string>;
}) {
  const rows: Array<{ label: string; value: React.ReactNode }> = [];

  // Row 1 — Threshold (skip if null)
  const hint = thresholdLabel(metricKey, details["value"]);
  if (hint) {
    rows.push({ label: "Threshold", value: hint });
  }

  // Row 2 — Coverage (conditional: numerator / denominator pair per metric key)
  const coverageMap: Record<string, [string, string]> = {
    event_reliability_pct: ["commands_confirmed", "commands_sent"],
    session_start_success_rate: ["sessions_started_successfully", "sessions_started_total"],
    auth_success_rate: ["auth_accepted", "auth_sent"],
    curtailment_response_time_p95_s: ["curtailment_commands_confirmed", "curtailment_commands_total"],
  };
  const coveragePair = coverageMap[metricKey];
  if (coveragePair) {
    const [numKey, denKey] = coveragePair;
    const num = details[numKey];
    const den = details[denKey];
    if (typeof num === "number" && typeof den === "number") {
      rows.push({ label: "Coverage", value: `${num} / ${den}` });
    }
  }

  // Rows 4+ — conditional timing siblings for responsiveness-family keys
  const timingSiblings: string[] = [
    "curtailment_response_time_p50_s",
    "curtailment_response_time_max_s",
    "curtailment_event_count",
    "raise_response_time_p50_s",
    "raise_event_count",
    "device_response_time_p50_s",
    "device_response_time_max_s",
  ];
  for (const sibling of timingSiblings) {
    const val = details[sibling];
    if (val != null) {
      rows.push({
        label: snakeToTitle(sibling),
        value: formatMetricValue(sibling, val),
      });
    }
  }

  // Control commands row — device_response_time_p95_s only
  if (metricKey === "device_response_time_p95_s") {
    const scpCount = details["scp_received_count"];
    if (typeof scpCount === "number") {
      rows.push({ label: "Control commands", value: `${scpCount} received` });
    }
  }

  // Phase 32: SCORE-06 diagnostic rows
  if (metricKey === "uptime_pct") {
    const total = details["uptime_snapshots_total"];
    const operational = details["uptime_snapshots_operational"];
    if (typeof total === "number") {
      rows.push({ label: "Snapshots total", value: formatMetricValue("uptime_snapshots_total", total) });
    }
    if (typeof operational === "number") {
      rows.push({ label: "Snapshots operational", value: formatMetricValue("uptime_snapshots_operational", operational) });
    }
  }

  if (metricKey === "session_start_success_rate") {
    const failureCount = details["failure_count"];
    if (typeof failureCount === "number" && failureCount > 0) {
      rows.push({ label: "Failed sessions", value: formatMetricValue("failure_count", failureCount) });
    }
  }

  if (metricKey === "event_reliability_pct") {
    const unconfirmed = details["unconfirmed_count"];
    if (typeof unconfirmed === "number") {
      rows.push({ label: "Unconfirmed", value: formatMetricValue("unconfirmed_count", unconfirmed) });
    }
  }

  if (metricKey === "device_response_time_p95_s") {
    const vcnId = details["worst_device_response_vcn_id"];
    const latency = details["worst_device_response_latency_s"];
    if (typeof vcnId === "string" && vcnId.length > 0 && typeof latency === "number" && latency > 0) {
      const modelName = vcnModelMap?.[vcnId];
      rows.push({ label: "Worst VCN", value: modelName ? `${vcnId} (${modelName.replace(/_/g, " ")})` : String(vcnId) });
      rows.push({ label: "Worst latency", value: formatMetricValue("worst_device_response_latency_s", latency) });
    }
  }

  if (metricKey === "curtailment_response_time_p95_s") {
    const vcnId = details["worst_curtailment_vcn_id"];
    const latency = details["worst_curtailment_latency_s"];
    if (typeof vcnId === "string" && vcnId.length > 0 && typeof latency === "number" && latency > 0) {
      const modelName = vcnModelMap?.[vcnId];
      rows.push({ label: "Worst VCN", value: modelName ? `${vcnId} (${modelName.replace(/_/g, " ")})` : String(vcnId) });
      rows.push({ label: "Worst latency", value: formatMetricValue("worst_curtailment_latency_s", latency) });
    }
  }

  // F136: `meter_accuracy_pct` showed Metered vs Physics here. Its replacement
  // `sampling_fidelity_pct` compares a reconstructed series against the meter
  // register over one window, so neither session total is its right pair;
  // score.ts emits no detail block for it.

  if (metricKey === "curtailment_effectiveness_pct") {
    const baseline = details["baseline_kwh"];
    const actual = details["actual_kwh"];
    const saved = details["energy_saved_kwh"];
    if (typeof baseline === "number" && typeof actual === "number" && typeof saved === "number") {
      rows.push({ label: "Baseline", value: formatMetricValue("baseline_kwh", baseline) });
      rows.push({ label: "Actual", value: formatMetricValue("actual_kwh", actual) });
      rows.push({ label: "Energy saved", value: formatMetricValue("energy_saved_kwh", saved) });
    }
  }

  if (metricKey === "scp_coverage_pct") {
    const enrolled = details["vcns_enrolled"];
    const withScp = details["vcns_with_scp_count"];
    const withoutScp = details["vcns_without_scp"];
    if (typeof enrolled === "number") {
      rows.push({ label: "Enrolled VCNs", value: formatMetricValue("vcns_enrolled", enrolled) });
    }
    if (typeof withScp === "number") {
      rows.push({ label: "VCNs with SCP", value: formatMetricValue("vcns_with_scp_count", withScp) });
    }
    if (typeof withoutScp === "number") {
      rows.push({ label: "VCNs without SCP", value: formatMetricValue("vcns_without_scp", withoutScp) });
    }
  }

  if (metricKey === "session_energy_throughput_kwh") {
    const sessions = details["sessions_count"];
    const avg = details["avg_kwh_per_session"];
    if (typeof sessions === "number" && sessions > 0) {
      rows.push({ label: "Sessions", value: formatMetricValue("sessions_count", sessions) });
    }
    if (typeof avg === "number") {
      rows.push({ label: "Avg per session", value: formatMetricValue("avg_kwh_per_session", avg) });
    }
  }

  if (metricKey === "energy_baseline_kwh") {
    const actual = details["actual_kwh"];
    const sessions = details["sessions_count"];
    if (typeof actual === "number") {
      rows.push({ label: "Actual delivered", value: formatMetricValue("actual_kwh", actual) });
    }
    if (typeof sessions === "number" && sessions > 0) {
      rows.push({ label: "Sessions", value: formatMetricValue("sessions_count", sessions) });
    }
  }

  // Phase 32-03: SCORE-06 — interoperability diagnostic rows (back-compat)
  if (metricKey === "data_exchange_success_rate") {
    const callsTotal = details["calls_total"];
    const callsMatched = details["calls_matched"];
    if (typeof callsTotal === "number") {
      rows.push({ label: "Sent", value: formatMetricValue("calls_total", callsTotal) });
    }
    if (typeof callsMatched === "number") {
      rows.push({ label: "Acknowledged", value: formatMetricValue("calls_matched", callsMatched) });
    }
  }

  if (metricKey === "vcn_to_lms_ack_rate") {
    const sent = details["vcn_to_lms_sent"];
    const acked = details["vcn_to_lms_acked"];
    const missed = details["vcn_to_lms_missed"] as Array<{ action: string; vcn_id: string; logical_s: number }> | undefined;
    if (typeof sent === "number") rows.push({ label: "Sent", value: formatMetricValue("vcn_to_lms_sent", sent) });
    if (typeof acked === "number") rows.push({ label: "Acknowledged", value: formatMetricValue("vcn_to_lms_acked", acked) });
    if (typeof sent === "number" && typeof acked === "number") {
      const missedCount = sent - acked;
      rows.push({
        label: "Missed",
        value: (
          <MissedCell
            count={missedCount}
            messages={missed}
            title="Missed Messages: VCN to LMS"
          />
        ),
      });
    }
  }

  if (metricKey === "lms_to_vcn_ack_rate") {
    const sent = details["lms_to_vcn_sent"];
    const acked = details["lms_to_vcn_acked"];
    const missed = details["lms_to_vcn_missed"] as Array<{ action: string; vcn_id: string; logical_s: number }> | undefined;
    if (typeof sent === "number") rows.push({ label: "Sent", value: formatMetricValue("lms_to_vcn_sent", sent) });
    if (typeof acked === "number") rows.push({ label: "Acknowledged", value: formatMetricValue("lms_to_vcn_acked", acked) });
    if (typeof sent === "number" && typeof acked === "number") {
      const missedCount = sent - acked;
      rows.push({
        label: "Missed",
        value: (
          <MissedCell
            count={missedCount}
            messages={missed}
            title="Missed Messages: LMS to VCN"
          />
        ),
      });
    }
    // Phase 33 — cross-link to SCP dispatch spread when transport is degraded
    const scpDegraded = details["scp_dispatch_degraded"];
    const scpSpread = details["scp_dispatch_spread_s"];
    if (scpDegraded === true && typeof scpSpread === "number") {
      rows.push({
        label: "Transport degraded",
        value: (
          <span className="text-status-warn font-medium">
            SCP delivery stagger ({scpSpread.toFixed(1)}s) may have blurred curtailment step shape. See SCP Dispatch Spread.
          </span>
        ),
      });
    }
  }

  if (metricKey === "schema_compliance_rate") {
    const messagesTotal = details["messages_total"];
    const schemaErrors = details["schema_errors_count"];
    if (typeof messagesTotal === "number") {
      rows.push({ label: "Messages", value: formatMetricValue("messages_total", messagesTotal) });
    }
    if (typeof schemaErrors === "number") {
      rows.push({ label: "Schema errors", value: formatMetricValue("schema_errors_count", schemaErrors) });
    }
  }

  if (metricKey === "protocol_conformance_pct") {
    const vcnsChecked = details["vcns_checked"];
    const vcnsPassing = details["vcns_passing"];
    if (typeof vcnsChecked === "number") {
      rows.push({ label: "VCNs checked", value: formatMetricValue("vcns_checked", vcnsChecked) });
    }
    if (typeof vcnsPassing === "number") {
      rows.push({ label: "VCNs passing", value: formatMetricValue("vcns_passing", vcnsPassing) });
    }
  }

  // Phase 33 — SCP dispatch spread diagnostic rows
  if (metricKey === "scp_dispatch_spread_s") {
    const transitionCount = details["scp_dispatch_transition_count"];
    const degraded = details["scp_dispatch_degraded"];
    if (typeof transitionCount === "number") {
      rows.push({ label: "Transitions evaluated", value: formatMetricValue("scp_dispatch_transition_count", transitionCount) });
    }
    if (typeof degraded === "boolean") {
      rows.push({
        label: "Transport degraded",
        value: degraded
          ? <span className="text-status-warn font-medium">Yes (&gt;5s threshold)</span>
          : <span className="text-status-pass">No</span>,
      });
    }
  }

  // Phase 32-03: SCORE-06 — platform_health diagnostic rows
  if (metricKey === "scheduler_tick_drift_p99_ms") {
    const p50 = details["scheduler_tick_drift_p50_ms"];
    const max = details["scheduler_tick_drift_max_ms"];
    const spikes = details["drift_events_over_10ms"];
    if (typeof p50 === "number") {
      rows.push({ label: "p50", value: formatMetricValue("scheduler_tick_drift_p50_ms", p50) });
    }
    if (typeof max === "number") {
      rows.push({ label: "Max", value: formatMetricValue("scheduler_tick_drift_max_ms", max) });
    }
    if (typeof spikes === "number") {
      rows.push({ label: "Spikes >10ms", value: formatMetricValue("drift_events_over_10ms", spikes) });
    }
  }

  if (metricKey === "event_loop_lag_p99_ms") {
    const p50 = details["event_loop_lag_p50_ms"];
    const max = details["event_loop_lag_max_ms"];
    const spikes = details["lag_events_over_25ms"];
    if (typeof p50 === "number") {
      rows.push({ label: "p50", value: formatMetricValue("event_loop_lag_p50_ms", p50) });
    }
    if (typeof max === "number") {
      rows.push({ label: "Max", value: formatMetricValue("event_loop_lag_max_ms", max) });
    }
    if (typeof spikes === "number") {
      rows.push({ label: "Spikes >25ms", value: formatMetricValue("lag_events_over_25ms", spikes) });
    }
  }

  if (metricKey === "rss_peak_mb") {
    const avg = details["rss_avg_mb"];
    const end = details["rss_at_end_mb"];
    if (typeof avg === "number") {
      rows.push({ label: "Avg RSS", value: formatMetricValue("rss_avg_mb", avg) });
    }
    if (typeof end === "number") {
      rows.push({ label: "End RSS", value: formatMetricValue("rss_at_end_mb", end) });
    }
  }

  if (metricKey === "vcn_success_rate") {
    const total = details["vcns_total"];
    const failed = details["vcns_failed"];
    if (typeof total === "number") {
      rows.push({ label: "Total VCNs", value: formatMetricValue("vcns_total", total) });
    }
    if (typeof failed === "number") {
      rows.push({ label: "Failed VCNs", value: formatMetricValue("vcns_failed", failed) });
    }
  }

  if (metricKey === "safety_envelope_violations") {
    const worstKw = details["worst_violation_kw"];
    if (typeof worstKw === "number" && worstKw > 0) {
      rows.push({ label: "Largest violation", value: formatMetricValue("worst_violation_kw", worstKw) });
    }
  }

  // Phase 32-04: SCORE-06 — fleet_performance diagnostic rows
  if (metricKey === "bid_fulfillment_pct") {
    const totalWindows = details["total_windows"];
    const meanError = details["mean_error_pct"];
    const worstError = details["worst_interval_error_pct"];
    if (typeof totalWindows === "number") {
      rows.push({ label: "Windows", value: formatMetricValue("total_windows", totalWindows) });
    }
    if (typeof meanError === "number") {
      rows.push({ label: "Mean error", value: formatMetricValue("mean_error_pct", meanError) });
    }
    if (typeof worstError === "number") {
      rows.push({ label: "Worst window error", value: formatMetricValue("worst_interval_error_pct", worstError) });
    }
  }

  if (metricKey === "sustained_delivery_pct") {
    const above = details["windows_above_limit"];
    const below = details["windows_below_limit"];
    if (typeof above === "number") {
      rows.push({ label: "Over target", value: formatMetricValue("windows_above_limit", above) });
    }
    if (typeof below === "number") {
      rows.push({ label: "Under target", value: formatMetricValue("windows_below_limit", below) });
    }
  }

  if (metricKey === "fleet_cap_compliance_pct") {
    const breachCount = details["breach_count"];
    const largestBreach = details["largest_breach_kw"];
    if (typeof breachCount === "number") {
      rows.push({ label: "Breaches", value: formatMetricValue("breach_count", breachCount) });
    }
    if (typeof largestBreach === "number") {
      rows.push({ label: "Largest breach", value: formatMetricValue("largest_breach_kw", largestBreach) });
    }
  }

  if (metricKey === "rebound_severity_pct") {
    const maxRebound = details["max_rebound_kw"];
    const affectedVcns = details["affected_vcns"];
    if (typeof maxRebound === "number") {
      rows.push({ label: "Max rebound", value: formatMetricValue("max_rebound_kw", maxRebound) });
    }
    if (typeof affectedVcns === "number") {
      rows.push({ label: "Affected VCNs", value: formatMetricValue("affected_vcns", affectedVcns) });
    }
  }

  if (metricKey === "fleet_availability_pct") {
    const avgEnrolled = details["avg_vcns_enrolled"];
    const avgDelivering = details["avg_vcns_delivering"];
    if (typeof avgEnrolled === "number") {
      rows.push({ label: "Avg enrolled", value: formatMetricValue("avg_vcns_enrolled", avgEnrolled) });
    }
    if (typeof avgDelivering === "number") {
      rows.push({ label: "Avg delivering", value: formatMetricValue("avg_vcns_delivering", avgDelivering) });
    }
  }

  const headlineValue =
    details["value"] != null ? formatMetricValue(metricKey, details["value"]) : null;
  const verdict =
    typeof details["value"] === "number" ? metricVerdict(metricKey, details["value"]) : null;

  const headlineColorClass =
    verdict === "FAIL"
      ? "text-status-fail-text"
      : verdict === "WARN"
        ? "text-status-warn"
        : verdict === "PASS"
          ? "text-status-pass"
          : "";

  return (
    <div className="space-y-2">
      {showHeadline && headlineValue && (
        <div className="flex items-baseline gap-2">
          <span className={`text-lg font-medium font-mono tracking-tight ${headlineColorClass}`}>
            {headlineValue}
          </span>
          {verdict && (
            <Badge variant={VERDICT_VARIANTS[verdict]} className="text-[10px] px-1.5 py-0">
              {verdict}
            </Badge>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
          {rows.map(({ label, value }) => {
            const rowDesc = EXPAND_ROW_DESCRIPTIONS[label];
            return (
              <div
                key={label}
                className="rounded border border-line-1 bg-surface-1 px-2 py-1.5"
              >
                <div className="flex items-center gap-0.5 mb-1">
                  <p className="text-[10px] text-text-4 leading-none">{label}</p>
                  {rowDesc && (
                    <UiTooltip>
                      <TooltipTrigger asChild>
                        <Info
                          className="h-2.5 w-2.5 text-text-4 hover:text-text-1 cursor-help shrink-0"
                          data-testid="row-info-icon"
                        />
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-56 text-xs leading-relaxed">
                        {rowDesc}
                      </TooltipContent>
                    </UiTooltip>
                  )}
                </div>
                <p className="text-xs font-mono font-medium text-text-1 leading-tight">{value}</p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Badge word + colour classes for a metric row — PASS/FAIL/WARN/null (informational). */
function metricBadge(verdict: "PASS" | "WARN" | "FAIL" | null): { word: string; className: string } {
  if (verdict === "PASS") return { word: "Pass", className: "bg-status-pass-bg text-status-pass" };
  if (verdict === "FAIL") return { word: "Fail", className: "bg-status-fail-bg text-status-fail-text" };
  if (verdict === "WARN") return { word: "Warning", className: "bg-surface-3 text-status-warn" };
  return { word: "Info only", className: "bg-surface-3 text-text-3" };
}

/** Single metric row rendered inside the selected group's detail panel. */
function MetricCard({
  metricKey,
  value,
  metric,
  vcnModelMap,
}: {
  metricKey: string;
  value: unknown;
  metric: ScorecardMetric | undefined;
  vcnModelMap?: Record<string, string>;
}) {
  const verdict = metricVerdict(metricKey, value);
  const formatted = formatMetricValue(metricKey, value);
  const badge = metricBadge(verdict);
  const hasDetails = !!(metric?.details && Object.keys(metric.details).length > 0);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 border-t border-line-1 px-[clamp(16px,1.7vw,24px)] py-5 min-[760px]:grid-cols-[minmax(0,1.3fr)_160px_minmax(0,1fr)_96px]">
      {/* cell 1: label + inline description */}
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-fs-body" data-metric-key={metricKey}>
          {METRIC_LABELS[metricKey] ?? snakeToTitle(metricKey)}
        </span>
        {METRIC_DESCRIPTIONS[metricKey] && (
          <span className="text-fs-label leading-[1.45] text-text-4 [text-wrap:pretty]">
            {METRIC_DESCRIPTIONS[metricKey]}
          </span>
        )}
      </div>

      {/* cell 2: value */}
      <span
        className={cn(
          "justify-self-end text-right text-fs-value whitespace-nowrap",
          formatted === MISSING_DASH ? "text-text-4" : "text-text-1"
        )}
      >
        {formatted}
      </span>

      {/* cell 3: diagnostic rows — always visible (no secondary expand) */}
      <div className="min-w-0">
        {hasDetails && (
          <div data-testid="metric-expand-content">
            <MetricExpandTable
              metricKey={metricKey}
              details={metric!.details ?? {}}
              showHeadline={false}
              vcnModelMap={vcnModelMap}
            />
          </div>
        )}
      </div>

      {/* cell 4: badge */}
      <span
        className={cn(
          "justify-self-end rounded-control px-2.5 py-1 text-fs-caption font-medium",
          badge.className
        )}
      >
        {badge.word}
      </span>
    </div>
  );
}

function CategoryMetricDetails({
  category,
  data,
  metrics,
  vcnModelMap,
}: {
  category: string;
  data: CategoryResult;
  metrics?: ScorecardMetric[];
  vcnModelMap?: Record<string, string>;
}) {
  // Only render primary metric keys as rows — sub-field diagnostics (e.g. calls_total,
  // vcns_enrolled) are sub-row data inside MetricExpandTable, not top-level rows.
  const primaryKeySet = new Set(CATEGORY_METRIC_MAP[category] ?? []);
  const categoryEntries = Object.entries(data).filter(([k]) => primaryKeySet.has(k));

  const categoryMetricNames = CATEGORY_METRIC_MAP[category] ?? [];
  const legacyMetrics = (metrics ?? []).filter((m) => categoryMetricNames.includes(m.name));

  // O(1) lookup for ScorecardMetric.details by metric name (D-03).
  const legacyMetricByName = React.useMemo(
    () => new Map((metrics ?? []).map((m) => [m.name, m])),
    [metrics]
  );

  const hasStructuredData = categoryEntries.length > 0;

  return (
    <div>
      {hasStructuredData &&
        categoryEntries.map(([k, v]) => (
          <MetricCard
            key={k}
            metricKey={k}
            value={v}
            metric={legacyMetricByName.get(k)}
            vcnModelMap={vcnModelMap}
          />
        ))}
      {!hasStructuredData &&
        legacyMetrics.map((m) => (
          <div
            key={m.name}
            className="flex items-start gap-2 border-t border-line-1 px-[clamp(16px,1.7vw,24px)] py-5 text-fs-body"
          >
            <MetricStatusIcon status={m.status} />
            <span className="text-text-4">{METRIC_LABELS[m.name] ?? m.name}</span>
            {m.reason && (
              <span className="text-text-4 italic">{m.reason}</span>
            )}
          </div>
        ))}
    </div>
  );
}

// ---- Main export ----------------------------------------------------------

export function ScorecardCategories({ scorecard }: ScorecardCategoriesProps) {
  const orderedKeys = orderCategoryKeys(scorecard.categories);

  // Single-select group: the first FAIL category, else "fleet_performance" when
  // present, else the first category — Run Detail v8.dc.html JS :249.
  const [selected, setSelected] = React.useState<string>(() =>
    defaultSelectedCategory(orderedKeys, scorecard.categories)
  );

  const selectedData = scorecard.categories[selected];

  return (
    <div className="space-y-3">
      {/* Metric group tiles — six selectable groups, failing groups first */}
      <ToggleGroup
        type="single"
        value={selected}
        onValueChange={(value) => value && setSelected(value)}
        className="grid grid-cols-2 gap-2 sm:grid-cols-3 min-[1100px]:grid-cols-6"
      >
        {orderedKeys.map((key) => {
          const cat = scorecard.categories[key];
          const name = sentenceCaseCategory(key);
          const resultWord = categoryResultWord(cat.status);
          const headline = computeCategoryHeadline(key, cat);
          const miniBars = computeMiniBars(key, cat);
          const isSelected = selected === key;

          return (
            <ToggleGroupItem
              key={key}
              value={key}
              aria-label={`${name}, ${resultWord}`}
              className="flex h-auto flex-col items-stretch justify-start gap-3.5 rounded-panel border p-[18px] text-left transition-colors duration-150 border-line-1 bg-surface-1 data-[state=on]:border-line-4 data-[state=on]:bg-surface-3"
            >
              <div className="flex flex-col gap-1">
                <span
                  className={cn(
                    "text-fs-label leading-[1.3]",
                    isSelected ? "text-text-1" : "text-text-3"
                  )}
                >
                  {name}
                </span>
                <span
                  className={cn(
                    "text-fs-caption font-medium whitespace-nowrap",
                    categoryResultColorClass(cat.status)
                  )}
                >
                  {resultWord}
                </span>
              </div>
              {headline.formatted != null ? (
                <span
                  className={cn(
                    "text-fs-value",
                    cat.status === "FAIL" ? "text-status-fail" : "text-text-1"
                  )}
                >
                  {headline.formatted}
                </span>
              ) : (
                <MissingValue className="text-fs-value text-text-4" />
              )}
              <span className="text-fs-caption leading-[1.35] text-text-4">
                {headline.label}
              </span>
              {miniBars.length > 0 && (
                <div className="flex h-[22px] items-end gap-[3px]">
                  {miniBars.map((bar) => (
                    <UiTooltip key={bar.key}>
                      <TooltipTrigger asChild>
                        <div title={bar.tooltip} className={cn("h-full flex-1 rounded-[2px] cursor-help", bar.colorClass)} />
                      </TooltipTrigger>
                      <TooltipContent side="top">{bar.tooltip}</TooltipContent>
                    </UiTooltip>
                  ))}
                </div>
              )}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>

      {/* Critical failures — SCORE-02: above the detail panel (D-02) */}
      {scorecard.critical_failures.length > 0 && (
        <div className="rounded-panel border border-status-fail bg-status-fail-well p-3 space-y-1">
          <p className="text-xs font-medium text-status-fail-text">Critical Failures</p>
          {scorecard.critical_failures.map((f, i) => (
            <p key={i} className="text-xs text-status-fail-text font-mono">
              {f}
            </p>
          ))}
        </div>
      )}

      {/* Warnings */}
      {scorecard.warnings.length > 0 && (
        <div className="rounded-panel border border-line-2 p-3 space-y-1">
          <p className="text-xs font-medium text-status-warn">Warnings</p>
          {scorecard.warnings.map((w, i) => (
            <p key={i} className="text-xs text-status-warn font-mono">
              {w}
            </p>
          ))}
        </div>
      )}

      {/* Selected-group detail panel */}
      <div className="overflow-hidden rounded-panel border border-line-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-2 bg-surface-2 px-[clamp(16px,1.7vw,24px)] py-[18px]">
          <span
            aria-hidden="true"
            className={cn(
              "h-[10px] w-[10px] shrink-0 rounded-full",
              categoryDotClass(selectedData.status)
            )}
          />
          <h3 className="m-0 text-fs-panel font-normal">
            {sentenceCaseCategory(selected)}
          </h3>
          <span className="text-fs-label text-text-4">
            {computeCategorySummary(selected, selectedData)}
          </span>
        </div>
        {(selectedData.status === "FAIL" || selectedData.status === "WARN") &&
          typeof selectedData.reason === "string" && (
            <p
              className={cn(
                "text-fs-label px-[clamp(16px,1.7vw,24px)] pt-3",
                categoryResultColorClass(selectedData.status)
              )}
            >
              {selectedData.reason}
            </p>
          )}
        <div className="px-[clamp(16px,1.7vw,24px)] pb-[18px]">
          <CategoryMetricDetails
            category={selected}
            data={selectedData}
            metrics={scorecard.metrics}
            vcnModelMap={scorecard.vcn_model_map}
          />
        </div>
      </div>
    </div>
  );
}
