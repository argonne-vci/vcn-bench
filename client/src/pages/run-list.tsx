// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Runs list — Phase 50 Plan 03 (RUNS-01/RUNS-03/RESP-02).
 *
 * The v3 reskin of the Phase 42 Runs list: every row is a real link to Run
 * Detail on the shared `ResponsiveTable`, status chips with server counts
 * (PD-50-05), the Backend column (PD-50-07), a "Run actions" menu (Delete,
 * T-50-06), stacked records below 760px, and `useInfiniteQuery`-backed Load
 * more (PD-50-06) in place of page-number pagination. The running banner,
 * power sparkline and bulk-delete bar are Plan 50-09's addition.
 */
import React from "react";
import { useLocation, Link } from "wouter";
import { useQuery, useMutation, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { Checkbox } from "@/components/ui/checkbox";
import { ChevronDown, ChevronUp } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CompareBar, selectionNote } from "@/components/layout/compare-bar";
import { MissingValue } from "@/components/missing-value";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { formatDuration, formatScore } from "@/lib/format";
import { ResponsiveTable, type ResponsiveColumn } from "@/components/table/responsive-table";
import { TABLET_BELOW, WIDE_FROM, useViewportWidth } from "@/hooks/useViewportWidth";
import { deriveRunResult } from "@/lib/run-result";
import { ResultBadge } from "@/components/run/result-badge";
import { RunSparkline } from "@/components/run/run-sparkline";
import type { Run } from "@shared/schema";

const PAGE_LIMIT = 20;

/** Sentinel for "no status filter". */
const STATUS_ANY = "all";

/** The status chips, in display order (PD-50-05). "Errored" maps to the
 * server's "failed" status — the reference's own vocabulary diverges from
 * the storage layer's, on purpose (RUNS-03 kept the server values). */
const STATUS_CHIPS: { id: string; label: string; status?: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running", status: "running" },
  { id: "completed", label: "Completed", status: "completed" },
  { id: "errored", label: "Errored", status: "failed" },
  { id: "cancelled", label: "Cancelled", status: "cancelled" },
];

/**
 * The four sortable columns. These keys are the server's own allow-list
 * (`RUN_SORT_COLUMNS`, plan 42-03) — anything else is a hard 400, deliberately.
 * Result and Run are not sortable this phase, on purpose.
 */
const SORT_COLUMNS = {
  vcnCount: "VCNs",
  score: "Score",
  durationSeconds: "Duration",
  startedAt: "Started",
} as const;

type SortColumn = keyof typeof SORT_COLUMNS;
type SortDir = "asc" | "desc";

/** Keystroke-per-request would hammer the API (T-42-37). */
const SEARCH_DEBOUNCE_MS = 300;

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

/**
 * The host (with port) of a measured CSMS URL — the Backend column's
 * fallback. An unparseable value is shown verbatim rather than swallowed: it
 * is still what the system recorded, and hiding it would misreport the run
 * as having no backend at all.
 */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function isActiveRunStatus(status: string): boolean {
  return status === "running" || status === "pending" || status === "enrolling";
}

/** Day/time split for the Started column, "Today"/"Oct 26" + "9:21 AM". */
function formatStartedParts(run: Pick<Run, "startedAt">): { day: string; time: string } | null {
  if (!run.startedAt) return null;
  const date = new Date(run.startedAt);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  const day = isToday ? "Today" : date.toLocaleDateString([], { month: "short", day: "numeric" });
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return { day, time };
}

