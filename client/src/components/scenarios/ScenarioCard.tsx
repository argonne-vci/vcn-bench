// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ScenarioCard — Phase 50 Plan 02 Task 3 (SCEN-01).
 *
 * The v3 template card, matching `Scenarios v3.dc.html:40-57`: a 104px
 * preview well (expected/demand/limit polylines over the single shared
 * envelope path, D-02), the scenario name as the accessible Edit link, VCN/
 * Length/Peak stats from summarizeScenario, tag chips, the PD-50-11
 * "Scenario actions" three-dot menu (Edit/Duplicate/Delete, reusing
 * useScenarioActions — Task 2), and the "Run" button.
 */
import React from "react";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RunFromBuilderModal, type RunDefaults } from "./RunFromBuilderModal";
import { useScenarioActions } from "./useScenarioActions";
import { summarizeScenario, type ScenarioSummary } from "@/lib/scenario-summary";
import { makeDefaultEvModelConfig, type ModelEntry } from "@/lib/evModels";
import { MissingValue } from "@/components/missing-value";
import { formatDuration } from "@/lib/format";

interface Scenario {
  id: string;
  name: string;
  description: string | null;
  yamlContent: string;
  tags: string[] | null;
  isTemplate: boolean;
  orgId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  runDefaults?: RunDefaults | null;
}

interface ScenarioCardProps {
  scenario: Scenario;
}

interface PreviewGeometry {
  /** "x,y x,y ..." polyline points for the expected (curtailed) demand line — always drawn when non-empty. */
  expectedPoints: string;
  /** Dashed uncurtailed-demand polyline points — drawn only when a limit exists. */
  demandPoints: string;
  /** Dashed limit polyline points — drawn only when a limit exists. */
  limitPoints: string;
  hasLimit: boolean;
  limitLabel: string | null;
}

const EMPTY_GEOMETRY: PreviewGeometry = {
  expectedPoints: "",
  demandPoints: "",
  limitPoints: "",
  hasLimit: false,
  limitLabel: null,
};

/** The active step's kW at time `tMs`, per the normalized step schedule; null when no schedule. */
function activeLimitKwAt(limitSteps: ScenarioSummary["limitSteps"], tMs: number): number | null {
  if (limitSteps.length === 0) return null;
  let active = limitSteps[0].kw;
  for (const step of limitSteps) {
    if (step.offsetS * 1000 <= tMs) active = step.kw;
    else break;
  }
  return active;
}

/**
 * Builds the preview well's SVG polyline point strings from a scenario
 * summary. Expected = min(demand, active limit) per bucket (D-02's single
 * envelope path is the only input — no second computation here).
 */
function buildPreviewGeometry(summary: ScenarioSummary | null): PreviewGeometry {
  if (!summary || summary.buckets.length === 0) return EMPTY_GEOMETRY;
  const { buckets, limitSteps, peakKw } = summary;
  const horizonMs = buckets[buckets.length - 1].t || 1;
  const peak = peakKw && peakKw > 0 ? peakKw : 1;
  const hasLimit = limitSteps.length > 0;

  const toXY = (tMs: number, kw: number): string => {
    const x = (tMs / horizonMs) * 100;
    const y = 40 - (Math.max(0, kw) / peak) * 40;
    return `${x},${y}`;
  };

  const expectedPoints = buckets
    .map((b) => {
      const limit = activeLimitKwAt(limitSteps, b.t);
      const expectedKw = limit != null ? Math.min(b.kw, limit) : b.kw;
      return toXY(b.t, expectedKw);
    })
    .join(" ");

  const demandPoints = hasLimit ? buckets.map((b) => toXY(b.t, b.kw)).join(" ") : "";
  const limitPoints = hasLimit
    ? buckets.map((b) => toXY(b.t, activeLimitKwAt(limitSteps, b.t) ?? 0)).join(" ")
    : "";

  const limitLabel = hasLimit
    ? `Limit ${Math.round(Math.min(...limitSteps.map((s) => s.kw)))} kW`
    : null;

  return { expectedPoints, demandPoints, limitPoints, hasLimit, limitLabel };
}

