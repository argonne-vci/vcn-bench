// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * RunCompare — v3 Compare page (Phase 50 Plan 04, RUNS-02).
 *
 * Parses ?ids= from URL, fetches /api/runs/compare once, then re-renders
 * sub-components on baseline / normalization / banner-dismiss state changes
 * without re-fetching (D-06, T-14-14).
 *
 * URL format: /runs/compare?ids=a,b,c (2–10 ids)
 */
import React from "react";
import { useLocation, useSearch } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import type { Run } from "@shared/schema";
import { detectScenarioMismatch } from "@/lib/compare-builders";
import { CompareHeader } from "@/components/run/compare-header";
import { CompareScorecard } from "@/components/run/compare-scorecard";
import { CompareOverlayChart } from "@/components/run/compare-overlay-chart";
import { MissingValue } from "@/components/run/field";
import { TagChip } from "@/components/run/tag-input";
import {
  diffDeclaredMetadata,
  type DeclaredDiffRow,
} from "@/lib/declared-metadata-diff";
import type { TelemetryEvent } from "@/lib/chart-builders";

// ── Types ──────────────────────────────────────────────────────────────────────

interface CompareApiResponse {
  runs: Run[];
  telemetry: Record<string, { events: TelemetryEvent[]; truncated: boolean }>;
}

// ── Page chrome helpers ──────────────────────────────────────────────────────

const PAGE_WRAPPER_CLASS = "mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1";

/** Inline left-arrow (PD-13 / A11Y-01) — never a Unicode glyph. */
function BackArrowIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="flex-none">
      <path
        d="M7.5 2.5L3 6L7.5 9.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Inline warning triangle (PD-13) — replaces lucide's AlertTriangle in this file. */
function WarningTriangleIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="mt-0.5 h-4 w-4 flex-none"
    >
      <path
        d="M8 1.5L15 14H1L8 1.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M8 6.2V9.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="8" cy="11.8" r="0.9" fill="currentColor" />
    </svg>
  );
}

/** The page's own "Back to runs" affordance for loading/error/empty states
 *  (CompareHeader's own Link only renders once the comparison has loaded). */
function BackToRunsButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="h-10 self-start inline-flex items-center gap-1.5 rounded-control bg-surface-3 pl-2.5 pr-3.5 text-fs-label text-text-2 hover:bg-line-2"
    >
      <BackArrowIcon />
      Back to runs
    </button>
  );
}

// ── Declared-metadata diff section (Plan 42-09 / RDECL-07, reskinned 50-04) ───

/**
 * The scalar declared fields summarised in the "identical" sentence's
 * parenthetical-free shared-values list (e.g. "CSMS Product AcmeCSMS,
 * Environment development"). Tags and the free-text operatorMetadata fields
 * (algorithm/ticket/operator/notes) are deliberately left out of this summary
 * — notes in particular can be long prose, which does not belong in an inline
 * sentence — but they are still covered by the per-field diff rows below when
 * they differ.
 */
const SHARED_SUMMARY_FIELDS: { key: "csmsProduct" | "csmsVersion" | "environment"; label: string }[] = [
  { key: "csmsProduct", label: "CSMS Product" },
  { key: "csmsVersion", label: "CSMS Version" },
  { key: "environment", label: "Environment" },
];

function sharedDeclaredSummary(run: Run | undefined): string[] {
  if (!run) return [];
  const out: string[] = [];
  for (const { key, label } of SHARED_SUMMARY_FIELDS) {
    const value = run[key];
    if (typeof value === "string" && value.trim()) out.push(`${label} ${value.trim()}`);
  }
  return out;
}

const DECLARED_SCALAR_FIELDS: ("label" | "csmsProduct" | "csmsVersion" | "environment")[] = [
  "label",
  "csmsProduct",
  "csmsVersion",
  "environment",
];

const DECLARED_METADATA_KEYS: ("algorithm" | "ticket" | "operator" | "notes")[] = [
  "algorithm",
  "ticket",
  "operator",
  "notes",
];

/**
 * True when this run has ANY declared field set — across all nine fields, not
 * just the three summarised in `sharedDeclaredSummary`. Drives whether the
 * box renders at all when nothing differs: two runs that both declared
 * nothing is "no declared metadata," not "identical declared metadata."
 */
