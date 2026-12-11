// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Live Dashboard idle state (DASH-01/DASH-02). Did not exist in code before
 * this plan (49-RESEARCH.md Finding 6) — the dashboard previously rendered
 * empty panels with no idle markup at all.
 *
 * Layout: a left column (headline + "Last run" summary: chart, KPIs, "Open
 * run detail"/"Run again") and a right column ("Start a scenario" template
 * list). With zero run history ever (`total === 0`, or the most-recent-run
 * query errors) the whole "Last run" panel is hidden and the headline +
 * template list render in a single full-width column — the backstop truth
 * from 49-UI-SPEC.md's "UI Considerations" table.
 */
import React from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, Link } from "wouter";
import { LineChart, Line, XAxis, YAxis, ResponsiveContainer } from "recharts";
import { Skeleton } from "@/components/ui/skeleton";
import { MissingValue } from "@/components/run/field";
import { RunFromBuilderModal, type RunDefaults } from "@/components/scenarios/RunFromBuilderModal";
import {
  LIMIT_LINE_PROPS,
  PRIMARY_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  niceTicks,
} from "@/lib/chart-theme";
import { formatDuration } from "@/lib/format";
import {
  computeSettledDeviation,
  deriveRunProps,
  formatFinishedAt,
  type SettledSample,
} from "@/lib/live-dashboard-model";
import type { PowerChartPoint } from "@/lib/chart-builders";
import type { Run } from "@shared/schema";

interface RecentRunsResponse {
  runs: Run[];
  total: number;
  page: number;
  limit: number;
}

interface ChartDataResponse {
  physics: PowerChartPoint[];
  meter: PowerChartPoint[];
  physicsSampleCount: number;
  meterSampleCount: number;
  rawEventCount: number;
  truncated: boolean;
}

interface TemplateScenario {
  id: string;
  name: string;
  description: string | null;
  yamlContent: string;
  runDefaults?: RunDefaults | null;
}

interface TemplatesResponse {
  scenarios: TemplateScenario[];
  total: number;
}

/** Last-run status wording — idle only ever shows a finished run (Completed/Failed/Cancelled). */
const RUN_STATUS_LABEL: Record<string, string> = {
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

const MAX_TEMPLATE_ROWS = 6;

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(`${res.status}: ${res.statusText}`);
  return (await res.json()) as T;
}

function fetchMostRecentRun(): Promise<RecentRunsResponse> {
  return fetchJson<RecentRunsResponse>(
    "/api/runs?page=1&limit=1&sortBy=startedAt&sortDir=desc",
  );
}

function fetchChartData(runId: string): Promise<ChartDataResponse> {
  return fetchJson<ChartDataResponse>(`/api/runs/${runId}/chart-data`);
}

function fetchTemplates(): Promise<TemplatesResponse> {
  return fetchJson<TemplatesResponse>("/api/scenarios/db?isTemplate=true");
}

function fetchScenario(id: string): Promise<TemplateScenario> {
  return fetchJson<TemplateScenario>(`/api/scenarios/db/${id}`);
}

