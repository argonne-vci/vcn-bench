// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * MyScenariosTable — Phase 50 Plan 06 Task 1 (SCENDET-02 / SCEN-01).
 *
 * The "My scenarios" table on the shared `ResponsiveTable` (Plan 50-01):
 * every row is a real link to the new Scenario Detail page (`/scenarios/:id`)
 * — never the builder editor route, which stays reserved for Templates
 * (SCENDET-02, unchanged this plan). Per-row data fetches (last run) and
 * mutations (Run) live in
 * their own small components, `LastRunCell` and `RunCell`, never inline
 * inside a column `cell` function — `ResponsiveTable` calls `cell` as a
 * plain function during render, not as its own component, so a hook call
 * there would violate the rules of hooks the moment row count changes.
 */
import React from "react";
import { useQuery } from "@tanstack/react-query";
import type { Run } from "@shared/schema";
import { ResponsiveTable, type ResponsiveColumn } from "@/components/table/responsive-table";
import { MissingValue } from "@/components/missing-value";
import { formatDuration, MISSING_DASH } from "@/lib/format";
import { summarizeScenario, type ScenarioSummary } from "@/lib/scenario-summary";
import { makeDefaultEvModelConfig, type ModelEntry } from "@/lib/evModels";
import { useScenarioActions, type ScenarioLike } from "./useScenarioActions";
import { RunFromBuilderModal, type RunDefaults } from "./RunFromBuilderModal";
import { deriveRunResult } from "@/lib/run-result";
import { ResultBadge } from "@/components/run/result-badge";

