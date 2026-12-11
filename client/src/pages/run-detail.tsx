// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { Link, useParams, useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertTriangle, X } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { ScorecardCategories } from "@/components/run/scorecard-categories";
import { MissingValue } from "@/components/run/field";
import { RunRecord } from "@/components/run/run-record";
import { ErrorBoundary } from "@/components/error-boundary";
import type { NewScorecard, ScorecardMetric } from "@/components/run/scorecard-categories";
import { formatDuration, MISSING_DASH } from "@/lib/format";
import { MetricStatusIcon } from "@/lib/status";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { AiAnalysisTab } from "@/components/run/AiAnalysisTab";
import { PowerSection } from "@/components/run/power-section";
import { useAuditPackDownload } from "@/lib/audit-pack";
import { deriveVerdict, splitDurationParts } from "@/lib/run-verdict";
import { displayVcnId } from "@/lib/fleet-view-model";
import type { Run } from "@shared/schema";

// Scorecard types - mirrors metrics/scorecard.json output
interface Scorecard {
  overall_status: "pass" | "fail" | "n/a";
  summary: { pass: number; fail: number; "n/a": number; total: number };
  metrics: ScorecardMetric[];
}

function isNewScorecard(s: unknown): s is NewScorecard {
  return typeof s === "object" && s !== null && "categories" in s;
}

function isLegacyScorecard(s: unknown): s is Scorecard {
  return typeof s === "object" && s !== null && "overall_status" in s && "metrics" in s;
}

const METRIC_LABELS: Record<string, string> = {
  timing_fidelity: "Timing Fidelity",
  tracking_error: "Tracking Error",
  protocol_conformance: "Protocol Conformance",
  scale_capacity: "Scale Capacity",
  reproducibility: "Reproducibility",
};

/** Breadcrumb status label — PD-03 header region. */
const STATUS_LABELS: Record<string, string> = {
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  running: "Running",
  pending: "Pending",
  enrolling: "Enrolling",
};

/** One KPI-strip tile. A null `value` renders `<MissingValue />` with no unit. */
function KpiCell({ label, value, unit }: { label: string; value: string | null; unit?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 bg-bg-page px-5 py-[18px]">
      <span className="text-fs-label text-text-4">{label}</span>
      <span className="text-fs-value whitespace-nowrap">
        {value === null ? (
          <MissingValue />
        ) : (
          <>
            {value}
            {unit && <span className="text-fs-body text-text-4"> {unit}</span>}
          </>
        )}
      </span>
    </div>
  );
}

function TimingDetails({ d }: { d: Record<string, unknown> }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs text-muted-foreground font-mono">
      <span>P50: {typeof d.p50_ms === "number" ? `${d.p50_ms.toFixed(1)} ms` : MISSING_DASH}</span>
      <span>P95: {typeof d.p95_ms === "number" ? `${d.p95_ms.toFixed(1)} ms` : MISSING_DASH}</span>
      <span>Max: {typeof d.max_ms === "number" ? `${d.max_ms.toFixed(1)} ms` : MISSING_DASH}</span>
      <span>Samples: {String(d.sample_count ?? MISSING_DASH)}</span>
      <span className="col-span-2">Violations: {String(d.violations ?? 0)}</span>
    </div>
  );
}

function TrackingDetails({ d }: { d: Record<string, unknown> }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs text-muted-foreground font-mono">
      <span>RMS error: {typeof d.rms_error_kw === "number" ? `${d.rms_error_kw.toFixed(3)} kW` : MISSING_DASH}</span>
      <span>Max dev: {typeof d.max_deviation_kw === "number" ? `${d.max_deviation_kw.toFixed(3)} kW` : MISSING_DASH}</span>
      <span>Samples: {String(d.sample_count ?? MISSING_DASH)}</span>
      <span>Violations: {String(d.violation_count ?? 0)}</span>
      {typeof d.violation_duration_s === "number" && d.violation_duration_s > 0 && (
        <span className="col-span-2">Violation duration: {d.violation_duration_s.toFixed(2)} s</span>
      )}
    </div>
  );
}