/** "9:21 AM" — the running banner's "Started" time (PD-50-27). */
function formatClockTime(when: string | Date): string {
  return new Date(when).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

interface ActiveRunResponse {
  runId: string;
}

interface RunListResponse {
  runs: Run[];
  total: number;
  page: number;
  limit: number;
}

/**
 * A sortable column's header + aria-sort pair, rendered through
 * `ResponsiveColumn.header`/`ariaSort` rather than a standalone `<th>`
 * component — the shared table owns the `<TableHead>` element now.
 */
function sortableHeader(
  column: SortColumn,
  sortBy: SortColumn,
  sortDir: SortDir,
  onSort: (column: SortColumn) => void,
  align: "left" | "right" = "left",
): { header: React.ReactNode; ariaSort: "ascending" | "descending" | "none" } {
  const isActive = column === sortBy;
  const label = SORT_COLUMNS[column];
  return {
    header: (
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={`Sort by ${label}`}
        className={cn(
          "inline-flex items-center gap-1 cursor-pointer select-none rounded-sm transition-colors duration-200 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
          align === "right" && "justify-end",
        )}
      >
        {label}
        {isActive &&
          (sortDir === "asc" ? (
            <ChevronUp className="h-3 w-3" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          ))}
      </button>
    ),
    ariaSort: isActive ? (sortDir === "asc" ? "ascending" : "descending") : "none",
  };
}

/** The "Run" column: label/scenario name + tag chips, wrapped in the row link. */
function RunCell({
  run,
  activeTagFilters,
  toggleTagFilter,
}: {
  run: Run;
  activeTagFilters: string[];
  toggleTagFilter: (tag: string) => void;
}) {
  // Runs v3.dc.html:51-52 — line 1 is the label, falling back to the
  // scenario name when no label was declared (sans, never mono); line 2 is
  // always the scenario name + short id, in mono — the system-recorded pair
  // never disappears even when a declared label is shown above it.
  const primary = run.label ?? run.scenarioName;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className={cn("block truncate text-fs-body", run.label ? "text-text-1" : "text-text-2")}>
        {primary}
      </span>
      <span className="block truncate font-mono text-fs-caption text-text-4">
        {run.scenarioName}, {run.id.slice(0, 8)}
      </span>
      {run.tags && run.tags.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1.5">
          {run.tags.map(t => (
            <button
              key={t}
              type="button"
              aria-pressed={activeTagFilters.includes(t)}
              onClick={e => {
                e.preventDefault();
                e.stopPropagation();
                toggleTagFilter(t);
              }}
              className="relative z-10 rounded-control bg-surface-3 px-[7px] py-[1px] text-fs-caption text-text-2 hover:bg-line-2"
            >
              {t}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function StartedCell({ run }: { run: Run }) {
  const parts = formatStartedParts(run);
  if (!parts) return <span className="text-text-4">—</span>;
  return (
    <div className="flex flex-col">
      <span className="text-fs-label text-text-1">{parts.day}</span>
      <span className="text-fs-caption text-text-4">{parts.time}</span>
    </div>
  );
}

function ScoreCell({ run }: { run: Run }) {
  const pct = run.score == null ? null : Math.round(run.score * 100);
  return (
    <div className="flex flex-col items-end gap-[5px]">
      <span className="text-fs-body text-text-1">{formatScore(run.score)}</span>
      <span className="relative h-1 w-14 overflow-hidden rounded-full bg-line-2">
        <span className="absolute inset-y-0 left-0 bg-text-3" style={{ width: `${pct ?? 0}%` }} />
      </span>
    </div>
  );
}

/**
 * Backend column (PD-50-07) — mirrors Runs v3.dc.html:59's
 * `bk||(ep?'Not declared':'—')` rule exactly: a declared product+version
 * always wins; absent that, a measured URL renders "Not declared" plus the
 * host; with neither, the shared missing-value em dash.
 */
function BackendCell({ run }: { run: Run }) {
  const declared = run.csmsProduct
    ? [run.csmsProduct, run.csmsVersion].filter(Boolean).join(" ")
    : null;
  if (declared == null && !run.csmsUrl) return <MissingValue className="text-text-4" />;
  return (
    <div className="flex min-w-0 flex-col">
      <span className={cn("block truncate text-fs-label", declared ? "text-text-1" : "text-text-4")}>
        {declared ?? "Not declared"}
      </span>
      {run.csmsUrl && (
        <span className="block truncate font-mono text-fs-caption text-text-4">
          {hostOf(run.csmsUrl)}
        </span>
      )}
    </div>
  );
}

/** The stacked-mode record: checkbox (leading) + link content + badge/score (trailing). */
function StackedRunCell({ run }: { run: Run }) {
  const parts = formatStartedParts(run);
  const primary = run.label ?? run.scenarioName;
  return (
    <div className="flex flex-col gap-1">
      <span
        className={cn(
          "block [overflow-wrap:anywhere] text-fs-body",
          run.label ? "text-text-1" : "text-text-2",
        )}
      >
        {primary}
      </span>
      <span className="block [overflow-wrap:anywhere] font-mono text-fs-caption text-text-4">
        {run.scenarioName}, {run.id.slice(0, 8)}
      </span>
      <span className="text-fs-label text-text-3">
        {run.vcnCount} VCNs, {formatDuration(run.durationSeconds)}
        {parts ? `, ${parts.day}, ${parts.time}` : ""}
      </span>
    </div>
  );
}

export default function RunList() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const qc = useQueryClient();
  // Gates the footer legend (PD-50-26) — the sparkline column itself is
  // gated by its own `minViewport: WIDE_FROM`, which ResponsiveTable already
  // uses to skip calling the column's `cell` below that width.
  const width = useViewportWidth();

  // Running-run banner (PD-50-27): poll for an active run id, then fetch its
  // detail. 404 on /api/runs/active means "nothing running" — not an error.
  const activeRunQuery = useQuery<ActiveRunResponse | null>({
    queryKey: ["/api/runs/active"],
    queryFn: async () => {
      const res = await fetch("/api/runs/active", { credentials: "include" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
    refetchInterval: 10_000,
  });
  const activeRunId = activeRunQuery.data?.runId ?? null;

  const activeRunDetailQuery = useQuery<Run>({
    queryKey: ["/api/runs", activeRunId],
    queryFn: async () => {
      const res = await fetch(`/api/runs/${activeRunId}`, { credentials: "include" });
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    },
    enabled: activeRunId != null,
  });
  const activeRun = activeRunDetailQuery.data ?? null;

  // Elapsed ticks once per second — only while the banner is mounted.
  const [bannerNow, setBannerNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!activeRun) return;
    const id = setInterval(() => setBannerNow(Date.now()), 1000);
    return () => clearInterval(id);
    // Intentionally keyed on the id, not the whole object — a refetch that
    // returns an equal-but-new `activeRun` reference must not restart the tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRun?.id]);
  const elapsedS = activeRun?.startedAt
    ? Math.max(0, Math.floor((bannerNow - new Date(activeRun.startedAt).getTime()) / 1000))
    : 0;

  // Selection state - selectedOrder preserves click order (Phase 14 D-03);
  // selectedSet is the O(1) membership lookup derived from it.
  const [selectedOrder, setSelectedOrder] = React.useState<string[]>([]);
  const selectedSet = React.useMemo(() => new Set(selectedOrder), [selectedOrder]);

  // ── Filter state (RDECL-06) ────────────────────────────────────────────────
  // All three filters are sent to the server. The list is paginated, so
  // filtering the fetched page in the browser would search twenty rows and
  // silently misreport the rest of the history.
  const [search, setSearch] = React.useState("");
  const debouncedSearch = useDebouncedValue(search, SEARCH_DEBOUNCE_MS);
  const [statusFilter, setStatusFilter] = React.useState<string>(STATUS_ANY);

  // Tag filter state lives here rather than in the cell so that toggling a chip
  // in one row re-renders every chip carrying that tag, in every row.
  const [activeTagFilters, setActiveTagFilters] = React.useState<string[]>([]);

  const filtersActive =
    debouncedSearch.trim() !== "" || statusFilter !== STATUS_ANY || activeTagFilters.length > 0;

  function toggleTagFilter(tag: string) {
    setActiveTagFilters(prev =>
      prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag],
    );
  }

  const [sortBy, setSortBy] = React.useState<SortColumn>("startedAt");
  const [sortDir, setSortDir] = React.useState<SortDir>("desc");

  function toggleSort(column: SortColumn) {
    if (column === sortBy) {
      setSortDir(d => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(column);
      setSortDir("desc");
    }
  }

  function clearFilters() {
    setSearch("");
    setStatusFilter(STATUS_ANY);
    setActiveTagFilters([]);
  }

  function toggleSelect(runId: string, checked: boolean) {
    setSelectedOrder(prev =>
      checked ? (prev.includes(runId) ? prev : [...prev, runId]) : prev.filter(id => id !== runId),
    );
  }

  function clearSelection() {
    setSelectedOrder([]);
  }

  function navigateToCompare() {
    if (selectedOrder.length < 2) return;
    const params = new URLSearchParams({ ids: selectedOrder.join(",") });
    navigate(`/runs/compare?${params}`);
  }

  // T-50-06: the run a "Run actions" > Delete click is pending confirmation
  // for — the single shared AlertDialog below is controlled by this, rather
  // than one AlertDialog instance per row.
  const [pendingDelete, setPendingDelete] = React.useState<Run | null>(null);

  const deleteMutation = useMutation({
    mutationFn: (runId: string) =>
      fetch(`/api/runs/${runId}`, { method: "DELETE", credentials: "include" }).then(r => {
        if (!r.ok && r.status !== 204) throw new Error(r.statusText);
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/runs"] });
      toast({ title: "Run deleted" });
      setPendingDelete(null);
    },
    onError: () => {
      toast({ title: "Delete failed", description: "Could not delete the run.", variant: "destructive" });
    },
  });

  // Every parameter that changes the result set is built once and reused as
  // the base query key/string, so the key and the request cannot drift apart.
  // `page`/`limit` are NOT in here — `useInfiniteQuery` owns pagination, and a
  // page number baked into the key would mean every "Load more" click also
  // minted a brand new, unrelated cache entry instead of extending this one.
  const baseQuery = React.useMemo(() => {
    const params = new URLSearchParams();
    if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
    if (statusFilter !== STATUS_ANY) params.set("status", statusFilter);
    for (const tag of activeTagFilters) params.append("tags", tag);
    params.set("sortBy", sortBy);
    params.set("sortDir", sortDir);
    return params.toString();
  }, [debouncedSearch, statusFilter, activeTagFilters, sortBy, sortDir]);

  // PD-50-06: changing any filter/search/sort changes `baseQuery`, which is
  // the entire query key — React Query starts that key fresh at page 1, it
  // does not keep stale later pages from the previous filter around.
  const {
    data,
    isLoading,
    isError,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
  } = useInfiniteQuery<RunListResponse>({
    queryKey: ["/api/runs", baseQuery],
    queryFn: async ({ pageParam }) => {
      const res = await fetch(`/api/runs?${baseQuery}&page=${pageParam}&limit=${PAGE_LIMIT}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(res.statusText);
      return res.json();
    },
    initialPageParam: 1,
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((n, p) => n + p.runs.length, 0);
      return loaded < lastPage.total ? allPages.length + 1 : undefined;
    },
    staleTime: 30_000,
    // Keep the previously loaded pages on screen while a filter change is in
    // flight, so the table does not collapse to a skeleton on every keystroke.
    placeholderData: prev => prev,
  });

  const runs = React.useMemo(() => data?.pages.flatMap(p => p.runs) ?? [], [data]);
  const total = data?.pages[0]?.total ?? 0;

  // Per-status counts for the filter chips (PD-50-05) — five tiny queries,
  // each limit=1 on the existing indexed, org-scoped list query. The chip
  // list is a fixed constant, never built from server data, so calling
  // useQuery in a fixed-length map is safe (same hooks every render).
  const countQueries = STATUS_CHIPS.map(chip =>
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useQuery<RunListResponse>({
      queryKey: ["/api/runs", "count", chip.status ?? "all"],
      queryFn: async () => {
        const params = new URLSearchParams({ limit: "1" });
        if (chip.status) params.set("status", chip.status);
        const res = await fetch(`/api/runs?${params}`, { credentials: "include" });
        if (!res.ok) throw new Error(res.statusText);
        return res.json();
      },
      staleTime: 30_000,
    }),
  );

  // Select-all behavior - Set tracks every currently LOADED row (PD-50-06:
  // with Load more there is no single "current page" any more — select-all
  // selects everything the table has fetched so far).
  const loadedIds = runs.map(r => r.id);
  const allLoadedSelected = loadedIds.length > 0 && loadedIds.every(id => selectedSet.has(id));

  function toggleSelectAllLoaded(checked: boolean) {
    if (checked) {
      // Append any loaded ids not yet selected - preserves click order for
      // previously-selected runs and appends new ones in loaded order.
      setSelectedOrder(prev => {
        const next = [...prev];
        for (const id of loadedIds) {
          if (!next.includes(id)) next.push(id);
        }
        return next;
      });
    } else {
      setSelectedOrder(prev => prev.filter(id => !loadedIds.includes(id)));
    }
  }

  // CompareBar is sticky and in document flow (Plan 50-09) — it no longer
  // needs a dynamic bottom-padding reserve to avoid overlapping the last row.
  const outerClassName = "mx-auto w-full max-w-[var(--content-max)] text-fs-body text-text-1 pb-24";

  // T-50-23/T-50-24: bulk delete fans out to the existing per-run DELETE
  // endpoint (no new backend route) — running/pending/enrolling runs in the
  // selection are skipped client-side and named in the confirm dialog.
  const hasActiveInSelection = runs.some(
    r => selectedSet.has(r.id) && isActiveRunStatus(r.status),
  );
  const canCompare = selectedOrder.length >= 2 && selectedOrder.length <= 4 && !hasActiveInSelection;
  const [bulkDeleteOpen, setBulkDeleteOpen] = React.useState(false);

  const bulkDeleteMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const results = await Promise.allSettled(ids.map(id => fetch(`/api/runs/${id}`, { method: "DELETE", credentials: "include" }).then(r => { if (!r.ok && r.status !== 204) throw new Error(String(r.status)); })));
      return { ids, results };
    },
    onSuccess: ({ ids, results }) => {
      const succeededIds = ids.filter((_, i) => results[i]!.status === "fulfilled");
      const failedCount = ids.length - succeededIds.length;
      setSelectedOrder(prev => prev.filter(id => !succeededIds.includes(id)));
      qc.invalidateQueries({ queryKey: ["/api/runs"] });
      setBulkDeleteOpen(false);
      if (failedCount === 0) {
        toast({ title: `Deleted ${ids.length} run${ids.length === 1 ? "" : "s"}` });
      } else {
        toast({
          title: `Deleted ${succeededIds.length} of ${ids.length} runs`,
          description: `${failedCount} could not be deleted.`,
          variant: "destructive",
        });
      }
    },
    onError: () => {
      toast({ title: "Delete failed", description: "Could not delete the selected runs.", variant: "destructive" });
    },
  });

  function confirmBulkDelete() {
    const ids = selectedOrder.filter(id => {
      const run = runs.find(r => r.id === id);
      return !run || !isActiveRunStatus(run.status);
    });
    bulkDeleteMutation.mutate(ids);
  }

  const columns: ResponsiveColumn<Run>[] = [
    {
      key: "result",
      header: "Result",
      width: "104px",
      cell: run => {
        const result = deriveRunResult(run);
        return <ResultBadge kind={result.kind} label={result.label} />;
      },
    },
    {
      key: "run",
      header: "Run",
      isRowLink: true,
      cell: run => (
        <RunCell run={run} activeTagFilters={activeTagFilters} toggleTagFilter={toggleTagFilter} />
      ),
    },
    {
      key: "sparkline",
      header: "Power vs limit",
      width: "150px",
      minViewport: WIDE_FROM,
      cell: run => <RunSparkline runId={run.id} status={run.status} />,
    },
    {
      key: "score",
      ...sortableHeader("score", sortBy, sortDir, toggleSort, "right"),
      width: "72px",
      align: "right",
      cell: run => <ScoreCell run={run} />,
    },
    {
      key: "vcnCount",
      ...sortableHeader("vcnCount", sortBy, sortDir, toggleSort, "right"),
      width: "60px",
      align: "right",
      cell: run => <span className="tabular-nums">{run.vcnCount}</span>,
    },
    {
      key: "backend",
      header: "Backend",
      width: "150px",
      minViewport: TABLET_BELOW,
      cell: run => <BackendCell run={run} />,
    },
    {
      key: "durationSeconds",
      ...sortableHeader("durationSeconds", sortBy, sortDir, toggleSort, "right"),
      width: "96px",
      align: "right",
      cell: run => <span className="tabular-nums">{formatDuration(run.durationSeconds)}</span>,
    },
    {
      key: "startedAt",
      ...sortableHeader("startedAt", sortBy, sortDir, toggleSort, "left"),
      width: "100px",
      cell: run => <StartedCell run={run} />,
    },
    {
      key: "actions",
      header: "",
      width: "32px",
      // Lifts this cell above the stretched row link (ResponsiveTable's
      // leading column uses the identical `relative z-10` trick) so the
      // kebab button stays clickable instead of being swallowed by the
      // Run column's full-row anchor overlay.
      className: "relative z-10",
      cell: run => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Run actions"
              className="flex h-8 w-8 items-center justify-center gap-[3px] rounded-control hover:bg-line-2"
            >
              <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
              <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
              <span className="h-[3px] w-[3px] rounded-full bg-text-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => navigate(`/runs/${run.id}`)}>Open</DropdownMenuItem>
            {!isActiveRunStatus(run.status) && (
              <DropdownMenuItem
                className="text-status-fail-text focus:text-status-fail-text"
                onClick={() => setPendingDelete(run)}
              >
                Delete
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <div className={outerClassName}>
      <div className="flex items-end gap-6 pt-10">
        <div className="flex flex-col gap-2">
          <h1 className="m-0 text-fs-title font-normal">Runs</h1>
          <span className="text-fs-body text-text-3">
            {data ? `${total} runs` : "Loading..."}
          </span>
        </div>
      </div>

      {/* Running-run banner (Runs v3.dc.html:29-32, PD-50-27). */}
      {activeRun && (
        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3 rounded-panel border border-line-2 bg-surface-1 px-5 py-4">
          <ResultBadge kind="running" label="Running" />
          <div className="flex flex-col gap-0.5">
            <span className="text-fs-panel">{activeRun.scenarioName}</span>
            <span className="text-fs-label text-text-4">
              {activeRun.vcnCount} VCNs, started{" "}
              {activeRun.startedAt ? formatClockTime(activeRun.startedAt) : "—"},{" "}
              {formatDuration(elapsedS)},{" "}
              <span className="font-mono text-fs-caption">{activeRun.id.slice(0, 8)}</span>
            </span>
          </div>
          <Link
            href="/"
            className="ml-auto inline-flex h-10 items-center whitespace-nowrap rounded-control bg-chalk px-4 text-fs-label text-bg-page"
          >
            Open live dashboard
          </Link>
        </div>
      )}

      {/* Filter bar (Runs v3.dc.html:34-37). Stays rendered in the
          zero-results state — it is how the operator gets back. */}
      <div className="flex flex-wrap items-center gap-3 pt-6">
        <div className="flex flex-wrap gap-1.5">
          {STATUS_CHIPS.map((chip, i) => {
            const isActive =
              chip.id === "all" ? statusFilter === STATUS_ANY : statusFilter === chip.status;
            const count = countQueries[i]?.data?.total;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => setStatusFilter(chip.status ?? STATUS_ANY)}
                className={cn(
                  "flex h-10 items-center gap-2 rounded-control border px-3.5 text-fs-label",
                  isActive
                    ? "border-line-4 bg-surface-3 text-text-1"
                    : "border-line-2 bg-transparent text-text-3",
                )}
              >
                {chip.label}
                <span className="text-text-4">{count ?? ""}</span>
              </button>
            );
          })}
          {activeTagFilters.map(tag => (
            <button
              key={tag}
              type="button"
              aria-label={`Remove tag filter ${tag}`}
              onClick={() => toggleTagFilter(tag)}
              className="flex h-10 items-center gap-2 rounded-control border border-line-2 bg-transparent px-3.5 text-fs-label text-text-3"
            >
              {tag}
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path
                  d="M1 1L9 9M9 1L1 9"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          ))}
        </div>
        <label className="ml-auto flex h-10 max-w-[340px] flex-[1_1_260px] items-center gap-2.5 rounded-control border border-line-2 bg-surface-1 px-3.5">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="text-text-4">
            <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M9.5 9.5L13 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span className="sr-only">Search runs</span>
          <input
            aria-label="Search runs"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Label, scenario, backend, run ID"
            className="min-w-0 flex-1 bg-transparent text-fs-label text-text-1 outline-none placeholder:text-text-4"
          />
        </label>
      </div>

      <div className="mt-4 overflow-hidden rounded-panel border border-line-2">
        <ResponsiveTable<Run>
          ariaLabel="Runs"
          columns={columns}
          rows={runs}
          getRowKey={run => run.id}
          rowHref={run => `/runs/${run.id}`}
          leading={{
            header: (
              <Checkbox
                aria-label="Select all on this page"
                checked={allLoadedSelected}
                onCheckedChange={checked => toggleSelectAllLoaded(Boolean(checked))}
              />
            ),
            cell: run => (
              <Checkbox
                aria-label={`Select run ${run.id}`}
                checked={selectedSet.has(run.id)}
                onCheckedChange={checked => toggleSelect(run.id, Boolean(checked))}
              />
            ),
            width: "40px",
          }}
          renderStacked={run => <StackedRunCell run={run} />}
          trailing={run => {
            const result = deriveRunResult(run);
            return (
              <div className="flex flex-col items-end gap-1.5">
                <ResultBadge kind={result.kind} label={result.label} />
                <span className="text-fs-body text-text-1">{formatScore(run.score)}</span>
              </div>
            );
          }}
          isLoading={isLoading}
          isError={isError}
          errorContent="Failed to load runs. Check server connection."
          emptyContent={
            filtersActive ? (
              <>
                <div>No runs match these filters.</div>
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-2 cursor-pointer text-fs-label text-text-3 underline-offset-4 hover:text-text-1 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  Clear filters
                </button>
              </>
            ) : (
              "No runs yet. Go to Scenarios to start one."
            )
          }
          footer={
            <div className="flex flex-wrap items-center gap-2">
              <span>
                Showing {runs.length} of {total} runs
              </span>
              {hasNextPage && (
                <button
                  type="button"
                  disabled={isFetchingNextPage}
                  onClick={() => fetchNextPage()}
                  className="text-fs-label text-text-1 underline underline-offset-4 decoration-line-4"
                >
                  Load more
                </button>
              )}
              {width >= WIDE_FROM && (
                <div className="ml-auto flex items-center gap-1.5">
                  <span className="flex items-center gap-1.5">
                    <span className="h-0 w-3.5 border-t border-dashed border-chalk" aria-hidden="true" />
                    Limit
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-0.5 w-3.5 bg-data-primary" aria-hidden="true" />
                    Metered
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-[7px] w-[7px] rounded-full bg-text-3" aria-hidden="true" />
                    Run stopped early
                  </span>
                </div>
              )}
            </div>
          }
        />

        {/* Persistent, non-hover disclosure (PD-50-07). A tooltip is
            invisible to a screenshot and undiscoverable to a first-time
            reader, so the convention is also stated once, permanently,
            beneath the table. No bold here — font family alone carries the
            declared-vs-system signal. */}
        <p className="border-t border-line-1 px-4 py-2 text-fs-caption text-text-4">
          Labels and backend names are operator-declared and unverified.{" "}
          <span className="font-mono">Monospace</span> text is system-recorded.
        </p>
      </div>

      <AlertDialog open={pendingDelete != null} onOpenChange={open => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete run?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete "{pendingDelete?.scenarioName}" and all associated
              telemetry, metrics, and audit pack files. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-status-fail text-on-status"
              onClick={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {selectedOrder.length === 1 ? "Delete 1 run?" : `Delete ${selectedOrder.length} runs?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the selected runs and all associated telemetry, metrics,
              and audit pack files. This cannot be undone.
              {hasActiveInSelection && " Running runs are skipped."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-status-fail text-on-status"
              onClick={confirmBulkDelete}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <CompareBar
        count={selectedOrder.length}
        note={selectionNote({ count: selectedOrder.length, hasActive: hasActiveInSelection })}
        canCompare={canCompare}
        onClear={clearSelection}
        onCompare={navigateToCompare}
        onDelete={() => setBulkDeleteOpen(true)}
      />
    </div>
  );
}
