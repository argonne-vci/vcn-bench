// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CompareScorecard - v3 Compare "Metrics" section: a single grouped grid
 * table (no accordion) with a "Hide metrics neither run measured" switch and
 * per-metric delta text, drawn to `Runs v3.dc.html:118-131`.
 *
 * Reuses CATEGORY_LABELS, METRIC_LABELS, CATEGORY_METRIC_MAP, formatMetricValue
 * from scorecard-categories.tsx. Uses computeDelta, METRIC_METADATA from
 * compare-builders.ts. Colour comes from `runColor(selectionOrder.indexOf(run.id)
 * % 4)` when the optional `selectionOrder` prop is supplied (PD-50-18), the
 * same rule `compare-overlay-chart.tsx` applies — column order still follows
 * the baseline (D-05), only colour follows selection order.
 *
 * Plan 50-05 (Phase 50 / Table-Heavy Screens & Scenario Detail). Supersedes
 * the Plan 14-06 accordion + inline chip version.
 */
import React from "react";
import { Switch } from "@/components/ui/switch";
import {
  CATEGORY_LABELS,
  METRIC_LABELS,
  CATEGORY_METRIC_MAP,
  formatMetricValue,
} from "@/components/run/scorecard-categories";
import {
  computeDelta,
  METRIC_METADATA,
  type MetricMetadata,
} from "@/lib/compare-builders";
import { runColor } from "@/lib/chart-theme";
import { useViewportWidth, PHONE_BELOW } from "@/hooks/useViewportWidth";
import type { Run } from "@shared/schema";

// ── Props ─────────────────────────────────────────────────────────────────────

export interface CompareScorecardProps {
  runs: Run[];
  baselineId: string;
  normalized: boolean;
  /**
   * Run id order from the page's selection flow. When present, a run's header
   * swatch colour is `runColor(selectionOrder.indexOf(run.id) % 4)` — never
   * its position in `runs` or in the baseline-first column order, both of
   * which reorder on a baseline change (PD-50-18). Optional so existing
   * callers that have not been updated yet keep working.
   */
  selectionOrder?: string[];
}

// Track which metricKeys we've already warned about (dev only, once per session).
const warnedMissingMeta = new Set<string>();

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Colour-ramp index for a run: selectionOrder position, else its runs-array position. */
function colorIndexForRun(runId: string, runs: Run[], selectionOrder?: string[]): number {
  if (selectionOrder) {
    const idx = selectionOrder.indexOf(runId);
    if (idx >= 0) return idx % 4;
  }
  const fallback = runs.findIndex((r) => r.id === runId);
  return (fallback >= 0 ? fallback : 0) % 4;
}

/**
 * Safely walk run.metricsJson.categories[categoryKey][metricKey].
 * Returns undefined if any level is absent.
 */
function getMetricValue(run: Run, categoryKey: string, metricKey: string): number | null | undefined {
  const metrics = run.metricsJson as Record<string, unknown> | null;
  if (!metrics) return undefined;
  const cats = metrics.categories as Record<string, Record<string, unknown>> | undefined;
  if (!cats) return undefined;
  const cat = cats[categoryKey];
  if (!cat) return undefined;
  const val = cat[metricKey];
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (typeof val === "number") return val;
  return undefined;
}

/** Per-run display value: normalized by the run's OWN vcnCount when normalized
 *  is true and the metric is marked normalizable (D-16/D-17). */
function displayValueFor(
  run: Run,
  rawValue: number | null | undefined,
  meta: MetricMetadata | undefined,
  normalized: boolean,
): number | null | undefined {
  if (normalized && meta?.normalizable && typeof rawValue === "number" && run.vcnCount > 0) {
    return rawValue / run.vcnCount;
  }
  return rawValue;
}

/**
 * Delta text for a non-baseline cell. "+1.5 pts, better" / "-12.0 ms, worse"
 * for a real delta; "No change vs baseline" for a neutral verdict (delta
 * within tolerance, or exact_zero both-zero). Percent units render as "pts"
 * to match the reference's own convention; every other unit is rendered
 * literally.
 */