export interface Scenario {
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

interface RunListResponse {
  runs: Run[];
  total: number;
  page: number;
  limit: number;
}

export interface MyScenariosTableProps {
  scenarios: Scenario[] | undefined;
  isLoading: boolean;
  emptyContent: React.ReactNode;
}

/** "Oct 26" — month/day only, matching the reference's "Last run" date format. */
function formatLastRunDate(startedAt: Date | string | null): string | null {
  if (!startedAt) return null;
  return new Date(startedAt).toLocaleDateString([], { month: "short", day: "numeric" });
}

/**
 * Per-row last-run badge — PD-50-24: `GET /api/runs?scenarioId=&limit=1`,
 * exact-match (Plan 50-01's `scenarioId` filter), 60s staleTime so paging
 * through "My scenarios" doesn't refire this per row every render.
 */
function LastRunCell({ scenarioId }: { scenarioId: string }) {
  const { data } = useQuery<RunListResponse>({
    queryKey: ["/api/runs", { scenarioId, lastRun: true }],
    queryFn: async () => {
      const res = await fetch(
        `/api/runs?scenarioId=${encodeURIComponent(scenarioId)}&limit=1&sortBy=startedAt&sortDir=desc`,
        { credentials: "include" },
      );
      if (!res.ok) throw new Error(`${res.status}: failed to load last run`);
      return (await res.json()) as RunListResponse;
    },
    staleTime: 60_000,
  });

  if (!data) return null;

  // Defensive: a response shaped unexpectedly (e.g. a route this request
  // wasn't actually meant to hit) must read as "no runs", never crash —
  // same precedent as ScenarioCard's modelsData?.models? guard (Plan 50-02).
  const runs = data.runs ?? [];
  if (data.total === 0 || runs.length === 0) {
    return (
      <div className="flex flex-col gap-0.5">
        <ResultBadge kind="never" label="Never run" />
        <MissingValue className="text-text-4" />
      </div>
    );
  }

  const run = runs[0];
  const result = deriveRunResult(run);
  const started = formatLastRunDate(run.startedAt);
  return (
    <div className="flex flex-col gap-0.5">
      <ResultBadge kind={result.kind} label={result.label} />
      {started && <span className="text-fs-caption text-text-4">{started}</span>}
    </div>
  );
}

/** "{n} VCNs, {length}, peak {peak}" — the narrow-view summary line (RESP-02). */
function SummaryLine({ summary }: { summary: ScenarioSummary | null }) {
  const vcns = summary ? summary.vcnCount : MISSING_DASH;
  const length = formatDuration(summary?.lengthS ?? null);
  const peak = summary?.peakKw != null ? `${Math.round(summary.peakKw)} kW` : MISSING_DASH;
  return (
    <span className="text-fs-label text-text-3">
      {vcns} VCNs, {length}, peak {peak}
    </span>
  );
}

/** Per-row Run action — reuses useScenarioActions' run-modal prop derivation (Plan 50-02). */
function RunCell({ scenario }: { scenario: ScenarioLike }) {
  const { runProps, runDialogOpen, setRunDialogOpen } = useScenarioActions(scenario);
  const { vcnCount, csmsUrl, seed, sampleIntervalMs, siteCapKw } = runProps;

  return (
    <div className="flex justify-end">
      <button
        type="button"
        onClick={() => setRunDialogOpen(true)}
        className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
      >
        Run
      </button>
      <RunFromBuilderModal
        open={runDialogOpen}
        onClose={() => setRunDialogOpen(false)}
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
    </div>
  );
}

export function MyScenariosTable({ scenarios, isLoading, emptyContent }: MyScenariosTableProps) {
  // Shared /api/models query — same shape as builder.tsx:283-301 and
  // ScenarioCard.tsx, TanStack dedupes the request across every consumer.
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

  // One summarizeScenario call per row, memoised here (not per cell render) —
  // the single D-02 envelope path, shared with ScenarioCard and Scenario Detail.
  const summaries = React.useMemo(() => {
    const map = new Map<string, ScenarioSummary | null>();
    for (const s of scenarios ?? []) {
      map.set(
        s.id,
        summarizeScenario(
          s.yamlContent,
          s.runDefaults?.evModelConfig ?? makeDefaultEvModelConfig(),
          modelsMap,
        ),
      );
    }
    return map;
  }, [scenarios, modelsMap]);

  const columns: ResponsiveColumn<Scenario>[] = [
    {
      key: "scenario",
      header: "Scenario",
      isRowLink: true,
      cell: (s) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-mono text-fs-label text-text-1 [overflow-wrap:anywhere]">
            {s.name}
          </span>
          {s.description && (
            <span className="text-fs-label text-text-4">{s.description}</span>
          )}
        </div>
      ),
    },
    {
      key: "vcns",
      header: "VCNs",
      width: "64px",
      align: "right",
      cell: (s) => <span>{summaries.get(s.id)?.vcnCount ?? <MissingValue />}</span>,
    },
    {
      key: "length",
      header: "Length",
      width: "96px",
      align: "right",
      cell: (s) => <span>{formatDuration(summaries.get(s.id)?.lengthS ?? null)}</span>,
    },
    {
      key: "peak",
      header: "Peak",
      width: "96px",
      align: "right",
      cell: (s) => {
        const peakKw = summaries.get(s.id)?.peakKw;
        return <span>{peakKw != null ? `${Math.round(peakKw)} kW` : <MissingValue />}</span>;
      },
    },
    {
      key: "lastRun",
      header: "Last run",
      width: "180px",
      cell: (s) => <LastRunCell scenarioId={s.id} />,
    },
    {
      key: "actions",
      header: "",
      width: "64px",
      className: "relative z-10",
      cell: (s) => <RunCell scenario={s} />,
    },
  ];

  return (
    <ResponsiveTable<Scenario>
      ariaLabel="My scenarios"
      columns={columns}
      rows={scenarios}
      getRowKey={(s) => s.id}
      rowHref={(s) => `/scenarios/${s.id}`}
      isLoading={isLoading}
      emptyContent={emptyContent}
      renderStacked={(s) => (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="font-mono text-fs-label text-text-1 [overflow-wrap:anywhere]">
            {s.name}
          </span>
          {s.description && (
            <span className="text-fs-label text-text-4">{s.description}</span>
          )}
          <SummaryLine summary={summaries.get(s.id) ?? null} />
          <LastRunCell scenarioId={s.id} />
        </div>
      )}
      trailing={(s) => <RunCell scenario={s} />}
    />
  );
}
