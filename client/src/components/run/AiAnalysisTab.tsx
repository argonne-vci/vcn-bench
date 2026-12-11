// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import ReactMarkdown from "react-markdown";
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
  Line, ReferenceLine, Legend, ComposedChart, ReferenceArea,
} from "recharts";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertTriangle, Loader2, Send } from "lucide-react";
import { formatDuration, MISSING_DASH } from "@/lib/format";
import { MissingValue } from "@/components/missing-value";
import { CHART_COLORS } from "@/lib/chart-theme";

interface FleetTimelinePoint {
  rel_s: number;
  total_kw: number;
  active_vcns: number;
  active_cap_kw?: number | null;
}

interface SetpointBucket {
  kw: number;
  count: number;
}

interface SiteLimitStep {
  offset_s: number;
  kw: number;
}

interface WindowViolationSummary {
  label: string;
  cap_kw: number;
  total_buckets: number;
  over_cap_buckets: number;
  over_cap_pct: number;
  avg_kw: number;
  peak_kw: number;
  peak_excess_pct: number;
}

interface ScenarioTimeline {
  enroll_window_s: [number, number] | null;
  start_window_s: [number, number] | null;
  stop_window_s: [number, number] | null;
  vcn_count: number | null;
  peak_uncurtailed_kw: number | null;
  oversubscription: number | null;
  meter_values_interval_s: number | null;
  site_limit_schedule: SiteLimitStep[] | null;
}

interface PhaseActuals {
  enroll_actual_s: [number, number] | null;
  enroll_scheduled_s: [number, number] | null;
  enroll_count: number;
  enroll_rate_vcns_per_s: number | null;
  enroll_slip_s: number | null;
  session_start_actual_s: [number, number] | null;
  session_start_scheduled_s: [number, number] | null;
  session_start_count: number;
  session_start_slip_s: number | null;
  session_stop_actual_s: [number, number] | null;
}

/**
 * F138/F140 — mirrors CapProvenance in server/aiAnalysis.ts. Optional here because a summary
 * fetched from a pre-F138 cache on disk may not carry it; absent is treated as UNVERIFIED.
 */
interface CapProvenance {
  source: "site_limit_schedule" | "scenario_declared" | "none";
  injection: "applied" | "failed" | "not_attempted" | "unknown";
  verified: boolean;
}