function ConformanceDetails({ d }: { d: Record<string, unknown> }) {
  const perVcn = d.per_vcn as Record<string, { status: string; missing_steps?: string[]; violations?: string[] }> | undefined;
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground font-mono">
        {String(d.passed_vcns ?? MISSING_DASH)} / {String(d.total_vcns ?? MISSING_DASH)} VCNs passed
      </p>
      {perVcn && Object.entries(perVcn).filter(([, v]) => v.status === "fail").map(([vcnId, v]) => (
        <div key={vcnId} className="text-xs text-destructive font-mono">
          {vcnId}: {[...(v.missing_steps ?? []), ...(v.violations ?? [])].join(", ") || "failed"}
        </div>
      ))}
    </div>
  );
}

function MetricDetails({ metric }: { metric: ScorecardMetric }) {
  const d = metric.details;
  if (!d) return metric.reason ? <p className="text-xs text-muted-foreground">{metric.reason}</p> : null;
  if (metric.name === "timing_fidelity") return <TimingDetails d={d} />;
  if (metric.name === "tracking_error") return <TrackingDetails d={d} />;
  if (metric.name === "protocol_conformance") return <ConformanceDetails d={d} />;
  return metric.reason ? <p className="text-xs text-muted-foreground">{metric.reason}</p> : null;
}

// PerVcnChartData now lives beside its only consumer, per-vcn-power-chart.tsx.
// buildMetadataPatchBody/runToFormValue now live solely in run-record.tsx,
// which owns the Run record section's edit dialog (Plan 49-05/49-07).