export default function ScenarioCard({ scenario }: ScenarioCardProps) {
  const [, navigate] = useLocation();

  // Delete/duplicate mutations, run-modal props, and dialog open state live
  // once in useScenarioActions — reuse, don't rebuild.
  const {
    remove,
    duplicate,
    runProps,
    deleteDialogOpen: showDeleteDialog,
    setDeleteDialogOpen: setShowDeleteDialog,
    runDialogOpen: showRunDialog,
    setRunDialogOpen: setShowRunDialog,
  } = useScenarioActions(scenario);
  const { vcnCount, csmsUrl, seed, sampleIntervalMs, siteCapKw } = runProps;

  // Phase 50 Plan 02 Task 1: the single envelope path, computed once per card
  // via the shared summarizeScenario helper (D-02). modelsMap is built
  // exactly as builder.tsx:283-301 does — TanStack dedupes the /api/models
  // request across every card.
  const { data: modelsData } = useQuery<{ models: ModelEntry[] }>({
    queryKey: ["/api/models"],
    queryFn: () =>
      fetch("/api/models", { credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      }),
    staleTime: 5 * 60_000,
  });
  const modelsMap = React.useMemo(
    () => new Map<string, ModelEntry>(modelsData?.models?.map((m) => [m.name, m]) ?? []),
    [modelsData],
  );
  const summary = React.useMemo(
    () =>
      summarizeScenario(
        scenario.yamlContent,
        scenario.runDefaults?.evModelConfig ?? makeDefaultEvModelConfig(),
        modelsMap,
      ),
    [scenario.yamlContent, scenario.runDefaults, modelsMap],
  );

  const geometry = React.useMemo(() => buildPreviewGeometry(summary), [summary]);

  const editHref = `/scenarios/${scenario.id}/edit`;

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-panel border border-line-2 bg-surface-1 hover:border-line-4">
      {/* Preview well is a Link to the builder, aria-hidden — the name link
          below is the one accessible way to reach Edit (UI-SPEC Responsive
          Breakpoint Contract / A11Y-01 anchor-wrapped-row precedent). */}
      <Link
        href={editHref}
        tabIndex={-1}
        aria-hidden="true"
        className="flex h-[104px] gap-2 border-b border-line-1 bg-chart-well py-3 pl-3 pr-4"
      >
        <div className="relative w-14 flex-none text-right text-fs-caption text-text-4">
          <span className="absolute -top-0.5 right-0">
            {summary?.peakKw != null ? `${Math.round(summary.peakKw)} kW` : <MissingValue />}
          </span>
          <span className="absolute -bottom-1 right-0">0</span>
        </div>
        <div className="relative flex-1 border-b border-l border-line-3">
          <svg
            viewBox="0 0 100 40"
            preserveAspectRatio="none"
            className="absolute inset-0 h-full w-full overflow-visible"
          >
            {geometry.expectedPoints && (
              <polyline
                points={geometry.expectedPoints}
                fill="none"
                stroke="var(--data-primary)"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {geometry.hasLimit && (
              <polyline
                points={geometry.demandPoints}
                fill="none"
                stroke="var(--data-primary)"
                strokeOpacity={0.55}
                strokeWidth={1.5}
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
            )}
            {geometry.hasLimit && (
              <polyline
                points={geometry.limitPoints}
                fill="none"
                stroke="var(--data-limit)"
                strokeWidth={1.5}
                strokeDasharray="5 3"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
          {geometry.limitLabel && (
            <span className="absolute right-0 -top-1 bg-chart-well px-1 text-fs-caption text-text-3">
              {geometry.limitLabel}
            </span>
          )}
        </div>
      </Link>

      <div className="flex flex-1 flex-col gap-3 px-5 pb-5 pt-[18px]">
        <div className="flex flex-col gap-1">
          <h3 className="m-0 text-fs-panel font-normal">
            <Link href={editHref} className="text-text-1 no-underline hover:text-text-1">
              {scenario.name}
            </Link>
          </h3>
          {scenario.description && (
            <span className="text-fs-label text-text-3">{scenario.description}</span>
          )}
        </div>

        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <div className="flex flex-col">
            <span className="text-fs-caption text-text-4">VCNs</span>
            <span className="text-fs-body">{summary ? summary.vcnCount : <MissingValue />}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-fs-caption text-text-4">Length</span>
            <span className="text-fs-body">{formatDuration(summary?.lengthS ?? null)}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-fs-caption text-text-4">Peak</span>
            <span className="text-fs-body">
              {summary?.peakKw != null ? `${Math.round(summary.peakKw)} kW` : <MissingValue />}
            </span>
          </div>
        </div>

        <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-line-1 pt-3">
          {scenario.tags?.map((tag) => (
            <span
              key={tag}
              className="rounded-control bg-surface-3 px-2 py-0.5 text-fs-caption text-text-2"
            >
              {tag}
            </span>
          ))}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Scenario actions"
                className="ml-auto flex h-8 w-8 flex-none items-center justify-center gap-[3px] rounded-control hover:bg-line-2"
              >
                <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
                <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
                <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => navigate(editHref)}>Edit</DropdownMenuItem>
              <DropdownMenuItem onClick={() => duplicate()}>Duplicate</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => setShowDeleteDialog(true)}
              >
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <button
            type="button"
            onClick={() => setShowRunDialog(true)}
            className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
          >
            Run
          </button>
        </div>
      </div>

      <RunFromBuilderModal
        open={showRunDialog}
        onClose={() => setShowRunDialog(false)}
        scenarioId={scenario.id}
        scenarioName={scenario.name}
        vcnCount={vcnCount}
        csmsUrl={csmsUrl}
        seed={seed}
        sampleIntervalMs={sampleIntervalMs}
        siteCapKw={siteCapKw}
        onSaveFirst={async () => scenario.id}
        initialRunDefaults={scenario.runDefaults ?? null}
        evModelConfig={scenario.runDefaults?.evModelConfig ?? null}
      />

      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scenario?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete "{scenario.name}". This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => remove()}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
