// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CompareHeader - v3 Compare header: back link, title, Per-VCN switch,
 * per-run baseline cards (swatch, id, Result badge, baseline control, stats),
 * the same-scenario note / scenario-mismatch warning, and the fleet-size note.
 *
 * Phase 50 Plan 04 (RUNS-02), reskinning Plan 14-06's original Compare header
 * to `Runs v3.dc.html` lines 84-99.
 */
import React from "react";
import { Link } from "wouter";
import { X } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { ResultBadge } from "@/components/run/result-badge";
import { deriveRunResult } from "@/lib/run-result";
import { MissingValue } from "@/components/missing-value";
import { formatScore, formatDuration } from "@/lib/format";
import { runColor } from "@/lib/chart-theme";
import { useViewportWidth, NARROW_BELOW } from "@/hooks/useViewportWidth";
import { cn } from "@/lib/utils";
import type { Run } from "@shared/schema";

export interface CompareHeaderProps {
  runs: Run[];
  baselineId: string;
  onBaselineChange: (id: string) => void;
  normalized: boolean;
  onNormalizedChange: (n: boolean) => void;
  scenarioMismatch: boolean;
  fleetSizeMismatch: boolean;
  fleetSizeRange?: { min: number; max: number };
  /** Run ids in URL (`?ids=`) order — stable run colour across baseline changes (PD-50-18). */
  selectionOrder: string[];
}

/** A run's colour index: its position in the URL's `?ids=` order, falling
 *  back to its position in `runs` when it is somehow absent from that order
 *  (PD-50-18 — colour never shifts when the baseline changes). */
function colorIndexForRun(run: Run, runs: Run[], selectionOrder: string[]): number {
  const idx = selectionOrder.indexOf(run.id);
  if (idx >= 0) return idx % 4;
  return runs.indexOf(run) % 4;
}

/** "Nov 10, 2:14 PM" — the Compare card "Started" stat (Runs v3.dc.html:95). */
function formatStartedAt(startedAt: string | Date): string {
  const d = new Date(startedAt);
  const monthDay = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  return `${monthDay}, ${time}`;
}

/**
 * Build a stable sessionStorage key for the scenario-mismatch dismiss state
 * (WR-02). Keyed by a sorted fingerprint of the comparison set so the
 * dismissal survives remount/StrictMode double-invoke AND is scoped to the
 * specific set of runs (a different selection re-shows the banner).
 */
function buildDismissKey(runs: Run[]): string {
  const fingerprint = runs
    .map((r) => r.scenarioId ?? "")
    .sort()
    .join("|");
  return `compare-banner-dismissed:${fingerprint}`;
}

function readDismissed(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, "1");
  } catch {
    /* sessionStorage unavailable (private mode, quota) - silently noop */
  }
}