/** "0 min" / "2.5 min" / "5 min" — elapsed-minutes formatting for the chart's three x-axis ticks. */
function formatMinutesTick(valueS: number): string {
  const minutes = Math.round((valueS / 60) * 10) / 10;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min`;
}

interface ModalScenario {
  id: string;
  name: string;
  yamlContent: string;
  runDefaults: RunDefaults | null;
}

export function IdleState() {
  const [, navigate] = useLocation();
  const [modalScenario, setModalScenario] = React.useState<ModalScenario | null>(null);

  const recentRunQuery = useQuery({
    queryKey: ["live-dashboard", "most-recent-run"],
    queryFn: fetchMostRecentRun,
  });

  const run = recentRunQuery.data?.runs[0] ?? null;
  const total = recentRunQuery.data?.total ?? 0;
  const showLastRunPanel = !recentRunQuery.isError && total > 0 && run !== null;

  const chartableRun = run && (run.status === "completed" || run.status === "failed");

  const chartQuery = useQuery({
    queryKey: ["live-dashboard", "most-recent-run", "chart-data", run?.id],
    queryFn: () => fetchChartData(run!.id),
    enabled: !!chartableRun,
  });

  const templatesQuery = useQuery({
    queryKey: ["scenarios", { isTemplate: true }],
    queryFn: fetchTemplates,
  });

  const runScenarioQuery = useQuery({
    queryKey: ["live-dashboard", "run-again-scenario", run?.scenarioId],
    queryFn: () => fetchScenario(run!.scenarioId!),
    enabled: !!run?.scenarioId,
  });

  const templates = React.useMemo(() => {
    const scenarios = templatesQuery.data?.scenarios ?? [];
    return [...scenarios]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_TEMPLATE_ROWS);
  }, [templatesQuery.data]);

  const samples = React.useMemo<SettledSample[]>(() => {
    const data = chartQuery.data;
    if (!data) return [];
    const series = data.meter.length > 0 ? data.meter : data.physics;
    if (series.length === 0) return [];
    const t0 = series[0].t;
    return series.map((p) => ({ tS: (p.t - t0) / 1000, limitKw: p.setpoint, meteredKw: p.actual }));
  }, [chartQuery.data]);

  const deviation = React.useMemo(() => computeSettledDeviation(samples), [samples]);

  const now = React.useMemo(() => new Date(), []);

  const subline = run?.completedAt
    ? `The bench is idle. The last run finished ${formatFinishedAt(new Date(run.completedAt), now)}.`
    : "The bench is idle.";

  const maxKw = samples.reduce(
    (max, s) => Math.max(max, s.limitKw, s.meteredKw ?? 0),
    0,
  );
  const yTicks = niceTicks(maxKw);
  const totalS = samples.length > 0 ? samples[samples.length - 1].tS : 0;
  const xTicks = [0, totalS / 2, totalS];

  function openRunAgain() {
    const scenario = runScenarioQuery.data;
    if (!run?.scenarioId || !scenario) return;
    setModalScenario({
      id: scenario.id,
      name: scenario.name,
      yamlContent: scenario.yamlContent,
      runDefaults: scenario.runDefaults ?? null,
    });
  }

  function openTemplateRun(scenario: TemplateScenario) {
    setModalScenario({
      id: scenario.id,
      name: scenario.name,
      yamlContent: scenario.yamlContent,
      runDefaults: scenario.runDefaults ?? null,
    });
  }

  const modalProps = modalScenario ? deriveRunProps(modalScenario.yamlContent) : null;

  return (
    <div
      className={
        showLastRunPanel
          ? "grid gap-10 pt-10 lg:grid-cols-[minmax(0,1fr)_440px]"
          : "grid gap-10 pt-10"
      }
    >
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-1.5">
          <h2 className="m-0 text-fs-title font-normal">No run in progress</h2>
          <span className="text-fs-label text-text-4">{subline}</span>
        </div>

        {recentRunQuery.isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : showLastRunPanel && run ? (
          <div className="flex flex-col gap-4 rounded-panel border border-line-2 px-[22px] py-5">
            <div className="flex items-baseline gap-3">
              <span className="text-fs-caption text-text-4">Last run</span>
              <span className="text-fs-panel font-medium">{run.scenarioName}</span>
              <span className="text-fs-caption text-text-4">
                {RUN_STATUS_LABEL[run.status] ?? run.status}
                {run.completedAt ? ` ${formatFinishedAt(new Date(run.completedAt), now)}` : ""}
                {` with ${run.vcnCount} VCNs over ${formatDuration(run.durationSeconds)}`}
              </span>
            </div>

            {chartableRun && (
              <div className="h-[150px] w-full">
                {chartQuery.isLoading ? (
                  <Skeleton className="h-full w-full" />
                ) : samples.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={samples.map((s) => ({ t: s.tS, setpoint: s.limitKw, actual: s.meteredKw }))}
                      margin={{ top: 4, right: 8, bottom: 4, left: 0 }}
                    >
                      <XAxis
                        dataKey="t"
                        type="number"
                        domain={["dataMin", "dataMax"]}
                        ticks={xTicks}
                        tickFormatter={formatMinutesTick}
                        {...X_AXIS_PROPS}
                      />
                      <YAxis
                        width={44}
                        domain={[0, "dataMax"]}
                        ticks={yTicks}
                        {...AXIS_PROPS}
                      />
                      <Line dataKey="setpoint" name="Limit" {...LIMIT_LINE_PROPS} />
                      <Line dataKey="actual" name="Metered" {...PRIMARY_LINE_PROPS} />
                    </LineChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="flex h-full items-center justify-center text-fs-caption text-text-4">
                    No power samples for this run.
                  </div>
                )}
              </div>
            )}

            <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div className="flex flex-col gap-0.5">
                <span className="text-fs-caption text-text-4">Peak deviation (after 30 s settling)</span>
                <span className="text-fs-section font-medium">
                  {deviation.peakDeviationKw === null ? (
                    <MissingValue />
                  ) : (
                    <span className={deviation.peakDeviationKw > 0 ? "text-status-warn" : undefined}>
                      {`${deviation.peakDeviationKw > 0 ? "+" : ""}${deviation.peakDeviationKw.toFixed(1)} kW`}
                    </span>
                  )}
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-fs-caption text-text-4">Time above limit</span>
                <span className="text-fs-section font-medium">{formatDuration(deviation.timeAboveS)}</span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-fs-caption text-text-4">Faults</span>
                <span className="text-fs-section font-medium">
                  <MissingValue />
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-fs-caption text-text-4">Profile rejections</span>
                <span className="text-fs-section font-medium">
                  <MissingValue />
                </span>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => navigate(`/runs/${run.id}`)}
                className="h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6]"
              >
                Open run detail
              </button>
              {run.scenarioId && runScenarioQuery.data && (
                <button
                  type="button"
                  onClick={openRunAgain}
                  className="h-10 rounded-control border border-line-3 bg-transparent px-4 text-fs-label text-text-1 hover:bg-surface-3 whitespace-nowrap"
                >
                  Run again
                </button>
              )}
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between">
          <h2 className="m-0 text-fs-panel font-normal">Start a scenario</h2>
          <Link href="/scenarios" className="flex items-center gap-1 text-fs-label text-text-3">
            All scenarios
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="flex-none">
              <path
                d="M3 1L8 6L3 11"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </Link>
        </div>
        {templatesQuery.isLoading ? (
          <Skeleton className="h-40 w-full" />
        ) : (
          templates.map((scenario) => (
            <div key={scenario.id} className="flex items-center gap-3.5 border-b border-line-1 py-3.5">
              <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
                <span className="text-fs-label font-medium">{scenario.name}</span>
                <span className="text-fs-caption text-text-4">
                  {scenario.description || `${deriveRunProps(scenario.yamlContent).vcnCount} VCNs`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openTemplateRun(scenario)}
                className="h-10 flex-none rounded-control border border-line-3 bg-transparent px-4 text-fs-label text-text-1 hover:bg-surface-3 whitespace-nowrap"
              >
                Run
              </button>
            </div>
          ))
        )}
      </div>

      <RunFromBuilderModal
        open={modalScenario !== null}
        onClose={() => setModalScenario(null)}
        scenarioId={modalScenario?.id ?? null}
        scenarioName={modalScenario?.name ?? ""}
        vcnCount={modalProps?.vcnCount ?? 1}
        csmsUrl={modalProps?.csmsUrl ?? "ws://localhost:9000"}
        seed={modalProps?.seed ?? null}
        sampleIntervalMs={modalProps?.sampleIntervalMs ?? 1000}
        siteCapKw={modalProps?.siteCapKw ?? null}
        onSaveFirst={async () => modalScenario?.id ?? ""}
        initialRunDefaults={modalScenario?.runDefaults ?? null}
        evModelConfig={modalScenario?.runDefaults?.evModelConfig ?? null}
      />
    </div>
  );
}
