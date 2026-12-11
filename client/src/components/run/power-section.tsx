// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The Run Detail "Power" section (RUNDET-01): tab row, legend, and per-tab
 * chart bodies. Markup port of `Run Detail v8.dc.html:76-121`.
 *
 * Fetches `/api/runs/:id/chart-data` eagerly on mount for a completed/failed
 * run — no click-to-load gate (PD-02, `.planning/STATE.md` "Planner judgment
 * calls — 2026-11-04 — Phase 49"). This supersedes the old click-gated power
 * curves component retired by Plan 49-07, which wires this component into
 * `run-detail.tsx` in its place.
 *
 * Fleet tab body (FleetLimitChart) lands in this task; the Over-limit lane and
 * breach table (Plan 49-03 Task 2) and the Tracking-error tab (Task 3) extend
 * this same file. Plan 49-07 Task 3 adds a third "Per-VCN power" tab, eagerly
 * fetching `/chart-data/per-vcn?maxVcns=5` alongside `/chart-data` (same
 * active-run rule) — the toggle's own label needs the top-5 energy share even
 * when the tab is not selected, so the stack is built unconditionally, not
 * lazily on first click.
 */
import React from "react";
import { Info } from "lucide-react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";
import { MissingValue } from "@/components/run/field";
import { Tooltip as UiTooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CHART_COLORS } from "@/lib/chart-theme";
import { mergeFleetSeries, breachPeriods, trackingDeviation } from "@/lib/power-analysis";
import { FleetLimitChart, OverLimitLane, BreachTable } from "@/components/run/fleet-limit-chart";
import { TrackingErrorChart } from "@/components/run/tracking-error-chart";
import { PerVcnPowerChart, buildVcnStack, type PerVcnChartData } from "@/components/run/per-vcn-power-chart";
import type { PowerChartPoint } from "@/lib/chart-builders";

/** Response shape of GET /api/runs/:id/chart-data. */
interface ChartDataResponse {
  physics: PowerChartPoint[];
  meter: PowerChartPoint[];
  physicsSampleCount: number;
  meterSampleCount: number;
  rawEventCount: number;
  truncated: boolean;
}

type PowerTab = "fleet" | "tracking" | "per-vcn";

export interface PowerSectionProps {
  runId: string;
  isActiveRun: boolean;
  /**
   * True only for "completed" / "failed" runs — the two statuses the
   * `/chart-data` endpoints actually serve (`server/routes.ts`). A cancelled
   * run is not "active" but still 409s there, so gating the fetch on
   * `isActiveRun` alone fired a doomed request (and a console error, G19) on
   * every cancelled-run page load. Defaults to `!isActiveRun` so existing
   * callers that never pass it keep today's behaviour.
   */
  chartDataAvailable?: boolean;
  peakPowerKw: number | null;
  trackingErrorKw: number | null;
  trackingLabel: "Avg" | "RMS";
  /**
   * Bumped by the page's "Show on chart" button to request a pin of the
   * largest breach's peak. Undefined and 0 are both no-ops (0 is the page's
   * initial value, never an intentional request).
   */
  pinRequest?: number;
  /** Total VCNs enrolled in the run. */
  runVcnCount?: number;
  /** VCN id -> EV model name, for the Per-VCN tab's side list. */
  vcnModelMap?: Record<string, string>;
  /** Resolves a raw vcnId to its friendly `vcn_<index>` label; falls back to the raw id. */
  vcnLabel?: (id: string) => string;
}

const TOGGLE_ITEM_CLASSNAME =
  "flex h-auto flex-col items-start gap-1.5 rounded-none border-0 border-b-2 border-r " +
  "border-b-transparent border-r-line-2 bg-transparent px-[clamp(16px,1.7vw,24px)] pb-4 " +
  "pt-[18px] text-left text-text-4 data-[state=on]:border-b-text-1 " +
  "data-[state=on]:bg-surface-3 data-[state=on]:text-text-1";

/** Fleet legend entries. `id` is the Line's dataKey — present only for the three toggleable lines. */
const FLEET_LEGEND = [
  { id: "limit", label: "Limit", color: CHART_COLORS.limit, dashed: true },
  { id: "metered", label: "Metered (OCPP, what the CSMS saw)", color: CHART_COLORS.primary, dashed: false },
  { id: "actual", label: "Actual (physics model, what vehicles drew)", color: CHART_COLORS.secondary, dashed: false },
  { id: undefined, label: "Over limit", color: CHART_COLORS.overLimit, dashed: false, heightPx: 10 },
] as const;

/** Condensed explainer for the "Limit" legend entry, since it is not the declared site limit. */
const LIMIT_INFO_TEXT =
  "Sum of each vehicle's own current limit, not the declared site limit. " +
  "Rises and falls as vehicles join or leave and as the control system adjusts individual limits.";

const TRACKING_LEGEND = [
  { label: "Over the limit", heightPx: 10, color: CHART_COLORS.overLimit },
  { label: "Under the limit", heightPx: 10, color: CHART_COLORS.under },
] as const;

function PowerSectionImpl({
  runId, isActiveRun, chartDataAvailable, peakPowerKw, trackingErrorKw, trackingLabel, pinRequest,
  runVcnCount = 0, vcnModelMap, vcnLabel,
}: PowerSectionProps) {
  const canLoadChartData = chartDataAvailable ?? !isActiveRun;
  const [physics, setPhysics] = React.useState<PowerChartPoint[]>([]);
  const [meter, setMeter] = React.useState<PowerChartPoint[]>([]);
  const [truncated, setTruncated] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [perVcnData, setPerVcnData] = React.useState<PerVcnChartData | null>(null);
  const [perVcnLoading, setPerVcnLoading] = React.useState(false);
  const [perVcnError, setPerVcnError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<PowerTab>("fleet");
  const [pinnedT, setPinnedT] = React.useState<number | null>(null);
  const [pendingPin, setPendingPin] = React.useState(false);

  // Click-to-toggle legend state (RUNDET-01 follow-up) — same pattern as
  // all-vcns-power-chart.tsx. Fleet chart toggles its 3 line keys
  // ("limit"/"metered"/"actual"); Per-VCN chart toggles raw vcnIds.
  const [hiddenFleetIds, setHiddenFleetIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const toggleFleetId = React.useCallback((id: string) => {
    setHiddenFleetIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const [hiddenVcnIds, setHiddenVcnIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const toggleVcnId = React.useCallback((id: string) => {
    setHiddenVcnIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (!canLoadChartData) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetch(`/api/runs/${runId}/chart-data`, { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const msg = (body as { error?: { message?: string } })?.error?.message ?? res.statusText;
          throw new Error(msg);
        }
        return res.json() as Promise<ChartDataResponse>;
      })
      .then((data) => {
        if (cancelled) return;
        setPhysics(data.physics);
        setMeter(data.meter);
        setTruncated(data.truncated);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load chart data");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [runId, canLoadChartData]);

  // Eager, same active-run rule as the fleet fetch above — the toggle's own
  // label (`Top N: pct%`) needs this before the Per-VCN tab is ever clicked.
  React.useEffect(() => {
    if (!canLoadChartData) return undefined;
    let cancelled = false;
    setPerVcnLoading(true);
    setPerVcnError(null);

    // maxVcns=50 is the backend's own ceiling (server/routes.ts) — fetch the
    // full cohort up to that cap instead of slicing to a hardcoded 5.
    fetch(`/api/runs/${runId}/chart-data/per-vcn?maxPoints=3000&maxVcns=50`, { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const msg = (body as { error?: { message?: string } })?.error?.message ?? res.statusText;
          throw new Error(msg);
        }
        return res.json() as Promise<PerVcnChartData>;
      })
      .then((data) => {
        if (cancelled) return;
        setPerVcnData(data);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPerVcnError(err instanceof Error ? err.message : "Failed to load per-VCN chart data");
      })
      .finally(() => {
        if (!cancelled) setPerVcnLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [runId, canLoadChartData]);

  const samples = React.useMemo(() => mergeFleetSeries(physics, meter), [physics, meter]);
  const periods = React.useMemo(() => breachPeriods(samples), [samples]);
  const points = React.useMemo(() => trackingDeviation(samples), [samples]);
  const stack = React.useMemo(
    () => buildVcnStack(perVcnData, samples, runVcnCount),
    [perVcnData, samples, runVcnCount],
  );

  // "Show on chart" bumps pinRequest — switch to the Fleet tab and arm a
  // pending pin. 0 is the page's initial value, never an intentional request.
  React.useEffect(() => {
    if (!pinRequest) return;
    setTab("fleet");
    setPendingPin(true);
  }, [pinRequest]);

  // The pin lands once loading settles (data arrived, or the fetch failed) —
  // this is what makes a request fired before the fetch resolves still land.
  React.useEffect(() => {
    if (!pendingPin || loading) return;
    setPinnedT(periods[0]?.peakT ?? null);
    setPendingPin(false);
  }, [pendingPin, loading, periods]);

  function selectTab(value: string) {
    if (!value) return;
    setTab(value as PowerTab);
    setPinnedT(null);
  }

  return (
    <div className="overflow-hidden rounded-panel border border-line-2 bg-chart-well">
      <ToggleGroup
        type="single"
        value={tab}
        onValueChange={selectTab}
        className="grid grid-cols-1 border-b border-line-2 sm:auto-cols-fr sm:grid-flow-col"
      >
        <ToggleGroupItem value="fleet" className={TOGGLE_ITEM_CLASSNAME}>
          <span className="text-fs-label">Fleet power vs limit</span>
          <span className="text-fs-title">
            {peakPowerKw != null ? `Peak ${peakPowerKw.toFixed(1)} kW` : <MissingValue />}
          </span>
        </ToggleGroupItem>
        <ToggleGroupItem value="tracking" className={TOGGLE_ITEM_CLASSNAME}>
          <span className="text-fs-label">Tracking error</span>
          <span className="text-fs-title">
            {trackingErrorKw != null ? `${trackingLabel} ${trackingErrorKw.toFixed(2)} kW` : <MissingValue />}
          </span>
        </ToggleGroupItem>
        <ToggleGroupItem value="per-vcn" className={TOGGLE_ITEM_CLASSNAME}>
          <span className="text-fs-label">Per-VCN power</span>
          <span className="text-fs-title">{`Top ${stack.top.length}: ${stack.topSharePct}%`}</span>
        </ToggleGroupItem>
      </ToggleGroup>

      {!canLoadChartData ? (
        <p className="p-6 text-fs-label text-text-4">Available after the run completes.</p>
      ) : tab === "per-vcn" ? (
        <div className="flex flex-col gap-4 px-[clamp(12px,1.7vw,24px)] pb-8 pt-6">
          <p className="text-fs-label text-text-3">
            {stack.top.length === perVcnData?.totalVcns
              ? `All ${stack.top.length} VCNs by energy, stacked. Click a row to hide it.`
              : `The ${stack.top.length} largest of ${perVcnData?.totalVcns ?? runVcnCount} VCNs by energy, stacked. Click a row to hide it.`}
          </p>
          <PerVcnPowerChart
            data={perVcnData}
            loading={perVcnLoading}
            error={perVcnError}
            fleetSamples={samples}
            runVcnCount={runVcnCount}
            vcnModelMap={vcnModelMap}
            vcnLabel={vcnLabel}
            hiddenIds={hiddenVcnIds}
            onToggle={toggleVcnId}
          />
          <div className="h-6" />
        </div>
      ) : (
        <div className="flex flex-col gap-4 px-[clamp(12px,1.7vw,24px)] pb-8 pt-6">
          {loading ? (
            <ChartSkeleton height={320} />
          ) : error ? (
            <p className="text-fs-label text-status-fail-text">{error}</p>
          ) : samples.length === 0 ? (
            <p className="text-fs-label text-text-4">No power samples were recorded for this run.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-6 text-fs-label text-text-3">
                {tab === "fleet"
                  ? FLEET_LEGEND.map((item) =>
                      item.id ? (
                        <React.Fragment key={item.label}>
                          <button
                            type="button"
                            aria-pressed={!hiddenFleetIds.has(item.id)}
                            aria-label={`Toggle ${item.label} line`}
                            onClick={() => toggleFleetId(item.id)}
                            className={`flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-sm transition-colors duration-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                              hiddenFleetIds.has(item.id) ? "text-text-4" : "text-text-3 hover:text-text-1"
                            }`}
                          >
                            {item.dashed ? (
                              <span
                                aria-hidden="true"
                                className="inline-block w-[18px]"
                                style={{
                                  borderTopWidth: 2,
                                  borderTopStyle: "dashed",
                                  borderTopColor: item.color,
                                  opacity: hiddenFleetIds.has(item.id) ? 0.35 : 1,
                                }}
                              />
                            ) : (
                              <span
                                aria-hidden="true"
                                className="inline-block h-[3px] w-[18px] rounded-sm"
                                style={{ background: item.color, opacity: hiddenFleetIds.has(item.id) ? 0.35 : 1 }}
                              />
                            )}
                            {item.label}
                          </button>
                          {item.id === "limit" && (
                            <UiTooltip>
                              <TooltipTrigger asChild>
                                <Info
                                  className="-ml-4 h-3.5 w-3.5 shrink-0 cursor-help text-text-4 hover:text-text-1"
                                  data-testid="limit-info-icon"
                                />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-64 text-xs leading-relaxed">
                                {LIMIT_INFO_TEXT}
                              </TooltipContent>
                            </UiTooltip>
                          )}
                        </React.Fragment>
                      ) : (
                        <span key={item.label} className="flex items-center gap-2 whitespace-nowrap">
                          <span
                            className="inline-block w-[18px] rounded-sm"
                            style={{ height: item.heightPx, background: item.color }}
                          />
                          {item.label}
                        </span>
                      ),
                    )
                  : TRACKING_LEGEND.map((item) => (
                      <span key={item.label} className="flex items-center gap-2 whitespace-nowrap">
                        <span
                          className="inline-block w-[18px] rounded-sm"
                          style={{ height: item.heightPx, background: item.color }}
                        />
                        {item.label}
                      </span>
                    ))}
                {truncated && (
                  <span className="ml-auto text-text-4">
                    Charts show the first 50,000 events. Metrics use all of them.
                  </span>
                )}
              </div>

              {tab === "fleet" ? (
                <>
                  <FleetLimitChart
                    samples={samples}
                    pinnedT={pinnedT}
                    onPin={setPinnedT}
                    hiddenIds={hiddenFleetIds}
                  />
                  <OverLimitLane samples={samples} />
                  <BreachTable periods={periods} pinnedT={pinnedT} onPin={setPinnedT} />
                </>
              ) : (
                <>
                  <TrackingErrorChart points={points} />
                  <div className="h-6" />
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export const PowerSection = React.memo(PowerSectionImpl);