export function CompareHeader({
  runs,
  baselineId,
  onBaselineChange,
  normalized,
  onNormalizedChange,
  scenarioMismatch,
  fleetSizeMismatch,
  fleetSizeRange,
  selectionOrder,
}: CompareHeaderProps) {
  const vw = useViewportWidth();

  // WR-02: persist dismissal in sessionStorage keyed by a stable
  // fingerprint of the comparison set so remount/StrictMode does NOT
  // re-show a banner the user already dismissed for this comparison.
  const dismissKey = React.useMemo(() => buildDismissKey(runs), [runs]);
  const [scenarioBannerDismissed, setScenarioBannerDismissed] = React.useState(
    () => readDismissed(dismissKey),
  );

  // If the comparison set changes (different fingerprint), re-derive the
  // dismissed flag from storage so a new selection isn't blocked by a
  // previously-dismissed banner from a different set.
  React.useEffect(() => {
    setScenarioBannerDismissed(readDismissed(dismissKey));
  }, [dismissKey]);

  const handleDismiss = React.useCallback(() => {
    writeDismissed(dismissKey);
    setScenarioBannerDismissed(true);
  }, [dismissKey]);

  // "Every run shares a scenario" — all runs carry the SAME non-null
  // scenarioId. All-null (legacy, no scenario recorded) is neither "shared"
  // nor a mismatch, so it renders neither note.
  const firstScenarioId = runs[0]?.scenarioId ?? null;
  const allSameScenario =
    firstScenarioId !== null && runs.every((r) => r.scenarioId === firstScenarioId);

  const gridTemplateColumns =
    vw < NARROW_BELOW ? "minmax(0,1fr)" : `repeat(${Math.min(runs.length, 4)}, minmax(0,1fr))`;

  return (
    <div>
      <div className="flex flex-col gap-2 pt-8">
        <Link
          href="/runs"
          className="h-10 self-start inline-flex items-center gap-1.5 rounded-control bg-surface-3 pl-2.5 pr-3.5 text-fs-label text-text-2 hover:bg-line-2"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            aria-hidden="true"
            className="flex-none"
          >
            <path
              d="M7.5 2.5L3 6L7.5 9.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Back to runs
        </Link>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
          <h1 className="m-0 text-fs-title font-normal">Compare {runs.length} runs</h1>

          <label htmlFor="per-vcn" className="ml-auto flex cursor-pointer items-center gap-2.5">
            <Switch id="per-vcn" checked={normalized} onCheckedChange={onNormalizedChange} />
            <span className="flex flex-col leading-tight">
              <span className="text-fs-label">Per VCN</span>
              <span className="text-fs-caption text-text-4">
                Divide kW and kWh by each run's VCN count
              </span>
            </span>
          </label>
        </div>

        {fleetSizeMismatch && !normalized && fleetSizeRange && (
          <p className="text-fs-caption text-text-4">
            Fleet sizes differ across selected runs ({fleetSizeRange.min} vs{" "}
            {fleetSizeRange.max} VCNs). Raw values are not normalized.
          </p>
        )}
      </div>

      <div className="grid gap-3 pt-6" style={{ gridTemplateColumns }}>
        {runs.map((run) => {
          const isBaseline = run.id === baselineId;
          const colorIndex = colorIndexForRun(run, runs, selectionOrder);
          const result = deriveRunResult(run);

          return (
            <div
              key={run.id}
              className={cn(
                "flex flex-col gap-3 rounded-panel border bg-surface-1 px-5 py-[18px]",
                isBaseline ? "border-line-4" : "border-line-2",
              )}
            >
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 flex-none rounded-control"
                  style={{ backgroundColor: runColor(colorIndex) }}
                />
                <Link
                  href={`/runs/${run.id}`}
                  className="font-mono text-fs-label text-text-3 hover:text-text-1 hover:underline"
                >
                  {run.id.slice(0, 8)}
                </Link>
                <ResultBadge kind={result.kind} label={result.label} />
                {isBaseline ? (
                  <span className="ml-auto rounded-control bg-chalk px-2 py-[3px] text-fs-caption text-bg-page">
                    Baseline
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ml-auto text-fs-label text-text-3 underline underline-offset-4 decoration-line-4"
                    onClick={() => onBaselineChange(run.id)}
                  >
                    Make baseline
                  </button>
                )}
              </div>

              <Link href={`/runs/${run.id}`} className="flex flex-col hover:underline">
                <span className="text-fs-panel">
                  {run.label ?? run.scenarioName ?? <MissingValue />}
                </span>
                <span className="font-mono text-fs-label text-text-4">
                  {run.scenarioName ?? <MissingValue />}
                </span>
              </Link>

              <div className="flex flex-wrap gap-x-7 gap-y-3">
                <div className="flex flex-col">
                  <span className="text-fs-caption text-text-4">Score</span>
                  <span className="text-fs-section tabular-nums">
                    {run.score == null ? <MissingValue /> : formatScore(run.score)}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-fs-caption text-text-4">VCNs</span>
                  <span className="text-fs-section tabular-nums">{run.vcnCount}</span>
                </div>
                <div className="flex flex-col">
                  <span className="text-fs-caption text-text-4">Duration</span>
                  <span className="text-fs-section tabular-nums">
                    {run.durationSeconds == null ? (
                      <MissingValue />
                    ) : (
                      formatDuration(run.durationSeconds)
                    )}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-fs-caption text-text-4">Started</span>
                  <span className="text-fs-section tabular-nums">
                    {run.startedAt ? formatStartedAt(run.startedAt) : <MissingValue />}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {scenarioMismatch && !scenarioBannerDismissed ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-panel border border-status-fail px-[18px] py-3.5 text-fs-label">
          <span>
            Comparing runs from different scenarios. Metrics may not be directly comparable.
          </span>
          <button
            type="button"
            aria-label="Dismiss scenario warning"
            className="ml-auto shrink-0 text-text-3 hover:text-text-1"
            onClick={handleDismiss}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : allSameScenario ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-panel border border-line-2 px-[18px] py-3.5 text-fs-label">
          <span>
            Same scenario: <span className="font-mono">{runs[0].scenarioName}</span>.{" "}
            Metrics are directly comparable.
          </span>
        </div>
      ) : null}
    </div>
  );
}