interface RunAiSummary {
  run_id: string;
  scenario_name: string;
  scenario_description: string | null;
  duration_s: number;
  vcns_total: number;
  cap_kw: number | null;
  cap_provenance?: CapProvenance;
  peak_kw: number;
  over_cap_pct: number;
  first_setpoint_s: number | null;
  fleet_exceeded_cap_s: number | null;
  fleet_response_lag_s: number | null;
  total_setpoints: number;
  vcns_curtailed: number;
  vcns_curtailed_at_cap: number;
  vcns_curtailed_60s: number;
  vcns_curtailed_120s: number;
  vcns_curtailed_300s: number;
  /** F093 — null when no setpoint in the run demanded a power reduction. */
  compliance_pct: number | null;
  response_lag_median_s: number | null;
  response_lag_p90_s: number | null;
  response_lag_p99_s: number | null;
  response_lag_max_s: number | null;
  fleet_timeline: FleetTimelinePoint[];
  setpoint_dist: SetpointBucket[];
  scenario_timeline: ScenarioTimeline | null;
  phase_actuals: PhaseActuals | null;
  window_violations: WindowViolationSummary[] | null;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

interface AiAnalysisTabProps {
  runId: string;
}

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * Phase 49 (PD-10) — the one auto-analysis prompt, extracted so both the mount
 * effect and "Regenerate" build the identical first message. Previously
 * inlined in the mount effect only; behaviour is unchanged by the extraction.
 */
export function buildInitialAnalysisPrompt(summary: RunAiSummary): ChatMessage[] {
  const pa = summary.phase_actuals;
  const hasSlip = pa && (
    (pa.enroll_slip_s !== null && pa.enroll_slip_s > 5) ||
    (pa.session_start_slip_s !== null && pa.session_start_slip_s > 5)
  );
  const timingClause = hasSlip
    ? " (4) phase timing — what caused the enrollment or session slip and how to fix it,"
    : "";
  const finalItemNumber = hasSlip ? 5 : 4;
  return [{
    role: "user",
    content: `Please provide a concise analysis of this CSMS validation run. Cover: (1) overall curtailment performance vs the grid limit, (2) CSMS response timing and fleet rollout, (3) per-VCN compliance lag,${timingClause} and (${finalItemNumber}) key findings and any concerns.`,
  }];
}

function pct(n: number, total: number): string {
  if (total === 0) return MISSING_DASH;
  return `${Math.round((n / total) * 100)}%`;
}

/**
 * F140 — true when this run has a cap to talk about but that cap was never confirmed as
 * dispatched to the CSMS. Every cap label on this screen must then read "requested", and no
 * element may render a compliance verdict.
 *
 * Fails closed: a summary with no `cap_provenance` (cached before F138) is unverified.
 */
function isCapUnverified(summary: RunAiSummary): boolean {
  const hasCap =
    summary.cap_kw !== null || (summary.scenario_timeline?.site_limit_schedule?.length ?? 0) > 0;
  return hasCap && summary.cap_provenance?.verified !== true;
}

/**
 * F140 — the one-line reason shown in the banner, matched to why verification failed.
 * Worded backend-agnostically: the dispatch path is Opti-VGI on one particular CSMS stack, but
 * a scenario carrying a `site_limit_schedule` can just as easily target a non-Opti-VGI CSMS,
 * where "failed to reach Opti-VGI" would name a system that was never in the loop for this run.
 */
function capUnverifiedReason(prov: CapProvenance | undefined): string {
  if (prov?.source === "scenario_declared") {
    return "This limit is the scenario's own declared site limit. Nothing dispatches it to the CSMS, so it was never applied to the fleet.";
  }
  if (prov?.injection === "failed") {
    return "The site-limit schedule failed to reach the dispatch service that applies it to the CSMS. The fleet's power was not confirmed limited by it.";
  }
  if (prov?.injection === "not_attempted") {
    return "No site-limit schedule was pushed for this run.";
  }
  return "It is not recorded whether this limit was ever dispatched to the CSMS. This run predates injection tracking.";
}

/**
 * F140 — the banner that replaces the compliance claim this tab used to make implicitly.
 * Text carries the meaning; the amber and the icon only reinforce it (colour is never the
 * sole indicator).
 */
function UnverifiedCapBanner({ summary }: { summary: RunAiSummary }) {
  return (
    /* Container matches TruncatedWarningBanner ("Pattern A") so run-detail warnings stay
       visually consistent. Text runs a shade darker than that component to clear 4.5:1 on the
       amber background. */
    <div
      role="status"
      data-testid="unverified-cap-banner"
      className="rounded-md border border-amber-500/40 bg-amber-50/60 dark:bg-amber-950/20 p-3 flex items-start gap-3"
    >
      <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-amber-800 dark:text-amber-300">
          Unverified site limit — compliance cannot be established from this run
        </p>
        <p className="text-xs text-amber-900 dark:text-amber-200 mt-0.5 leading-relaxed">
          {capUnverifiedReason(summary.cap_provenance)} Every limit figure below is the limit that was{" "}
          <span className="font-medium">requested</span>, not one confirmed as applied.
        </p>
      </div>
    </div>
  );
}

// ── ScenarioOverview ──────────────────────────────────────────────────────────

const ScenarioOverview = React.memo(function ScenarioOverview({ summary }: { summary: RunAiSummary }) {
  const tl = summary.scenario_timeline;
  const capUnverified = isCapUnverified(summary);

  return (
    <div className="rounded-md border p-4 space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-fs-label font-medium text-text-1">Scenario</div>
          <div className="text-sm font-mono font-medium mt-0.5">{summary.scenario_name.replace(/_/g, " ")}</div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-xs text-text-4">Run duration</div>
          <div className="text-sm font-mono font-medium">{formatDuration(summary.duration_s)}</div>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
        {(tl?.site_limit_schedule?.length ?? 0) > 0
          ? <Pill label={capUnverified ? "Site limit (requested)" : "Site limit"} value={`dynamic (${tl!.site_limit_schedule!.length} steps, min ${Math.min(...tl!.site_limit_schedule!.map(s => s.kw)).toLocaleString()} kW)`} />
          : summary.cap_kw !== null && <Pill label={capUnverified ? "Site limit (requested)" : "Site limit"} value={`${summary.cap_kw.toLocaleString()} kW`} />
        }
        {tl?.peak_uncurtailed_kw !== null && tl?.peak_uncurtailed_kw !== undefined && (
          <Pill label="Peak uncurtailed" value={`${tl.peak_uncurtailed_kw.toLocaleString()} kW`} />
        )}
        {tl?.oversubscription !== null && tl?.oversubscription !== undefined && (
          <Pill label="Oversubscription" value={`${tl.oversubscription}×`} accent />
        )}
        {tl?.meter_values_interval_s !== null && tl?.meter_values_interval_s !== undefined && (
          <Pill label="MeterValues" value={`${tl.meter_values_interval_s} s`} />
        )}
        <Pill label="Fleet size" value={`${summary.vcns_total.toLocaleString()} VCNs`} />
        <Pill label="Protocol" value="OCPP 1.6J" />
      </div>

      {summary.scenario_description && (
        <p className="text-xs text-text-4 leading-relaxed line-clamp-3">
          {summary.scenario_description.replace(/\n+/g, " ").trim()}
        </p>
      )}
    </div>
  );
});

function Pill({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  const isMissing = value === MISSING_DASH;
  return (
    <span className="flex items-center gap-1">
      <span className="text-text-4">{label}:</span>
      <span className={`font-mono font-medium ${isMissing ? "text-text-4" : accent ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
        {value}
      </span>
    </span>
  );
}

// ── CsmsResponseSection ───────────────────────────────────────────────────────

const CsmsResponseSection = React.memo(function CsmsResponseSection({ summary }: { summary: RunAiSummary }) {
  const capUnverified = isCapUnverified(summary);
  const hasSp = summary.total_setpoints > 0;
  const hasCapExceed = summary.fleet_exceeded_cap_s !== null;
  const total = summary.vcns_total;

  return (
    <div className="rounded-md border p-4 space-y-3">
      <h4 className="text-fs-label font-medium text-text-1">CSMS Response</h4>

      {!hasSp ? (
        <p className="text-xs text-text-4">
          No SetChargingProfile commands observed in this run.
        </p>
      ) : hasCapExceed ? (
        /* Full curtailment mode */
        <div className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-xs">
          <MetricRow
            label="First limit command"
            value={summary.first_setpoint_s !== null ? `+${summary.first_setpoint_s} s` : MISSING_DASH}
            sub={
              summary.fleet_exceeded_cap_s !== null && summary.first_setpoint_s !== null &&
              summary.first_setpoint_s < summary.fleet_exceeded_cap_s
                ? "proactive — before limit"
                : undefined
            }
          />
          <MetricRow
            label="Fleet exceeded limit"
            value={`+${summary.fleet_exceeded_cap_s} s`}
          />
          <MetricRow
            label="CSMS fleet response"
            value={summary.fleet_response_lag_s !== null ? `${summary.fleet_response_lag_s} s` : MISSING_DASH}
            good={summary.fleet_response_lag_s !== null && summary.fleet_response_lag_s < 5}
          />
          <div className="col-span-2 border-t my-1" />
          <MetricRow
            label="VCNs curtailed at limit"
            value={`${summary.vcns_curtailed_at_cap.toLocaleString()} / ${total.toLocaleString()}`}
            sub={pct(summary.vcns_curtailed_at_cap, total)}
            good={summary.vcns_curtailed_at_cap / total > 0.1}
          />
          <MetricRow
            label="VCNs curtailed +60s"
            value={`${summary.vcns_curtailed_60s.toLocaleString()} / ${total.toLocaleString()}`}
            sub={pct(summary.vcns_curtailed_60s, total)}
            good={summary.vcns_curtailed_60s / total > 0.4}
            warn={summary.vcns_curtailed_60s / total < 0.2}
          />
          <MetricRow
            label="VCNs curtailed +120s"
            value={`${summary.vcns_curtailed_120s.toLocaleString()} / ${total.toLocaleString()}`}
            sub={pct(summary.vcns_curtailed_120s, total)}
            good={summary.vcns_curtailed_120s / total > 0.6}
          />
          <MetricRow
            label="VCNs curtailed +300s"
            value={`${summary.vcns_curtailed_300s.toLocaleString()} / ${total.toLocaleString()}`}
            sub={pct(summary.vcns_curtailed_300s, total)}
            good={summary.vcns_curtailed_300s / total > 0.8}
          />
          <div className="col-span-2 border-t my-1" />
          <MetricRow
            label="Full fleet coverage"
            value={`${summary.vcns_curtailed.toLocaleString()} / ${total.toLocaleString()}`}
            sub={pct(summary.vcns_curtailed, total)}
            good={summary.vcns_curtailed >= total}
          />
        </div>
      ) : (
        /* Limit commands issued, no limit breach */
        <div className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-xs">
          <MetricRow
            label="First limit command"
            value={summary.first_setpoint_s !== null ? `+${summary.first_setpoint_s} s` : MISSING_DASH}
          />
          <MetricRow
            label="Total limit commands"
            value={`${summary.total_setpoints.toLocaleString()} across ${summary.vcns_curtailed.toLocaleString()} VCNs`}
          />
          <MetricRow
            label="Fleet peak"
            value={`${summary.peak_kw} kW`}
            sub={
              /* F140: "not exceeded" reads as a compliance verdict. It is only earned when the
                 limit was confirmed applied; otherwise say what is actually known. */
              (summary.scenario_timeline?.site_limit_schedule?.length ?? 0) > 0
                ? `${capUnverified ? "requested " : ""}dynamic site-limit schedule (${summary.scenario_timeline!.site_limit_schedule!.length} steps), ${capUnverified ? "not confirmed applied" : "not exceeded"}`
                : summary.cap_kw !== null
                  ? capUnverified
                    ? `requested limit: ${summary.cap_kw} kW, not confirmed applied`
                    : `limit: ${summary.cap_kw} kW, not exceeded`
                  : "limit not configured"
            }
          />
        </div>
      )}
    </div>
  );
});

function MetricRow({
  label,
  value,
  sub,
  good,
  warn,
}: {
  label: string;
  value: string;
  sub?: string;
  good?: boolean;
  warn?: boolean;
}) {
  const isMissing = value === MISSING_DASH;
  return (
    <>
      <span className="text-text-4">{label}</span>
      <span className={`text-right font-mono font-medium ${isMissing ? "text-text-4" : good ? "text-green-600 dark:text-green-400" : warn ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
        {value}
        {sub && <span className="ml-1.5 text-text-4 font-normal text-[10px]">({sub})</span>}
      </span>
    </>
  );
}

// ── PerVcnComplianceSection ───────────────────────────────────────────────────

const PerVcnComplianceSection = React.memo(function PerVcnComplianceSection({ summary }: { summary: RunAiSummary }) {
  const hasLag = summary.response_lag_median_s !== null;

  return (
    <div className="rounded-md border p-4 space-y-3">
      <h4 className="text-fs-label font-medium text-text-1">Per-VCN Compliance</h4>

      {!hasLag ? (
        <p className="text-xs text-text-4">No compliance lag data available.</p>
      ) : (
        <div className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-xs">
          <MetricRow
            label="Median response lag"
            value={`${summary.response_lag_median_s} s`}
            good={(summary.response_lag_median_s ?? 99) < 3}
            warn={(summary.response_lag_median_s ?? 0) > 5}
          />
          <MetricRow
            label="P90 lag"
            value={summary.response_lag_p90_s !== null ? `${summary.response_lag_p90_s} s` : MISSING_DASH}
          />
          <MetricRow
            label="P99 lag"
            value={summary.response_lag_p99_s !== null ? `${summary.response_lag_p99_s} s` : MISSING_DASH}
          />
          <MetricRow
            label="Max lag"
            value={summary.response_lag_max_s !== null ? `${summary.response_lag_max_s} s` : MISSING_DASH}
          />
          <div className="col-span-2 border-t my-1" />
          <MetricRow
            label="Compliance rate"
            // F093 — this used to be hardcoded 100 server-side and so was always
            // green. `null` means nothing in the run needed curtailing, which is
            // not the same as perfect compliance and must not render green.
            value={summary.compliance_pct !== null ? `${summary.compliance_pct}%` : MISSING_DASH}
            good={summary.compliance_pct === 100}
            warn={summary.compliance_pct !== null && summary.compliance_pct < 90}
          />
        </div>
      )}
    </div>
  );
});

// ── PhaseTimingSection ────────────────────────────────────────────────────────

const PhaseTimingSection = React.memo(function PhaseTimingSection({ summary }: { summary: RunAiSummary }) {
  const pa = summary.phase_actuals;
  if (!pa || (pa.enroll_count === 0 && pa.session_start_count === 0)) return null;

  const slipColor = (slipS: number | null) => {
    if (slipS === null) return "";
    if (slipS <= 0) return "text-green-600 dark:text-green-400";
    if (slipS < 30) return "text-foreground";
    return "text-amber-600 dark:text-amber-400";
  };

  const fmtWindow = (w: [number, number] | null) =>
    w ? `+${formatDuration(w[0])} – +${formatDuration(w[1])}` : MISSING_DASH;

  // Narrative
  const narrativeParts: string[] = [];
  if (pa.enroll_actual_s) {
    const actualEnd = formatDuration(pa.enroll_actual_s[1]);
    const slip = pa.enroll_slip_s;
    const rate = pa.enroll_rate_vcns_per_s;
    const rateStr = rate !== null ? ` at ${rate} VCNs/s` : "";
    if (pa.enroll_scheduled_s && slip !== null && slip > 5) {
      const scheduledEnd = formatDuration(pa.enroll_scheduled_s[1]);
      narrativeParts.push(
        `Enrollments were scheduled to complete by +${scheduledEnd} but finished at +${actualEnd}${rateStr} — ${formatDuration(slip)} behind schedule.`
      );
    } else {
      narrativeParts.push(`Enrollments completed on schedule by +${actualEnd}${rateStr}.`);
    }
  }
  if (pa.session_start_actual_s) {
    const actualFirst = formatDuration(pa.session_start_actual_s[0]);
    const slip = pa.session_start_slip_s;
    if (pa.session_start_scheduled_s && slip !== null && slip > 5) {
      const scheduledFirst = formatDuration(pa.session_start_scheduled_s[0]);
      const enrollDriven = pa.enroll_actual_s && pa.enroll_slip_s !== null && pa.enroll_slip_s > 5 &&
        Math.abs(slip - pa.enroll_slip_s) < 30;
      narrativeParts.push(
        enrollDriven
          ? `Sessions were scheduled to start at +${scheduledFirst} but the first session opened at +${actualFirst} — a direct cascade from the enrollment delay above.`
          : `First session was scheduled at +${scheduledFirst} but opened at +${actualFirst} (+${formatDuration(slip)} slip).`
      );
    } else {
      narrativeParts.push(`Sessions started on schedule at +${actualFirst}.`);
    }
  }

  return (
    <div className="rounded-md border p-4 space-y-3">
      <h4 className="text-fs-label font-medium text-text-1">Phase Timing</h4>

      <table className="w-full text-xs border-separate" style={{ borderSpacing: "0 2px" }}>
        <thead>
          <tr className="text-text-4">
            <th className="text-left font-normal pb-1">Phase</th>
            <th className="text-right font-normal pb-1">Scheduled</th>
            <th className="text-right font-normal pb-1">Actual</th>
            <th className="text-right font-normal pb-1">Count</th>
            <th className="text-right font-normal pb-1">Rate</th>
            <th className="text-right font-normal pb-1">Slip</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {pa.enroll_count > 0 && (
            <tr>
              <td className="text-text-4 pr-4">Enroll</td>
              <td className="text-right pr-4">{fmtWindow(pa.enroll_scheduled_s)}</td>
              <td className="text-right pr-4">{fmtWindow(pa.enroll_actual_s)}</td>
              <td className="text-right pr-4">{pa.enroll_count.toLocaleString()}</td>
              <td className="text-right pr-4">
                {pa.enroll_rate_vcns_per_s !== null ? `${pa.enroll_rate_vcns_per_s}/s` : MISSING_DASH}
              </td>
              <td className={`text-right ${slipColor(pa.enroll_slip_s)}`}>
                {pa.enroll_slip_s !== null
                  ? pa.enroll_slip_s <= 0
                    ? `on time`
                    : `+${formatDuration(pa.enroll_slip_s)}`
                  : MISSING_DASH}
              </td>
            </tr>
          )}
          {pa.session_start_count > 0 && (
            <tr>
              <td className="text-text-4 pr-4">Session start</td>
              <td className="text-right pr-4">{fmtWindow(pa.session_start_scheduled_s)}</td>
              <td className="text-right pr-4">{fmtWindow(pa.session_start_actual_s)}</td>
              <td className="text-right pr-4">{pa.session_start_count.toLocaleString()}</td>
              <td className="text-right pr-4"><MissingValue /></td>
              <td className={`text-right ${slipColor(pa.session_start_slip_s)}`}>
                {pa.session_start_slip_s !== null
                  ? pa.session_start_slip_s <= 0
                    ? `on time`
                    : `+${formatDuration(pa.session_start_slip_s)}`
                  : MISSING_DASH}
              </td>
            </tr>
          )}
          {pa.session_stop_actual_s && (
            <tr>
              <td className="text-text-4 pr-4">Session stop</td>
              <td className="text-right pr-4"><MissingValue /></td>
              <td className="text-right pr-4">{fmtWindow(pa.session_stop_actual_s)}</td>
              <td className="text-right pr-4"><MissingValue /></td>
              <td className="text-right pr-4"><MissingValue /></td>
              <td className="text-right"><MissingValue /></td>
            </tr>
          )}
        </tbody>
      </table>

      {narrativeParts.length > 0 && (
        <p className="text-sm text-text-4 leading-relaxed">
          {narrativeParts.join(" ")}
        </p>
      )}
    </div>
  );
});

// ── WindowViolationTable ──────────────────────────────────────────────────────

const WindowViolationTable = React.memo(function WindowViolationTable({
  violations,
  capUnverified,
}: { violations: WindowViolationSummary[]; capUnverified: boolean }) {
  return (
    <div className="rounded-md border p-4">
      <h4 className="text-fs-label font-medium text-text-1 mb-3">
        {capUnverified ? "Per-Window Demand vs Requested Limit (Schedule Steps)" : "Per-Window Compliance (Schedule Steps)"}
      </h4>
      <div className="overflow-x-auto">
        <table className="w-full text-xs font-mono">
          <thead>
            <tr className="text-left text-text-4 border-b">
              <th className="pb-1.5 pr-4 font-medium">Window</th>
              <th className="pb-1.5 pr-4 font-medium text-right">{capUnverified ? "Limit (requested)" : "Limit"}</th>
              <th className="pb-1.5 pr-4 font-medium text-right">Avg kW</th>
              <th className="pb-1.5 pr-4 font-medium text-right">Peak kW</th>
              <th className="pb-1.5 pr-4 font-medium text-right">Peak excess</th>
              <th className="pb-1.5 font-medium text-right">Violation rate</th>
            </tr>
          </thead>
          <tbody>
            {violations.map((w, i) => {
              const isViolating = w.over_cap_pct > 0;
              return (
                <tr key={i} className="border-b last:border-0">
                  <td className="py-1.5 pr-4 text-text-4">{w.label}</td>
                  <td className="py-1.5 pr-4 text-right">{w.cap_kw} kW</td>
                  <td className={`py-1.5 pr-4 text-right ${w.avg_kw > w.cap_kw ? "text-amber-500" : ""}`}>{w.avg_kw} kW</td>
                  <td className={`py-1.5 pr-4 text-right ${w.peak_kw > w.cap_kw ? "text-red-500" : ""}`}>{w.peak_kw} kW</td>
                  <td className="py-1.5 pr-4 text-right">
                    {w.peak_excess_pct > 0
                      ? <span className="text-red-500">+{w.peak_excess_pct}%</span>
                      : <span className="text-emerald-500">—</span>}
                  </td>
                  <td className="py-1.5 text-right">
                    {isViolating
                      ? <span className="text-red-500">{w.over_cap_buckets}/{w.total_buckets} buckets ({w.over_cap_pct}%)</span>
                      /* F140: green + "compliant" is a verdict this artifact has not earned
                         unless the limit was confirmed applied. */
                      : capUnverified
                        ? <span className="text-text-4">0/{w.total_buckets} over requested limit</span>
                        : <span className="text-emerald-500">0/{w.total_buckets} (compliant)</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
});

// ── FleetChart ────────────────────────────────────────────────────────────────

const FleetChart = React.memo(function FleetChart({ summary }: { summary: RunAiSummary }) {
  const tl = summary.scenario_timeline;
  const pa = summary.phase_actuals;
  // F140: the red cap line reads as the limit the fleet was actually held to. Relabel it when
  // no dispatch of that cap was ever confirmed.
  const capUnverified = isCapUnverified(summary);
  const siteLimitLabel = capUnverified ? "Site Limit (requested)" : "Site Limit";
  const xDomain: [number, number] = [0, summary.duration_s];

  // Prefer actual phase windows from telemetry; fall back to scheduled windows from scenario YAML
  const enrollStart = pa?.enroll_actual_s?.[0] ?? tl?.enroll_window_s?.[0] ?? 0;
  const enrollEnd = pa?.enroll_actual_s?.[1] ?? tl?.enroll_window_s?.[1] ?? 0;
  const chargeStart = pa?.session_start_actual_s?.[0] ?? tl?.start_window_s?.[0] ?? null;
  const chargeEnd = pa?.session_start_actual_s?.[1] ?? tl?.start_window_s?.[1] ?? null;
  const stopEnd = pa?.session_stop_actual_s?.[1] ?? tl?.stop_window_s?.[1] ?? null;
  const hasPhases = (pa !== null || tl !== null) && chargeStart !== null && stopEnd !== null;
  const usingActuals = pa !== null && pa.enroll_actual_s !== null;

  // Merge fleet timeline + site-limit schedule into one dataset.
  // We inject a synthetic row at each schedule transition offset so the vertical
  // step is anchored at the exact x position, not snapped to the nearest bucket.
  // active_cap_kw at each row drives the site_limit_kw Line — Recharts aligns by
  // rel_s (numeric XAxis), so no index-alignment problems.
  const schedule = tl?.site_limit_schedule ?? null;
  const getCapAt = (relS: number): number | null => {
    if (!schedule || schedule.length === 0) return null;
    let cap = schedule[0].kw;
    for (const step of schedule) {
      if (relS >= step.offset_s) cap = step.kw;
      else break;
    }
    return cap;
  };

  const BUCKET_S = 30;
  const chartData = React.useMemo(() => {
    // snapshotBucket() in aiAnalysis captures fleet state at the moment an event
    // crosses into the NEXT bucket and labels it with the current bucket's start.
    // So the bucket labeled +0s holds power from ~30s into the run (after sessions
    // start). Shift each bucket's display position forward by BUCKET_S so bucket 0
    // displays at +30s, and prepend a true {0s, 0 kW} anchor for T=0.
    const shifted: Array<{ rel_s: number; total_kw: number | null; active_vcns: number | null }> = [
      { rel_s: 0, total_kw: 0, active_vcns: 0 },
      ...summary.fleet_timeline.map(p => ({ ...p, rel_s: p.rel_s + BUCKET_S })),
    ];

    // Collect all rel_s values: shifted fleet + schedule transition offsets
    const relSSet = new Set<number>(shifted.map(p => p.rel_s));
    if (schedule) for (const step of schedule) relSSet.add(step.offset_s);

    const fleetByRelS = new Map(shifted.map(p => [p.rel_s, p]));
    return [...relSSet].sort((a, b) => a - b).map(relS => {
      const fleet = fleetByRelS.get(relS);
      return {
        rel_s: relS,
        total_kw: fleet?.total_kw ?? null,
        active_vcns: fleet?.active_vcns ?? null,
        site_limit_kw: getCapAt(relS),
      };
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary.fleet_timeline, schedule]);

  return (
    <div className="rounded-md border p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h4 className="text-fs-label font-medium text-text-1">Fleet Power Timeline (30s buckets)</h4>
        {hasPhases && (
          <span className="text-[10px] text-text-4">
            {usingActuals ? "phase bands = actual telemetry" : "phase bands = scheduled"}
          </span>
        )}
      </div>
      <ResponsiveContainer width="100%" height={hasPhases ? 240 : 200}>
        <ComposedChart
          data={chartData}
          margin={{ top: 4, right: 40, bottom: 4, left: 0 }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_COLORS.axis} />
          <XAxis
            dataKey="rel_s"
            type="number"
            scale="linear"
            domain={xDomain}
            tickFormatter={(s: number) => `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}
            tick={{ fontSize: 10 }}
          />
          <YAxis
            yAxisId="kw"
            unit=" kW"
            tick={{ fontSize: 10 }}
            width={64}
          />
          <YAxis
            yAxisId="vcns"
            orientation="right"
            tick={{ fontSize: 10 }}
            width={40}
            tickFormatter={(v: number) => `${v}`}
          />
          <Tooltip
            formatter={(val: number, name: string) => {
              if (name === "total_kw") return [`${val.toFixed(1)} kW`, "Fleet Power"];
              if (name === "site_limit_kw") return [`${val.toFixed(0)} kW`, siteLimitLabel];
              return [String(val), "Active VCNs"];
            }}
            labelFormatter={(s: number) => `+${Math.round(s)} s`}
          />
          <Legend
            wrapperStyle={{ fontSize: 11 }}
            formatter={(v) => {
              if (v === "total_kw") return "Fleet Power";
              if (v === "site_limit_kw" || v === "Site Limit") return siteLimitLabel;
              return "Active VCNs";
            }}
          />

          {/* Phase bands — rendered below the lines */}
          {hasPhases && enrollEnd - enrollStart >= 1 && (
            <ReferenceArea
              yAxisId="kw"
              x1={enrollStart}
              x2={enrollEnd}
              fill="#10b981"
              fillOpacity={0.12}
              stroke="#10b981"
              strokeOpacity={0.35}
              label={{ value: "ENROLL", position: "insideTopLeft", fontSize: 10, fill: "#10b981", offset: 6 }}
            />
          )}
          {/* Instant enrollment (enroll_window_ms=0): all VCNs enroll in <1s — show a line instead of a band */}
          {hasPhases && enrollEnd - enrollStart < 1 && (pa?.enroll_count ?? 0) > 0 && (
            <ReferenceLine
              yAxisId="kw"
              x={enrollStart}
              stroke="#10b981"
              strokeWidth={2}
              strokeDasharray="4 2"
              label={{ value: "ENROLL", position: "insideTopRight", fontSize: 10, fill: "#10b981" }}
            />
          )}
          {hasPhases && chargeStart !== null && chargeEnd !== null && (
            <ReferenceArea
              yAxisId="kw"
              x1={chargeStart}
              x2={chargeEnd}
              fill="#3b82f6"
              fillOpacity={0.10}
              stroke="#3b82f6"
              strokeOpacity={0.35}
              label={{
                value: `STARTING (${tl?.vcn_count?.toLocaleString() ?? summary.vcns_total} VCNs)`,
                position: "insideTopLeft",
                fontSize: 10,
                fill: "#3b82f6",
                offset: 6,
              }}
            />
          )}
          {hasPhases && chargeEnd !== null && stopEnd !== null && chargeEnd < stopEnd && (
            <ReferenceArea
              yAxisId="kw"
              x1={chargeEnd}
              x2={stopEnd}
              fill="#f59e0b"
              fillOpacity={0.08}
              stroke="#f59e0b"
              strokeOpacity={0.30}
              strokeDasharray="4 3"
              label={{ value: "ACTIVE", position: "insideTopLeft", fontSize: 10, fill: "#f59e0b", offset: 6 }}
            />
          )}

          {/* Site limit: merged dataset Line for dynamic schedule, flat ReferenceLine for static */}
          {schedule && schedule.length > 0
            ? (
                <Line
                  yAxisId="kw"
                  dataKey="site_limit_kw"
                  type="stepAfter"
                  stroke="#ef4444"
                  strokeDasharray="6 3"
                  strokeWidth={1.5}
                  dot={false}
                  connectNulls={true}
                  isAnimationActive={false}
                  name="Site Limit"
                />
              )
            : summary.cap_kw !== null && (
                <ReferenceLine
                  yAxisId="kw"
                  y={summary.cap_kw}
                  stroke="#ef4444"
                  strokeDasharray="6 3"
                  label={{ value: `${capUnverified ? "Requested limit" : "Limit"} ${summary.cap_kw.toLocaleString()} kW`, fontSize: 10, fill: "#ef4444", position: "insideTopRight" }}
                />
              )}
          <Line yAxisId="kw" dataKey="total_kw" stroke="#10b981" dot={false} strokeWidth={2} isAnimationActive={false} connectNulls={true} />
          <Line yAxisId="vcns" dataKey="active_vcns" stroke="#6366f1" dot={false} strokeWidth={1.5} strokeDasharray="4 2" isAnimationActive={false} connectNulls={true} />
        </ComposedChart>
      </ResponsiveContainer>

      {hasPhases && (
        <div className="flex flex-wrap gap-x-5 gap-y-1.5 mt-3 pt-2 border-t text-[11px] text-text-4">
          <LegendSwatch color="#10b981" label="ENROLL" description="VCNs connecting and registering with CSMS via BootNotification" />
          <LegendSwatch color="#3b82f6" label="STARTING" description="Charging sessions opening (StartTransaction)" />
          <LegendSwatch color="#f59e0b" label="ACTIVE" description="Fleet charging at full demand; curtailment signals expected here" dashed />
          <LegendSwatch color="#10b981" label="Fleet Power" line />
          <LegendSwatch color="#6366f1" label="Active VCNs" line dashed />
          {(tl?.site_limit_schedule?.length ?? 0) > 0
            ? <LegendSwatch color="#ef4444" label={capUnverified ? "Site Limit Schedule (requested)" : "Site Limit Schedule"} line dashed />
            : summary.cap_kw !== null && <LegendSwatch color="#ef4444" label={`${capUnverified ? "Requested limit" : "Limit"} (${summary.cap_kw.toLocaleString()} kW)`} line dashed />}
        </div>
      )}
    </div>
  );
});

function LegendSwatch({
  color, label, description, dashed, line,
}: {
  color: string; label: string; description?: string; dashed?: boolean; line?: boolean;
}) {
  return (
    <span className="flex items-center gap-1.5">
      {line ? (
        <svg width="20" height="10" className="shrink-0">
          <line
            x1="0" y1="5" x2="20" y2="5"
            stroke={color} strokeWidth="2"
            strokeDasharray={dashed ? "4 2" : undefined}
          />
        </svg>
      ) : (
        <span
          className="inline-block w-3 h-3 rounded-sm shrink-0 border"
          style={{
            background: `${color}22`,
            borderColor: color,
            borderStyle: dashed ? "dashed" : "solid",
          }}
        />
      )}
      <span className="font-medium text-foreground">{label}</span>
      {description && <span className="text-text-4">: {description}</span>}
    </span>
  );
}

// ── SetpointChart ─────────────────────────────────────────────────────────────

const SetpointChart = React.memo(function SetpointChart({ summary }: { summary: RunAiSummary }) {
  const data = [...summary.setpoint_dist].sort((a, b) => a.kw - b.kw);
  if (data.length === 0) return null;

  return (
    <div className="rounded-md border p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h4 className="text-fs-label font-medium text-text-1">Limit Command Distribution</h4>
        <span className="text-xs text-text-4">
          {summary.total_setpoints.toLocaleString()} limit commands, {summary.vcns_curtailed.toLocaleString()} VCNs
        </span>
      </div>
      <ResponsiveContainer width="100%" height={160}>
        <BarChart data={data} margin={{ top: 4, right: 16, bottom: 4, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_COLORS.axis} />
          <XAxis dataKey="kw" unit=" kW" tick={{ fontSize: 10 }} />
          <YAxis tick={{ fontSize: 10 }} width={50} />
          <Tooltip
            formatter={(val: number) => [val.toLocaleString(), "Limit commands"]}
            labelFormatter={(kw: number) => `${kw} kW`}
          />
          <Bar dataKey="count" fill="#3b82f6" radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
});

// ── AiAnalysisTab (main) ──────────────────────────────────────────────────────

// ── AiChatBox ────────────────────────────────────────────────────────────────
// Owns all streaming/chat state so token updates never re-render the plots above.

function AiChatBox({ runId, summary }: { runId: string; summary: RunAiSummary }) {
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = React.useState(false);
  const [input, setInput] = React.useState("");
  const chatEndRef = React.useRef<HTMLDivElement>(null);
  const autoAnalyzed = React.useRef(false);

  /**
   * F085 — Radix `TabsContent` unmounts inactive content, so switching off the
   * AI tab mid-stream used to leave the reader loop running to completion:
   * the SSE connection stayed open and the model kept generating tokens nobody
   * would ever see. This controller is aborted on unmount and replaced at the
   * start of each new stream.
   */
  const streamAbort = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    // Cleanup only — abort whatever stream is in flight when this tab unmounts.
    return () => streamAbort.current?.abort();
  }, []);

  React.useEffect(() => {
    if (!autoAnalyzed.current && messages.length === 0) {
      autoAnalyzed.current = true;
      void streamChat(buildInitialAnalysisPrompt(summary));
    }
  }, []);

  /**
   * Phase 49 (PD-10) — re-run the auto-analysis stream from scratch. No new
   * endpoint: aborts any stream in flight, clears the transcript, and
   * re-sends exactly the initial analysis prompt.
   */
  function regenerate() {
    if (streaming) return;
    streamAbort.current?.abort();
    setMessages([]);
    void streamChat(buildInitialAnalysisPrompt(summary));
  }

  React.useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streaming]);

  async function streamChat(outMessages: ChatMessage[]) {
    setStreaming(true);
    const assistantMsg: ChatMessage = { role: "assistant", content: "" };
    setMessages([...outMessages, assistantMsg]);

    // F085: one controller per stream. Abort any previous one first — sendMessage
    // is guarded by `streaming`, but the auto-analysis effect is not, so two
    // streams could otherwise overlap and interleave into the same message slot.
    streamAbort.current?.abort();
    const controller = new AbortController();
    streamAbort.current = controller;

    try {
      const res = await fetch(`/api/runs/${runId}/ai-chat`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: outMessages, summary }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        const msg = (body as { error?: { message?: string } })?.error?.message ?? res.statusText;
        setMessages(prev => {
          const next = [...prev];
          next[next.length - 1] = { role: "assistant", content: `Error: ${msg}` };
          return next;
        });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (data === "[DONE]") break;
          try {
            const chunk = JSON.parse(data) as { text?: string; error?: string };
            if (chunk.text) {
              setMessages(prev => {
                const next = [...prev];
                next[next.length - 1] = {
                  role: "assistant",
                  content: next[next.length - 1].content + chunk.text,
                };
                return next;
              });
            }
          } catch {
            // F085: this used to swallow malformed SSE silently, so a server-side
            // serialization fault looked identical to a short answer. Warn and
            // keep reading — one bad frame should not kill the stream.
            console.warn("[ai-chat] discarded a malformed SSE chunk:", data.slice(0, 200));
          }
        }
      }
    } catch (err) {
      // F085: an abort is us, not a failure — either the tab unmounted or a newer
      // stream superseded this one. Writing "Error: ..." into the transcript there
      // would be wrong, and on unmount it would be a write to a dead component.
      if (controller.signal.aborted) return;
      setMessages(prev => {
        const next = [...prev];
        next[next.length - 1] = {
          role: "assistant",
          content: `Error: ${err instanceof Error ? err.message : "Stream failed"}`,
        };
        return next;
      });
    } finally {
      // Only the stream that is still the current one may clear the flag; a
      // superseded stream clearing it would unlock the composer mid-generation.
      if (streamAbort.current === controller) {
        streamAbort.current = null;
        if (!controller.signal.aborted) setStreaming(false);
      }
    }
  }

  async function sendMessage() {
    if (!input.trim() || streaming) return;
    const userMsg: ChatMessage = { role: "user", content: input.trim() };
    const newMessages = [...messages, userMsg];
    setMessages(newMessages);
    setInput("");
    await streamChat(newMessages);
  }

  return (
    <div className="flex max-w-[760px] flex-col gap-6">
      <h3 className="m-0 text-fs-panel font-normal">AI analysis</h3>

      <div className="flex flex-col gap-4 min-h-[80px]">
        {messages.length === 0 && streaming && (
          <div className="flex items-center gap-2 text-fs-label text-text-4">
            <Loader2 className="h-4 w-4 animate-spin" />
            Analyzing run…
          </div>
        )}
        {messages.map((msg, i) => (
          <div key={i} className={msg.role === "user" ? "flex justify-end" : ""}>
            {msg.role === "user" ? (
              <div className="max-w-[85%] rounded-control bg-surface-3 text-text-1 px-3 py-2 text-fs-label">
                {msg.content}
              </div>
            ) : (
              <div className="text-fs-body leading-[1.5] text-text-2 prose prose-sm dark:prose-invert max-w-none">
                <ReactMarkdown>{msg.content}</ReactMarkdown>
                {i === messages.length - 1 && streaming && (
                  <span className="inline-block w-1 h-4 bg-text-1 ml-0.5 animate-pulse align-middle" />
                )}
              </div>
            )}
          </div>
        ))}
        <div ref={chatEndRef} />
      </div>

      <div className="flex items-center gap-2 pt-2 border-t border-line-2">
        <input
          className="flex-1 rounded-control border border-line-3 bg-transparent px-3 py-1.5 text-fs-label text-text-1 placeholder:text-text-4 focus:outline-none focus:ring-2 focus:ring-ring"
          placeholder="Ask a follow-up question…"
          value={input}
          disabled={streaming}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void sendMessage(); } }}
        />
        <button
          type="button"
          aria-label="Send"
          onClick={() => void sendMessage()}
          disabled={streaming || !input.trim()}
          className="flex h-9 w-9 items-center justify-center rounded-control bg-chalk text-bg-page disabled:opacity-60"
        >
          {streaming ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
        </button>
      </div>

      <div className="flex">
        <button
          type="button"
          onClick={regenerate}
          disabled={streaming}
          className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2 disabled:opacity-60"
        >
          Regenerate
        </button>
      </div>
    </div>
  );
}

// ── AiAnalysisTab (main) ──────────────────────────────────────────────────────

export function AiAnalysisTab({ runId }: AiAnalysisTabProps) {
  const [summary, setSummary] = React.useState<RunAiSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = React.useState(false);
  const [summaryError, setSummaryError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setSummaryLoading(true);
    setSummaryError(null);
    fetch(`/api/runs/${runId}/ai-summary`, { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error((body as { error?: { message?: string } })?.error?.message ?? r.statusText);
        }
        return r.json() as Promise<RunAiSummary>;
      })
      .then((s) => {
        setSummary(s);
      })
      .catch((err) => {
        setSummaryError(err instanceof Error ? err.message : "Failed to load AI summary");
      })
      .finally(() => setSummaryLoading(false));
  }, [runId]);

  if (summaryError) {
    return (
      <div className="py-4">
        <p className="text-fs-label text-status-fail-text">{summaryError}</p>
      </div>
    );
  }

  if (!summary && summaryLoading) {
    return (
      <div className="space-y-4 py-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (!summary) return null;

  return (
    <div className="flex flex-col gap-8 pt-12">
      {/* v3 (RUNDET-01) — AI-generated disclaimer, always first. */}
      <div className="flex max-w-[760px] items-baseline gap-3 rounded-panel border border-dashed border-line-4 px-5 py-4">
        <span className="whitespace-nowrap rounded-control bg-status-fail-bg px-2 py-[3px] text-fs-caption font-medium text-status-fail-text">
          AI-generated
        </span>
        <span className="text-fs-label text-text-3">
          Written by a language model from this run&apos;s data. Not evidence, does not affect the
          verdict.
        </span>
      </div>

      {/* 0 — F140: unverified-cap warning, above everything that shows a cap number */}
      {isCapUnverified(summary) && <UnverifiedCapBanner summary={summary} />}

      {/* 1 — Scenario Overview */}
      <ScenarioOverview summary={summary} />

      {/* 2 — Fleet Power Timeline */}
      {summary.fleet_timeline.length > 0 && <FleetChart summary={summary} />}

      {/* 2b — Per-window violation table (dynamic site-limit runs only) */}
      {summary.window_violations && summary.window_violations.length > 0 && (
        <WindowViolationTable violations={summary.window_violations} capUnverified={isCapUnverified(summary)} />
      )}

      {/* 3 — Phase Timing */}
      <PhaseTimingSection summary={summary} />

      {/* 4 — CSMS Response + Per-VCN Compliance (side by side on wide screens) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <CsmsResponseSection summary={summary} />
        <PerVcnComplianceSection summary={summary} />
      </div>

      {/* 5 — Setpoint Distribution */}
      <SetpointChart summary={summary} />

      {/* 6 — AI Analysis + Chat */}
      <AiChatBox runId={runId} summary={summary} />
    </div>
  );
}