export function formatDeltaText(
  delta: number,
  verdict: "improvement" | "regression" | "neutral",
  unit: string,
): string {
  if (verdict === "neutral") return "No change vs baseline";
  const sign = delta > 0 ? "+" : "";
  const magnitude = unit === "%" ? `${sign}${delta.toFixed(1)} pts` : `${sign}${delta.toFixed(1)} ${unit}`;
  const suffix = verdict === "improvement" ? "better" : "worse";
  return `${magnitude}, ${suffix}`;
}

/** text-status-pass / text-status-fail-text / text-text-4 per verdict. */
function deltaColorClass(verdict: "improvement" | "regression" | "neutral"): string {
  if (verdict === "improvement") return "text-status-pass";
  if (verdict === "regression") return "text-status-fail-text";
  return "text-text-4";
}

/** True when every run in `runsInOrder` has no raw value for this metric. */
function isHiddenMetric(runsInOrder: Run[], catKey: string, metricKey: string): boolean {
  return runsInOrder.every((run) => getMetricValue(run, catKey, metricKey) == null);
}

/**
 * The value + delta content for one run's cell of one metric row — shared by
 * the wide grid-column layout and the phone stacked-card layout (PD-50-29 /
 * C40) so the two never drift on formatting or delta logic.
 */
function renderRunValueBlock(
  run: Run,
  idx: number,
  catKey: string,
  metricKey: string,
  meta: MetricMetadata | undefined,
  baselineDisplayValue: number | null | undefined,
  normalized: boolean,
): React.ReactNode {
  const rawValue = getMetricValue(run, catKey, metricKey);
  const displayValue = displayValueFor(run, rawValue, meta, normalized);

  if (displayValue == null) {
    return <span className="text-fs-label text-text-4">Not measured</span>;
  }

  const formatted = formatMetricValue(metricKey, displayValue);

  if (idx === 0) {
    return <span className="text-fs-body">{formatted}</span>;
  }

  if (baselineDisplayValue == null) {
    return (
      <>
        <span className="text-fs-body">{formatted}</span>
        <span className="text-fs-caption tabular-nums text-text-4">Baseline not measured</span>
      </>
    );
  }

  if (!meta) {
    if (import.meta.env.DEV && !warnedMissingMeta.has(metricKey)) {
      warnedMissingMeta.add(metricKey);
      console.warn(`[CompareScorecard] missing METRIC_METADATA for ${metricKey}`);
    }
    return <span className="text-fs-body">{formatted}</span>;
  }

  const deltaResult = computeDelta(baselineDisplayValue, displayValue, meta);
  const deltaText = formatDeltaText(deltaResult.delta, deltaResult.verdict, meta.unit);

  return (
    <>
      <span className="text-fs-body">{formatted}</span>
      <span className={`text-fs-caption tabular-nums ${deltaColorClass(deltaResult.verdict)}`}>{deltaText}</span>
    </>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

export function CompareScorecard({ runs, baselineId, normalized, selectionOrder }: CompareScorecardProps) {
  const [hideUnmeasured, setHideUnmeasured] = React.useState(true);
  const viewportWidth = useViewportWidth();
  const isStacked = viewportWidth < PHONE_BELOW;

  // Baseline first, then others in original order (D-05) — column order is
  // independent of colour, which follows selectionOrder (PD-50-18).
  const baseline = runs.find((r) => r.id === baselineId);
  const others = runs.filter((r) => r.id !== baselineId);
  const runsInOrder = baseline ? [baseline, ...others] : runs;

  const gridStyle: React.CSSProperties = {
    gridTemplateColumns: `minmax(0,1.3fr) repeat(${Math.max(1, runsInOrder.length)}, minmax(0,1fr))`,
  };

  // Count every metric (across all 6 categories) that no run measured, for
  // the hidden-note text — computed independently of the switch's own state.
  let hiddenCount = 0;
  for (const catKey of Object.keys(CATEGORY_LABELS)) {
    for (const metricKey of CATEGORY_METRIC_MAP[catKey] ?? []) {
      if (isHiddenMetric(runsInOrder, catKey, metricKey)) hiddenCount++;
    }
  }

  // PD-50-21: "neither run" reads naturally for exactly 2 runs; "no run" for 3-4.
  const noneWord = runsInOrder.length === 2 ? "neither run" : "no run";
  const switchLabel = `Hide metrics ${noneWord} measured`;
  const hiddenNote = hideUnmeasured
    ? `${hiddenCount} metrics hidden: ${noneWord} measured them`
    : "Showing all metrics";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="m-0 text-fs-section font-normal">Metrics</h2>
        <span className="text-fs-label text-text-4">{hiddenNote}</span>
        <label className="ml-auto flex cursor-pointer items-center gap-2.5 text-fs-label">
          <Switch
            checked={hideUnmeasured}
            onCheckedChange={setHideUnmeasured}
            aria-label={switchLabel}
          />
          {switchLabel}
        </label>
      </div>

      <div className="overflow-hidden rounded-panel border border-line-2">
        {!isStacked && (
          <div
            className="grid gap-4 bg-surface-2 px-5 py-3 text-fs-caption text-text-4"
            style={gridStyle}
          >
            <span>Metric</span>
            {runsInOrder.map((run, idx) => (
              <span key={run.id} className="flex items-center gap-2">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-sm"
                  style={{ background: runColor(colorIndexForRun(run.id, runs, selectionOrder)) }}
                />
                <span className="font-mono">{run.id.slice(0, 8)}</span>
                {idx === 0 ? ", baseline" : null}
              </span>
            ))}
          </div>
        )}

        {Object.entries(CATEGORY_LABELS).map(([catKey, catLabel]) => {
          const allMetrics = CATEGORY_METRIC_MAP[catKey] ?? [];
          const visibleMetrics = hideUnmeasured
            ? allMetrics.filter((m) => !isHiddenMetric(runsInOrder, catKey, m))
            : allMetrics;

          if (visibleMetrics.length === 0) return null;

          return (
            <div key={catKey}>
              <div className="border-t border-line-2 px-5 pb-2 pt-4 text-fs-body">{catLabel}</div>
              {visibleMetrics.map((metricKey) => {
                const meta = METRIC_METADATA[metricKey];
                const rawBaselineValue = getMetricValue(runsInOrder[0], catKey, metricKey);
                const baselineDisplayValue = displayValueFor(runsInOrder[0], rawBaselineValue, meta, normalized);
                const metricLabel = METRIC_LABELS[metricKey] ?? metricKey;

                // Phone: one card per metric, every run's value/delta stacked
                // beneath its own labelled row (T2/T4/T5, C40) — a 5-column
                // grid (label + up to 4 runs) is unreadable at 390px.
                if (isStacked) {
                  return (
                    <div key={metricKey} className="flex flex-col gap-2 border-t border-line-1 px-5 py-3">
                      <span className="text-fs-label text-text-2">{metricLabel}</span>
                      {runsInOrder.map((run, idx) => (
                        <div key={run.id} className="flex items-baseline justify-between gap-3">
                          <span className="flex min-w-0 items-center gap-2 text-fs-caption text-text-4">
                            <span
                              className="inline-block h-2 w-2 flex-none rounded-sm"
                              style={{ background: runColor(colorIndexForRun(run.id, runs, selectionOrder)) }}
                            />
                            <span className="truncate font-mono">
                              {run.id.slice(0, 8)}
                              {idx === 0 ? ", baseline" : null}
                            </span>
                          </span>
                          <span className="flex flex-none flex-col items-end gap-0.5">
                            {renderRunValueBlock(run, idx, catKey, metricKey, meta, baselineDisplayValue, normalized)}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                }

                return (
                  <div
                    key={metricKey}
                    className="grid items-baseline gap-4 border-t border-line-1 px-5 py-2.5"
                    style={gridStyle}
                  >
                    <span className="text-fs-label text-text-2">{metricLabel}</span>
                    {runsInOrder.map((run, idx) => (
                      <div key={run.id} className="flex min-w-0 flex-col gap-0.5">
                        {renderRunValueBlock(run, idx, catKey, metricKey, meta, baselineDisplayValue, normalized)}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