function hasDeclaredMetadata(run: Run): boolean {
  if (DECLARED_SCALAR_FIELDS.some((key) => typeof run[key] === "string" && run[key]!.trim())) {
    return true;
  }
  if ((run.tags ?? []).some((tag) => typeof tag === "string" && tag.trim())) return true;
  const meta = run.operatorMetadata;
  if (meta && DECLARED_METADATA_KEYS.some((key) => typeof meta[key] === "string" && meta[key]!.trim())) {
    return true;
  }
  return false;
}

/**
 * The mockup renders Ticket in monospace and every other differing value in the
 * body face — including CSMS Version, which the run-detail card DOES set mono.
 * The mockup governs this surface (design gate D-01), so the divergence is
 * deliberate; do not "align" it without a new sign-off.
 */
const MONO_FIELDS = new Set<DeclaredDiffRow["key"]>(["ticket"]);

/**
 * Surface 4 — what, if anything, is different about what the operator CLAIMED
 * for these runs.
 *
 * This is not evidence. It sits above the scorecard, outside it, in the same
 * dashed container every declared surface uses, led by an "Operator-declared,
 * unverified" tag, so that a typed claim can never be read as explaining a
 * measured difference (T-42-39, PD-50-20). The measured comparison is the
 * Power/Metrics sections below, and the two must stay visually and textually
 * separate.
 *
 * Renders nothing at all when no run declared anything (PD-50-20 / Task 3
 * behavior) — an empty dashed box with only a tag would read as broken.
 */
function DeclaredMetadataDiff({
  runs,
  baselineId,
}: {
  runs: Run[];
  baselineId: string;
}) {
  // Not memoised on purpose: the caller rebuilds `runs` every render, so a
  // useMemo here would always miss while implying it does not. Nine fields
  // across at most ten runs is nothing.
  const rows = diffDeclaredMetadata(runs);
  const shared = rows.length === 0 ? sharedDeclaredSummary(runs[0]) : [];
  const anyDeclared = runs.some((r) => hasDeclaredMetadata(r));

  if (rows.length === 0 && !anyDeclared) return null;

  const sentence =
    rows.length === 0
      ? `Declared metadata is identical in all runs.${
          shared.length > 0 ? ` ${shared.join(", ")}.` : ""
        }`
      : `Declared metadata differs in ${rows.map((row) => row.label).join(", ")}.`;

  return (
    <section
      data-testid="declared-metadata-diff"
      aria-label="Operator-declared run metadata"
      className="mt-3 flex flex-col gap-3 rounded-panel border border-dashed border-line-4 px-[18px] py-3.5 text-fs-label"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="whitespace-nowrap rounded-control bg-status-fail-bg px-2 py-[3px] text-fs-caption text-status-fail-text">
          Operator-declared, unverified
        </span>
        <span className="text-text-2">{sentence}</span>
      </div>

      {rows.length > 0 && (
        // `auto minmax(0,1fr)` keeps the label column tight and lets the values
        // wrap inside their own track, so three or more runs reflow instead of
        // forcing the page to scroll sideways.
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-fs-label">
          {rows.map((row) => (
            <React.Fragment key={row.key}>
              <dt className="pt-0.5 text-fs-caption text-text-4">{row.label}</dt>
              <dd className="flex flex-wrap gap-x-4 gap-y-1">
                {row.values.map((cell) => {
                  const isBaseline = cell.runId === baselineId;
                  return (
                    <span
                      key={cell.runId}
                      data-baseline={isBaseline ? "true" : "false"}
                      className={isBaseline ? "font-medium text-text-1" : "text-text-3"}
                    >
                      {/* Weight and colour alone would leave a screen reader
                          with an unlabelled list of values, and colour must
                          never be the only indicator. */}
                      <span className="sr-only">
                        {`Run ${cell.runId.slice(0, 8)}${
                          isBaseline ? " (baseline)" : ""
                        }: `}
                      </span>
                      {row.key === "tags" ? (
                        cell.tags && cell.tags.length > 0 ? (
                          <span className="inline-flex flex-wrap items-center gap-1 align-middle">
                            {cell.tags.map((tag) => (
                              <TagChip key={tag}>{tag}</TagChip>
                            ))}
                          </span>
                        ) : (
                          <MissingValue />
                        )
                      ) : cell.value !== undefined ? (
                        <span
                          className={
                            [
                              MONO_FIELDS.has(row.key) ? "font-mono" : "",
                              // Notes is prose and can be multi-line; every
                              // other value is a short single-line claim.
                              row.key === "notes" ? "whitespace-pre-wrap break-words" : "",
                            ]
                              .filter(Boolean)
                              .join(" ") || undefined
                          }
                        >
                          {cell.value}
                        </span>
                      ) : (
                        <MissingValue />
                      )}
                    </span>
                  );
                })}
              </dd>
            </React.Fragment>
          ))}
        </dl>
      )}
    </section>
  );
}

