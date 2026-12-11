// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Detail — Phase 50 Plan 07 (SCENDET-01, SCENDET-03).
 *
 * Finishes the page Plan 50-01 started: header actions (Duplicate / Edit /
 * Delete / Run scenario) wired through the shared `useScenarioActions` hook
 * (Plan 50-02), reusing `ScenarioCard.tsx`'s exact confirm-dialog copy and
 * `RunFromBuilderModal` props rather than rebuilding either.
 */
import React from "react";
import { useParams, useLocation, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import type { Run } from "@shared/schema";
import { apiJson } from "@/lib/queryClient";
import { ResponsiveTable, type ResponsiveColumn } from "@/components/table/responsive-table";
import { MissingValue } from "@/components/missing-value";
import { formatScore, formatDuration, MISSING_DASH } from "@/lib/format";
import { deriveRunResult } from "@/lib/run-result";
import { ResultBadge } from "@/components/run/result-badge";
import { useScenarioActions, type ScenarioLike } from "@/components/scenarios/useScenarioActions";
import { RunFromBuilderModal, type RunDefaults } from "@/components/scenarios/RunFromBuilderModal";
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
import { useViewportWidth, PHONE_BELOW } from "@/hooks/useViewportWidth";
import { summarizeScenario } from "@/lib/scenario-summary";
import { makeDefaultEvModelConfig, type EvModelConfig, type ModelEntry } from "@/lib/evModels";
import { yamlToBuilderState, type BuilderState } from "@/lib/scenarioBuilder";
import { splitDurationParts } from "@/lib/run-verdict";
import { ExpectedPowerChart } from "@/components/scenarios/ExpectedPowerChart";

interface ModelsResponse {
  models: ModelEntry[];
}

/** Host-only display of a declared csms_url ("ws://localhost:9000/" -> "localhost:9000"); falls back to the raw string if URL parsing fails. */
function urlHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

/** Replaces every character outside [A-Za-z0-9._-] with "_" (used for the downloaded filename). */
function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function downloadYaml(name: string, yamlContent: string): void {
  const blob = new Blob([yamlContent], { type: "text/yaml" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${sanitizeFilename(name)}.yaml`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function BackendValue({ url }: { url: string | null }) {
  if (!url) return <MissingValue className="text-text-4" />;
  return (
    <span title={url} className="[overflow-wrap:anywhere]">
      {urlHost(url)}
    </span>
  );
}

function KpiTile({
  label,
  value,
  unit,
  valueNode,
}: {
  label: string;
  value?: string | null;
  unit?: string;
  valueNode?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 bg-bg-page px-5 py-4">
      <span className="text-fs-label text-text-4">{label}</span>
      <span className="text-fs-value whitespace-nowrap">
        {valueNode != null ? (
          valueNode
        ) : value != null ? (
          <>
            {value}
            {unit && <span className="text-fs-body text-text-4"> {unit}</span>}
          </>
        ) : (
          <MissingValue className="text-text-4" />
        )}
      </span>
    </div>
  );
}

interface ScenarioDetailResponse {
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

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("404:");
}

function RunLabelCell({ run }: { run: Run }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span>{run.label ?? run.scenarioName}</span>
      <span className="font-mono text-fs-caption text-text-4">{run.id.slice(0, 8)}</span>
    </div>
  );
}

function formatStarted(run: Run): string | null {
  if (!run.startedAt) return null;
  return new Date(run.startedAt).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StartedCell({ run }: { run: Run }) {
  const started = formatStarted(run);
  if (!started) return <MissingValue className="text-text-3" />;
  return <span className="text-text-3">{started}</span>;
}

function StackedRunCell({ run }: { run: Run }) {
  const result = deriveRunResult(run);
  const started = formatStarted(run) ?? MISSING_DASH;
  return (
    <div className="flex flex-col gap-1">
      <ResultBadge kind={result.kind} label={result.label} />
      <RunLabelCell run={run} />
      <span className="text-fs-label text-text-3">
        Score {formatScore(run.score)}, {formatDuration(run.durationSeconds)}, {started}
      </span>
    </div>
  );
}

const EMPTY_SCENARIO_FOR_ACTIONS: ScenarioLike = {
  id: "",
  name: "",
  description: null,
  yamlContent: "",
  tags: null,
  isTemplate: false,
  runDefaults: null,
};

export default function ScenarioDetail() {
  const { id } = useParams<{ id: string }>();
  const [, navigate] = useLocation();

  const scenarioQuery = useQuery<ScenarioDetailResponse>({
    queryKey: ["/api/scenarios/db", id],
    queryFn: () => apiJson<ScenarioDetailResponse>("GET", `/api/scenarios/db/${id}`),
    enabled: !!id,
    retry: false,
  });

  const scenarioNotFound = isNotFoundError(scenarioQuery.error);
  const scenario = scenarioQuery.data;

  const runsQuery = useQuery<RunListResponse>({
    queryKey: ["/api/runs", { scenarioId: id }],
    queryFn: async () => {
      const res = await fetch(
        `/api/runs?scenarioId=${encodeURIComponent(id!)}&limit=5&sortBy=startedAt&sortDir=desc`,
        { credentials: "include" },
      );
      if (!res.ok) throw new Error(`${res.status}: failed to load runs for this scenario`);
      return (await res.json()) as RunListResponse;
    },
    enabled: !!id && !scenarioNotFound,
  });

  // Delete/duplicate mutations, run-modal props, and dialog open state live
  // once in useScenarioActions — reuse, don't rebuild. Called unconditionally
  // (hooks rule) against a placeholder scenario while the real one is still
  // loading.
  const {
    remove,
    duplicate,
    runProps,
    deleteDialogOpen,
    setDeleteDialogOpen,
    runDialogOpen,
    setRunDialogOpen,
  } = useScenarioActions(scenario ?? EMPTY_SCENARIO_FOR_ACTIONS, {
    onDeleted: () => navigate("/scenarios"),
    onDuplicated: (created) => navigate(`/scenarios/${created.id}`),
  });

  const vw = useViewportWidth();
  const kpiCols = vw < PHONE_BELOW ? "repeat(2,minmax(0,1fr))" : "repeat(4,minmax(0,1fr))";

  const modelsQuery = useQuery<ModelsResponse>({
    queryKey: ["/api/models"],
    queryFn: () =>
      fetch("/api/models", { credentials: "include" }).then((res) => {
        if (!res.ok) throw new Error(res.statusText);
        return res.json();
      }),
    staleTime: 5 * 60_000,
  });
  const modelsMap = React.useMemo(
    () => new Map<string, ModelEntry>(modelsQuery.data?.models?.map((m) => [m.name, m]) ?? []),
    [modelsQuery.data],
  );

  const evModelConfig: EvModelConfig = React.useMemo(
    () => scenario?.runDefaults?.evModelConfig ?? makeDefaultEvModelConfig(),
    [scenario?.runDefaults],
  );

  const builderState: BuilderState | null = React.useMemo(() => {
    if (!scenario) return null;
    try {
      return yamlToBuilderState(scenario.yamlContent);
    } catch {
      return null;
    }
  }, [scenario]);

  const summary = React.useMemo(() => {
    if (!scenario) return null;
    return summarizeScenario(scenario.yamlContent, evModelConfig, modelsMap);
  }, [scenario, evModelConfig, modelsMap]);

  const lengthParts = splitDurationParts(formatDuration(summary?.lengthS ?? null));

  const [yamlOpen, setYamlOpen] = React.useState(false);

  if (scenarioNotFound) {
    return (
      <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
        <h1 className="m-0 text-fs-title font-normal">Scenario not found</h1>
        <Link href="/scenarios" className="text-text-3 hover:text-text-1">
          Back to scenarios
        </Link>
      </div>
    );
  }

  const columns: ResponsiveColumn<Run>[] = [
    {
      key: "result",
      header: "Result",
      width: "104px",
      cell: (run) => {
        const result = deriveRunResult(run);
        return <ResultBadge kind={result.kind} label={result.label} />;
      },
    },
    {
      key: "run",
      header: "Run",
      isRowLink: true,
      cell: (run) => <RunLabelCell run={run} />,
    },
    {
      key: "score",
      header: "Score",
      width: "72px",
      align: "right",
      cell: (run) => <span>{formatScore(run.score)}</span>,
    },
    {
      key: "duration",
      header: "Duration",
      width: "96px",
      align: "right",
      cell: (run) => <span>{formatDuration(run.durationSeconds)}</span>,
    },
    {
      key: "started",
      header: "Started",
      width: "160px",
      cell: (run) => <StartedCell run={run} />,
    },
  ];

  const editHref = `/scenarios/${id}/edit`;

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
      <div className="flex flex-col gap-4 pt-8">
        <Link
          href="/scenarios"
          className="self-start inline-flex items-center gap-1.5 text-fs-label text-text-3 hover:text-text-1"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
            className="flex-none"
          >
            <path
              d="M10 6H2M2 6L6 2M2 6L6 10"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Back to scenarios
        </Link>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
          <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-2">
            <h1 className="m-0 text-fs-title font-normal [overflow-wrap:anywhere]">
              {scenario?.name}
            </h1>
            {scenario?.description && (
              <p className="m-0 max-w-[760px] text-fs-body text-text-3">{scenario.description}</p>
            )}
            {scenario?.tags && scenario.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {scenario.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-control bg-surface-3 px-2 py-0.5 text-fs-caption text-text-2"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => duplicate()}
              className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2"
            >
              Duplicate
            </button>
            <Link
              href={editHref}
              className="inline-flex h-10 items-center rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2"
            >
              Edit
            </Link>
            <button
              type="button"
              onClick={() => setDeleteDialogOpen(true)}
              className="h-10 rounded-control bg-transparent px-3.5 text-fs-label text-status-fail-text hover:bg-line-2"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={() => setRunDialogOpen(true)}
              className="h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6]"
            >
              Run scenario
            </button>
          </div>
        </div>
      </div>

      <div
        data-testid="scenario-kpi-strip"
        className="mt-6 grid gap-px overflow-hidden rounded-panel border border-line-2 bg-line-2"
        style={{ gridTemplateColumns: kpiCols }}
      >
        <KpiTile label="VCNs" value={summary ? String(summary.vcnCount) : null} />
        <KpiTile label="Length" value={lengthParts?.value ?? null} unit={lengthParts?.unit} />
        <KpiTile
          label="Peak demand"
          value={summary?.peakKw != null ? String(Math.round(summary.peakKw)) : null}
          unit="kW"
        />
        <KpiTile label="Backend" valueNode={<BackendValue url={summary?.declaredCsmsUrl ?? null} />} />
      </div>

      <section className="flex flex-col gap-4 pt-14">
        <h2 className="m-0 text-fs-section font-normal">Expected power</h2>
        {builderState ? (
          <ExpectedPowerChart state={builderState} evModelConfig={evModelConfig} modelsMap={modelsMap} />
        ) : (
          <div className="flex h-[clamp(200px,22vw,280px)] items-center justify-center rounded-panel border border-line-2 bg-chart-well text-fs-label text-text-4">
            This scenario has no charging sessions to chart.
          </div>
        )}
      </section>

      <section className="flex flex-col gap-4 pt-14">
        <h2 className="m-0 text-fs-section font-normal">Runs of this scenario</h2>
        <ResponsiveTable<Run>
          ariaLabel="Runs of this scenario"
          columns={columns}
          rows={runsQuery.data?.runs}
          getRowKey={(run) => run.id}
          rowHref={(run) => `/runs/${run.id}`}
          renderStacked={(run) => <StackedRunCell run={run} />}
          isLoading={runsQuery.isLoading}
          isError={runsQuery.isError}
          errorContent="Failed to load runs for this scenario. Check server connection."
          emptyContent={
            <div className="flex flex-col items-center gap-3 py-2 text-center">
              <span className="text-fs-label text-text-3">No runs yet for this scenario.</span>
              <button
                type="button"
                onClick={() => setRunDialogOpen(true)}
                className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2"
              >
                Run scenario
              </button>
            </div>
          }
          footer={
            runsQuery.data && runsQuery.data.total > runsQuery.data.runs.length
              ? `Showing ${runsQuery.data.runs.length} of ${runsQuery.data.total} runs`
              : undefined
          }
        />
      </section>

      <section className="flex flex-col gap-4 pt-14">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 className="m-0 text-fs-section font-normal">Definition</h2>
          <div className="ml-auto flex flex-wrap gap-2">
            <button
              type="button"
              aria-expanded={yamlOpen}
              aria-controls="scenario-yaml"
              onClick={() => setYamlOpen((open) => !open)}
              className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
            >
              {yamlOpen ? "Hide YAML" : "Show YAML"}
            </button>
            <button
              type="button"
              onClick={() => scenario && downloadYaml(scenario.name, scenario.yamlContent)}
              className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
            >
              Download YAML
            </button>
          </div>
        </div>
        {yamlOpen && scenario && (
          <pre
            id="scenario-yaml"
            className="m-0 overflow-auto rounded-panel border border-line-2 bg-chart-well p-5 font-mono text-fs-label leading-[1.7] text-text-2"
          >
            {scenario.yamlContent}
          </pre>
        )}
      </section>

      <RunFromBuilderModal
        open={runDialogOpen}
        onClose={() => setRunDialogOpen(false)}
        scenarioId={id ?? null}
        scenarioName={scenario?.name ?? ""}
        vcnCount={runProps.vcnCount}
        csmsUrl={runProps.csmsUrl}
        seed={runProps.seed}
        sampleIntervalMs={runProps.sampleIntervalMs}
        siteCapKw={runProps.siteCapKw}
        onSaveFirst={async () => id ?? ""}
        initialRunDefaults={scenario?.runDefaults ?? null}
        evModelConfig={evModelConfig}
      />

      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scenario?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete "{scenario?.name}". This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-status-fail text-on-status hover:bg-status-fail/90"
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