export default function RunDetail() {
  const { id } = useParams<{ id: string }>();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const [tab, setTab] = React.useState("detail");
  // Bumped by "Show on chart" to ask PowerSection to pin the worst breach.
  const [pinRequest, setPinRequest] = React.useState(0);

  const queryClient = useQueryClient();
  const { download: downloadAuditPack, isBuilding: buildingAuditPack } = useAuditPackDownload(id);
  const [rescoring, setRescoring] = React.useState(false);
  const [lmsTransportBannerDismissed, setLmsTransportBannerDismissed] = React.useState(false);

  // Phase 42 plan 42-10 (D-05): the server resolves metadataEditedBy (a uuid
  // FK) to a display username — it is not a column on the Run type itself.
  const { data: run, isLoading, isError } = useQuery<Run & { metadataEditedByUsername: string | null }>({
    queryKey: ["/api/runs", id],
    queryFn: () =>
      fetch(`/api/runs/${id}`, { credentials: "include" })
        .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); }),
    enabled: !!id,
  });

  // VCN id -> EV model name, for the Power section's Per-VCN tab side list.
  // Sourced from the scorecard (metrics/score.ts resolves overrides/default
  // into one map, already keyed by VCN id) — not reconstructed from
  // evModelConfig here. Hooks must run unconditionally, so this reads
  // `run?.metricsJson` directly rather than the `scorecardRaw` const below,
  // which is only computed after the loading/error early returns.
  const vcnModelMap = React.useMemo(() => {
    const metricsJson = run?.metricsJson as NewScorecard | Scorecard | null | undefined;
    if (!metricsJson || !isNewScorecard(metricsJson) || !metricsJson.vcn_model_map) return undefined;
    return Object.fromEntries(
      Object.entries(metricsJson.vcn_model_map).map(([vcnId, name]) => [vcnId, name.replace(/_/g, " ")]),
    );
  }, [run?.metricsJson]);

  // Maps a real vcnId (vcn_<hash>) to the Scenario Builder's vcn_<index>
  // label for display only (RUNDET-01 follow-up) — same shape as Live
  // Dashboard's `cohortIndexById` (live-dashboard.tsx). `run.evModelConfig.vcnIds`
  // is persisted whenever an EV model config was set for the run
  // (server/bridge.ts); falls back to the raw id for older/non-fleet runs.
  const vcnLabel = React.useMemo(() => {
    const vcnIds = (run?.evModelConfig as { vcnIds?: string[] } | null | undefined)?.vcnIds;
    if (!Array.isArray(vcnIds) || vcnIds.length === 0) {
      return (id: string) => id;
    }
    const cohortIndexById = new Map<string, number>();
    vcnIds.forEach((vcnId, index) => cohortIndexById.set(vcnId, index));
    return (id: string) => displayVcnId(id, cohortIndexById.get(id));
  }, [run?.evModelConfig]);

  async function rescore() {
    if (!id) return;
    setRescoring(true);
    try {
      const res = await fetch(`/api/runs/${id}/rescore`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = (body as { error?: { message?: string } })?.error?.message ?? res.statusText;
        toast({ title: "Rescore failed", description: msg, variant: "destructive" });
        return;
      }
      await queryClient.invalidateQueries({ queryKey: ["/api/runs", id] });
      toast({ title: "Rescored", description: "Metrics updated." });
    } catch {
      toast({ title: "Rescore failed", description: "Unexpected error", variant: "destructive" });
    } finally {
      setRescoring(false);
    }
  }

  if (isLoading) {
    return (
      <div className="space-y-4">
        <h1 className="sr-only">Run Detail</h1>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (isError || !run) {
    return (
      <div className="space-y-4">
        <h1 className="sr-only">Run Detail</h1>
        <button
          type="button"
          aria-label="Back to run history"
          onClick={() => navigate("/runs")}
          className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2 whitespace-nowrap"
        >
          Back to runs
        </button>
        <p className="text-destructive">Run not found or failed to load.</p>
      </div>
    );
  }

  const scorecardRaw = run.metricsJson as NewScorecard | Scorecard | null;

  // Prefer score.py's RMS tracking error over broadcaster's coarse avg when available
  const scorecardTrackingMetric = scorecardRaw?.metrics?.find(m => m.name === "tracking_error");
  const rmsErrorKw = scorecardTrackingMetric?.details?.rms_error_kw as number | undefined;

  // Prefer scorecard physics energy (telemetry-integrated, full resolution) over broadcaster estimate
  const scorecardEnergyKwh = isNewScorecard(scorecardRaw)
    ? (scorecardRaw.categories.energy?.session_energy_throughput_kwh as number | undefined) ?? null
    : null;
  const displayEnergyKwh = scorecardEnergyKwh ?? run.totalEnergyKwh;

  const isActiveRun = run.status === "running" || run.status === "pending" || run.status === "enrolling";
  // Matches server/routes.ts's chart-data allow-list exactly — "cancelled" is not
  // active, but the endpoint still 409s for it, so isActiveRun alone under-gates.
  const chartDataAvailable = run.status === "completed" || run.status === "failed";

  // RUNDET-01 — verdict band + KPI strip + failure callout (PD-11).
  const verdict = deriveVerdict(scorecardRaw, {
    vcnCount: run.vcnCount,
    durationSeconds: run.durationSeconds,
    isActiveRun,
  });
  const remainingCriticalFailures = isNewScorecard(scorecardRaw) && Array.isArray(scorecardRaw.critical_failures)
    ? scorecardRaw.critical_failures.filter((cf) => cf !== verdict.firstFailReason)
    : [];
  const verdictBandClass =
    verdict.tone === "pass"
      ? "bg-status-pass text-on-status"
      : verdict.tone === "fail"
        ? "bg-status-fail text-on-status"
        : verdict.tone === "warn"
          ? "bg-status-warn text-on-status"
          : "bg-surface-3 text-text-1";
  const trackingErrorValue = rmsErrorKw ?? run.avgTrackingError;
  const durationParts = splitDurationParts(formatDuration(run.durationSeconds));

  // Reference :272 — switch to the Run detail tab, smooth-scroll to the Power
  // section, then pin the fleet chart's crosshair to the largest breach's peak.
  function showOnChart() {
    setTab("detail");
    setPinRequest((n) => n + 1);
    requestAnimationFrame(() => {
      const el = document.getElementById("power");
      if (el) {
        window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 24, behavior: "smooth" });
      }
    });
  }

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
      {/* Header row (PD-03: visible title is the page's real h1 — the app
          shell renders no heading of its own, A11Y-01 / copy-rules.shell.test.ts) */}
      <div className="flex flex-wrap items-end gap-6 pt-10 pb-8">
        <div className="flex min-w-0 flex-col gap-2.5">
          <nav aria-label="Breadcrumb" className="text-fs-label text-text-4">
            <Link href="/runs" aria-label="Back to all runs" className="text-text-4 no-underline hover:text-text-1">Runs</Link>
            {" / "}
            {STATUS_LABELS[run.status] ?? run.status}
          </nav>
          <h1 className="m-0 text-fs-title font-normal [overflow-wrap:anywhere]">{run.scenarioName}</h1>
          <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-fs-label text-text-3">
            <span>
              {run.startedAt
                ? <>
                    {new Date(run.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "medium", hour12: false })}
                    {run.completedAt && <> &ndash; {new Date(run.completedAt).toLocaleTimeString([], { timeStyle: "medium", hour12: false })}</>}
                  </>
                : "Not started"}
            </span>
            {run.label && <span>{run.label}</span>}
            <span className="font-mono text-fs-caption text-text-4">{run.id}</span>
          </div>
        </div>
        {!isActiveRun && (
          <div className="ml-auto flex flex-wrap gap-2">
            <button
              type="button"
              onClick={rescore}
              disabled={rescoring}
              className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2 disabled:opacity-60 whitespace-nowrap"
            >
              {rescoring ? "Rescoring…" : "Rescore"}
            </button>
            <button
              type="button"
              onClick={downloadAuditPack}
              disabled={buildingAuditPack}
              className="h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6] disabled:opacity-60 whitespace-nowrap"
            >
              {buildingAuditPack ? "Building…" : "Download audit pack"}
            </button>
          </div>
        )}
      </div>

      {/* Verdict band (PD-11) */}
      <div data-testid="verdict-band" className={`flex flex-col gap-2 rounded-panel px-[clamp(20px,2.8vw,40px)] py-6 ${verdictBandClass}`}>
        <span className="text-fs-verdict">{verdict.word}</span>
        <span className="text-fs-panel [text-wrap:pretty]">{verdict.line}</span>
      </div>

      {/* KPI strip */}
      <div className="mt-2 grid grid-cols-2 gap-px overflow-hidden rounded-panel border border-line-2 bg-line-2 sm:grid-cols-4">
        <KpiCell label="Total energy" value={displayEnergyKwh != null ? displayEnergyKwh.toFixed(2) : null} unit="kWh" />
        <KpiCell label="Peak power" value={run.peakPowerKw != null ? run.peakPowerKw.toFixed(1) : null} unit="kW" />
        <KpiCell
          label={rmsErrorKw != null ? "RMS tracking error" : "Avg tracking error"}
          value={trackingErrorValue != null ? trackingErrorValue.toFixed(2) : null}
          unit="kW"
        />
        <KpiCell label="Duration" value={durationParts?.value ?? null} unit={durationParts?.unit} />
      </div>

      {/* Failure callout — only renders for a failed verdict */}
      {verdict.tone === "fail" && (
        <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-4 rounded-panel border border-status-fail bg-status-fail-well px-6 py-5">
          <div className="min-w-0 flex-1">
            <div className="text-fs-label text-status-fail-text">What failed</div>
            <div className="text-fs-panel [overflow-wrap:anywhere]">
              {verdict.firstFailReason ?? `${verdict.failNames.join(", ")} failed.`}
            </div>
            {remainingCriticalFailures.length > 0 && (
              <div className="text-fs-label text-text-3">{remainingCriticalFailures.join("; ")}</div>
            )}
          </div>
          <button
            type="button"
            onClick={showOnChart}
            className="h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6] whitespace-nowrap"
          >
            Show on chart
          </button>
        </div>
      )}

      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <TabsList className="h-auto w-full justify-start gap-8 rounded-none border-b border-line-1 bg-transparent p-0 pt-10">
          <TabsTrigger
            value="detail"
            className="rounded-none border-b-2 border-transparent bg-transparent px-0 pb-3.5 text-fs-body font-normal text-text-4 shadow-none data-[state=active]:border-text-1 data-[state=active]:bg-transparent data-[state=active]:text-text-1 data-[state=active]:shadow-none"
          >
            Run detail
          </TabsTrigger>
          {!isActiveRun && (
            <TabsTrigger
              value="ai"
              className="rounded-none border-b-2 border-transparent bg-transparent px-0 pb-3.5 text-fs-body font-normal text-text-4 shadow-none data-[state=active]:border-text-1 data-[state=active]:bg-transparent data-[state=active]:text-text-1 data-[state=active]:shadow-none"
            >
              AI analysis
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="ai">
          {/* F025: the AI tab renders model-shaped data this page does not
              validate; a bad shape must not take the Run Detail tab with it. */}
          <ErrorBoundary variant="section" title="AI analysis could not be rendered">
            <AiAnalysisTab runId={id!} />
          </ErrorBoundary>
        </TabsContent>

        <TabsContent value="detail">

      {/* Metrics */}
      <section className="flex flex-col gap-5 pt-12">
        <h2 className="m-0 text-fs-section font-normal">Metrics</h2>

        {/* Phase 33 — LMS transport degraded banner */}
        {isNewScorecard(scorecardRaw) && !lmsTransportBannerDismissed && (() => {
          const interop = scorecardRaw.categories.interoperability;
          const degraded = interop?.scp_dispatch_degraded as boolean | undefined;
          const spreadS = interop?.scp_dispatch_spread_s as number | undefined;
          if (!degraded || spreadS === undefined) return null;
          return (
            <div className="flex items-start gap-3 rounded-panel border border-line-2 bg-surface-2 p-3">
              <AlertTriangle className="h-4 w-4 text-status-warn shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="text-fs-label font-medium text-status-warn">LMS transport degraded</p>
                <p className="mt-0.5 text-fs-caption text-text-3">
                  SetChargingProfile commands took up to {spreadS.toFixed(1)}s to reach all VCNs (expected &lt;1s).
                  Curtailment step shape reflects delivery stagger, not algorithm failure.
                  See Interoperability for protocol error details.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLmsTransportBannerDismissed(true)}
                aria-label="Dismiss LMS transport banner"
                className="shrink-0 text-text-4 hover:text-text-1 transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          );
        })()}

        {!scorecardRaw ? (
          <p className="text-fs-label text-text-4">No scorecard for this run.</p>
        ) : isNewScorecard(scorecardRaw) ? (
          // F025: `isNewScorecard` only duck-checks that `categories` exists,
          // then ScorecardCategories dereferences `scorecard.summary.pass`. A
          // stored metricsJson with `categories` but a different `summary`
          // shape throws — and that used to take the whole page down.
          <ErrorBoundary variant="section" title="The scorecard could not be rendered">
            <ScorecardCategories scorecard={scorecardRaw} />
          </ErrorBoundary>
        ) : isLegacyScorecard(scorecardRaw) ? (
          <div className="overflow-hidden rounded-panel border border-line-2">
            {scorecardRaw.metrics.map(metric => (
              <div key={metric.name} className="flex items-start gap-3 border-t border-line-1 px-4 py-3 first:border-t-0">
                <MetricStatusIcon status={metric.status} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-fs-body">
                      {METRIC_LABELS[metric.name] ?? metric.name}
                    </span>
                    {metric.value != null && metric.threshold != null && (
                      <span className="text-fs-label text-text-4 font-mono">
                        {metric.value.toFixed(2)} {metric.unit ?? ""} / {metric.threshold.toFixed(2)} {metric.unit ?? ""} threshold
                      </span>
                    )}
                    {metric.status === "n/a" && (
                      <span className="rounded-control bg-surface-3 px-2 py-0.5 text-fs-caption text-text-3">n/a</span>
                    )}
                  </div>
                  <div className="mt-1">
                    <MetricDetails metric={metric} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {/* Power (RUNDET-01) — eager-loading PowerSection, no click-to-load gate (PD-02). */}
      <section id="power" className="flex flex-col gap-5 pt-[72px]">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 className="m-0 text-fs-section font-normal">Power</h2>
          <span className="text-fs-label text-text-4">How the fleet followed the limit</span>
        </div>
        <ErrorBoundary variant="section" title="The power curves could not be rendered">
          <PowerSection
            runId={id!}
            isActiveRun={isActiveRun}
            chartDataAvailable={chartDataAvailable}
            peakPowerKw={run.peakPowerKw}
            trackingErrorKw={rmsErrorKw ?? run.avgTrackingError}
            trackingLabel={rmsErrorKw != null ? "RMS" : "Avg"}
            pinRequest={pinRequest}
            runVcnCount={run.vcnCount}
            vcnModelMap={vcnModelMap}
            vcnLabel={vcnLabel}
          />
        </ErrorBoundary>
      </section>

      {/* Run record (RUNDET-01) — System-recorded + Operator-declared panels,
          edit dialog and EV models disclosure, all owned by RunRecord
          (Plan 49-05) as of this plan. */}
      <section className="flex flex-col gap-5 pt-[72px]">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 className="m-0 text-fs-section font-normal">Run record</h2>
          <span className="text-fs-label text-text-4">What was measured, and what a person typed in</span>
        </div>
        <RunRecord run={run} />
      </section>
        </TabsContent>
      </Tabs>
    </div>
  );
}