// ── Page ───────────────────────────────────────────────────────────────────────

export default function RunCompare() {
  const [, navigate] = useLocation();
  // WR-03: parse ids from Wouter's reactive search string instead of reading
  // window.location.search directly, so the page re-renders when ?ids=
  // changes via navigate() and the query string is a true React dependency
  // (the useQuery queryKey below uses ids).
  const search = useSearch();
  const ids = React.useMemo(
    () =>
      new URLSearchParams(search).get("ids")
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [],
    [search],
  );

  // Local state — does NOT affect queryKey, so no re-fetch on change (T-14-14, D-06)
  const [baselineId, setBaselineId] = React.useState<string | null>(null);
  const [normalized, setNormalized] = React.useState(true); // default Per-VCN (D-15)

  // ── Out-of-range early returns ───────────────────────────────────────────────

  if (ids.length === 0 || ids.length === 1) {
    return (
      <div className={PAGE_WRAPPER_CLASS}>
        <h1 className="sr-only">Compare Runs</h1>
        <div className="flex flex-col gap-4 pt-8">
          <BackToRunsButton onClick={() => navigate("/runs")} />
          <div className="flex flex-col gap-2">
            <p className="text-fs-panel">No runs selected</p>
            <p className="text-fs-label text-text-4">
              Select 2 or more completed runs from Run History to compare them.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (ids.length > 10) {
    return (
      <div className={PAGE_WRAPPER_CLASS}>
        <h1 className="sr-only">Compare Runs</h1>
        <div className="flex flex-col gap-4 pt-8">
          <BackToRunsButton onClick={() => navigate("/runs")} />
          <p className="text-fs-label text-status-fail-text">
            Too many runs selected. Comparison supports up to 10 runs at a time.
          </p>
        </div>
      </div>
    );
  }

  return (
    <RunCompareContent
      ids={ids}
      navigate={navigate}
      normalized={normalized}
      setNormalized={setNormalized}
      baselineId={baselineId}
      setBaselineId={setBaselineId}
    />
  );
}

// ── Inner component (separated so hooks don't fire on early returns) ──────────

interface RunCompareContentProps {
  ids: string[];
  navigate: (path: string) => void;
  normalized: boolean;
  setNormalized: (n: boolean) => void;
  baselineId: string | null;
  setBaselineId: (id: string) => void;
}

function RunCompareContent({
  ids,
  navigate,
  normalized,
  setNormalized,
  baselineId,
  setBaselineId,
}: RunCompareContentProps) {
  const { data, isLoading, isError, error } = useQuery<CompareApiResponse>({
    queryKey: ["/api/runs/compare", ids],
    queryFn: () =>
      fetch(`/api/runs/compare?ids=${ids.join(",")}`, { credentials: "include" }).then(
        async (r) => {
          if (!r.ok) {
            const body = await r.json().catch(() => ({}));
            throw new Error(
              (body as { error?: { message?: string } })?.error?.message ?? r.statusText,
            );
          }
          return r.json() as Promise<CompareApiResponse>;
        },
      ),
    enabled: ids.length >= 2 && ids.length <= 10,
    staleTime: 60_000,
  });

  // Set baseline to first run on first successful load (D-03, D-06)
  React.useEffect(() => {
    if (data?.runs && data.runs.length > 0 && !baselineId) {
      setBaselineId(data.runs[0].id);
    }
  }, [data?.runs, baselineId, setBaselineId]);

  // Loading state
  if (isLoading) {
    return (
      <div className={PAGE_WRAPPER_CLASS}>
        <h1 className="sr-only">Compare Runs</h1>
        <div className="flex flex-col gap-4 pt-8">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    );
  }

  // Error state
  if (isError || !data) {
    const msg =
      error instanceof Error
        ? error.message
        : "Failed to load comparison data. Check your connection and try again.";
    return (
      <div className={PAGE_WRAPPER_CLASS}>
        <h1 className="sr-only">Compare Runs</h1>
        <div className="flex flex-col gap-4 pt-8">
          <BackToRunsButton onClick={() => navigate("/runs")} />
          <p className="text-fs-label text-status-fail-text">{msg}</p>
        </div>
      </div>
    );
  }

  const { runs, telemetry } = data;
  const effectiveBaselineId = baselineId ?? runs[0]?.id ?? "";

  // Baseline first, then the others in their original order — the SAME
  // convention CompareScorecard applies internally (D-05). Reused rather than
  // reinvented: a second baseline concept on one page is a bug waiting to
  // happen, and the declared columns must line up with the measured ones.
  const declaredBaseline = runs.find((r) => r.id === effectiveBaselineId);
  const runsInOrder = declaredBaseline
    ? [declaredBaseline, ...runs.filter((r) => r.id !== effectiveBaselineId)]
    : runs;

  // Compute scenario mismatch using detectScenarioMismatch (Pitfall #3 safe)
  const scenarioMismatch = detectScenarioMismatch(runs);

  // Fleet-size mismatch: only meaningful in Raw mode (normalized=false)
  const vcnCounts = new Set(runs.map((r) => r.vcnCount));
  const fleetSizeMismatch = !normalized && vcnCounts.size > 1;
  // WR-05: use reduce over Math.min/max(...arr) to defend against
  // argument-spread stack overflow if MAX_COMPARE_RUNS ever grows large.
  const fleetSizeRange = fleetSizeMismatch
    ? runs.reduce(
        (acc, r) => ({
          min: Math.min(acc.min, r.vcnCount),
          max: Math.max(acc.max, r.vcnCount),
        }),
        { min: Infinity, max: -Infinity },
      )
    : undefined;

  const truncatedRuns = runs.filter((r) => telemetry[r.id]?.truncated);

  return (
    <div className={PAGE_WRAPPER_CLASS}>
      {/* Header: back link, title, Per-VCN switch, baseline cards, scenario/fleet notes */}
      <CompareHeader
        runs={runs}
        baselineId={effectiveBaselineId}
        onBaselineChange={setBaselineId}
        normalized={normalized}
        onNormalizedChange={setNormalized}
        scenarioMismatch={scenarioMismatch}
        fleetSizeMismatch={fleetSizeMismatch}
        fleetSizeRange={fleetSizeRange}
        selectionOrder={ids}
      />

      {/* What the operator CLAIMED about these runs, and only where it differs.
          Above Power/Metrics and outside them — see DeclaredMetadataDiff. */}
      <DeclaredMetadataDiff runs={runsInOrder} baselineId={effectiveBaselineId} />

      {/* Per-run truncated warning banners (QUAL-01) — one per run that hit the 50k-event cap */}
      {truncatedRuns.map((r) => (
        <div
          key={r.id}
          className="mt-4 flex items-start gap-3 rounded-panel border border-line-2 bg-surface-2 p-3"
        >
          <WarningTriangleIcon />
          <div className="min-w-0 flex-1">
            <p className="text-fs-label font-medium text-status-warn">
              {r.scenarioName ?? r.id}: Showing first 50,000 events
            </p>
            <p className="mt-0.5 text-fs-caption text-text-3">
              Large run was truncated. Charts may be incomplete.
            </p>
          </div>
        </div>
      ))}

      {/* Power (overlay chart) — ordered before Metrics to match Runs v3.dc.html */}
      <div className="pt-14">
        <CompareOverlayChart
          runs={runs}
          telemetry={telemetry}
          normalized={normalized}
          selectionOrder={ids}
        />
      </div>

      {/* Metrics (scorecard) */}
      <div className="pt-14">
        <CompareScorecard
          runs={runs}
          baselineId={effectiveBaselineId}
          normalized={normalized}
          selectionOrder={ids}
        />
      </div>
    </div>
  );
}
