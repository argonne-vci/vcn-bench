// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ScenarioList — Phase 50 Plan 06 Task 2 (SCEN-01 / RESP-02).
 *
 * v3 Scenarios list: one search field + tag-chip row filters both the
 * Templates card grid and the My-scenarios table. Templates filter
 * client-side by name (PD-50-22 — search stays server-side for My-scenarios,
 * which is paginated); tag chips filter both sections client-side. The
 * sort control and "Refresh templates" action both carry over unchanged
 * (PD-50-23), restyled as a native select and a quiet text button.
 */
import React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Skeleton } from "@/components/ui/skeleton";
import ScenarioCard from "./ScenarioCard";
import { MyScenariosTable } from "./MyScenariosTable";
import type { RunDefaults } from "./RunFromBuilderModal";
import { useDebounce } from "@/hooks/useDebounce";
import { useViewportWidth, PHONE_BELOW, TABLET_BELOW } from "@/hooks/useViewportWidth";
import { cn } from "@/lib/utils";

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

interface ScenariosResponse {
  scenarios: Scenario[];
  total: number;
}

type SortBy = "updatedAt" | "name" | "vcn_count";

function CardSkeleton() {
  return (
    <div className="rounded-panel border border-line-2 bg-surface-1 p-4 space-y-2">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

/** Case-insensitive substring match; an empty search matches everything. */
function matchesSearch(name: string, search: string): boolean {
  const trimmed = search.trim();
  if (!trimmed) return true;
  return name.toLowerCase().includes(trimmed.toLowerCase());
}

function TagChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "h-10 rounded-control border px-3.5 text-fs-label",
        active ? "border-line-4 bg-surface-3 text-text-1" : "border-line-2 text-text-3",
      )}
    >
      {label}
    </button>
  );
}

export default function ScenarioList() {
  const qc = useQueryClient();
  const width = useViewportWidth();
  const [search, setSearch] = React.useState("");
  const [activeTag, setActiveTag] = React.useState<string | null>(null);
  const [sortBy, setSortBy] = React.useState<SortBy>("updatedAt");

  // MEDIUM-1 (28-REVIEWS.md): sortDir is derived from sortBy and included in both the queryKey and
  // URLSearchParams so the TanStack cache key fully reflects every server-side parameter. If a future
  // phase adds a direction toggle, this becomes React state and both consumers (queryKey + queryFn)
  // already reference it.
  const sortDir: "asc" | "desc" = sortBy === "name" ? "asc" : "desc";

  const debouncedSearch = useDebounce(search, 300);

  // Templates section
  const { data: templatesData, isLoading: templatesLoading } = useQuery<ScenariosResponse>({
    queryKey: ["scenarios", { isTemplate: true }],
    queryFn: () =>
      fetch("/api/scenarios/db?isTemplate=true", { credentials: "include" })
        .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); }),
  });

  // Seed mutation — runs if templates are empty
  const seedMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/scenarios/seed-templates").then(r => r.json()),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["scenarios", { isTemplate: true }] });
    },
  });

  React.useEffect(() => {
    if (
      templatesData &&
      templatesData.scenarios.length === 0 &&
      !seedMutation.isPending &&
      !seedMutation.isSuccess
    ) {
      seedMutation.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pre-existing, unrelated to this plan
  }, [templatesData]);

  // My Scenarios section — always refetch on mount so navigating back from the
  // builder reflects saves/deletes that happened while this component was unmounted.
  // queryKey includes debouncedSearch, sortBy, AND sortDir so the cache key reflects
  // every parameter sent to the server (MEDIUM-1 in 28-REVIEWS.md). PD-50-22: this
  // stays server-side by name — the list is paginated, so a client-side filter would
  // silently search only the first page.
  const { data: userScenariosData, isLoading: userScenariosLoading } = useQuery<ScenariosResponse>({
    queryKey: ["scenarios", { isTemplate: false, search: debouncedSearch, sortBy, sortDir }],
    queryFn: () => {
      const params = new URLSearchParams();
      params.set("isTemplate", "false");
      if (debouncedSearch.trim()) {
        params.set("search", debouncedSearch.trim());
      }
      params.set("sortBy", sortBy);
      params.set("sortDir", sortDir);
      return fetch(`/api/scenarios/db?${params}`, { credentials: "include" })
        .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); });
    },
    refetchOnMount: "always",
  });

  // PD-50-22: tag chips filter both sections — collect every tag across both.
  const allTags = React.useMemo(() => {
    const tags = new Set<string>();
    templatesData?.scenarios.forEach(s => s.tags?.forEach(t => tags.add(t)));
    userScenariosData?.scenarios.forEach(s => s.tags?.forEach(t => tags.add(t)));
    return Array.from(tags).sort();
  }, [templatesData, userScenariosData]);

  // My-scenarios: server already applied the name search; only the tag filter
  // remains client-side (Pitfall 4).
  const filteredUserScenarios = React.useMemo(() => {
    const scenarios = userScenariosData?.scenarios ?? [];
    return activeTag ? scenarios.filter(s => s.tags?.includes(activeTag)) : scenarios;
  }, [userScenariosData, activeTag]);

  // Templates: filtered entirely client-side (name + tag) — PD-50-22.
  const filteredTemplates = React.useMemo(() => {
    const scenarios = templatesData?.scenarios ?? [];
    return scenarios.filter(
      s => matchesSearch(s.name, search) && (!activeTag || (s.tags?.includes(activeTag) ?? false)),
    );
  }, [templatesData, search, activeTag]);

  const templateGridColumns =
    width < PHONE_BELOW
      ? "minmax(0,1fr)"
      : width < TABLET_BELOW
        ? "repeat(2,minmax(0,1fr))"
        : "repeat(3,minmax(0,1fr))";

  const hasActiveFilter = Boolean(search.trim() || activeTag);
  const myScenariosEmptyCopy = hasActiveFilter
    ? "No saved scenarios match this search."
    : "No saved scenarios yet.";

  // Templates hides entirely when nothing matches (but not while still loading).
  const showTemplates = templatesLoading || filteredTemplates.length > 0;

  return (
    <div className="flex flex-col">
      {/* Shared search + tag filter row */}
      <div className="flex flex-wrap items-center gap-3 pt-6">
        <label className="flex h-10 flex-[1_1_280px] items-center gap-2 rounded-control border border-line-2 bg-surface-1 px-3.5">
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="h-4 w-4 flex-none text-text-4"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
          >
            <circle cx="7" cy="7" r="5" />
            <line x1="11" y1="11" x2="14.5" y2="14.5" strokeLinecap="round" />
          </svg>
          <input
            aria-label="Search scenarios"
            placeholder="Scenario name"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full min-w-0 border-0 bg-transparent p-0 text-fs-label text-text-1 outline-none placeholder:text-text-4"
          />
        </label>
        {allTags.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <TagChip label="All" active={activeTag === null} onClick={() => setActiveTag(null)} />
            {allTags.map(tag => (
              <TagChip
                key={tag}
                label={tag}
                active={activeTag === tag}
                onClick={() => setActiveTag(prev => (prev === tag ? null : tag))}
              />
            ))}
          </div>
        )}
      </div>

      {/* Templates section */}
      {showTemplates && (
        <section className="flex flex-col gap-5 pt-12">
          <div className="flex items-center gap-3">
            <h2 className="m-0 text-fs-section font-normal">Templates</h2>
            <button
              type="button"
              onClick={() => seedMutation.mutate()}
              disabled={seedMutation.isPending}
              className="ml-auto text-fs-label text-text-3 underline-offset-4 hover:underline"
            >
              Refresh templates
            </button>
          </div>
          <div className="grid gap-4" style={{ gridTemplateColumns: templateGridColumns }}>
            {templatesLoading
              ? Array.from({ length: 3 }, (_, i) => <CardSkeleton key={i} />)
              : filteredTemplates.map(s => <ScenarioCard key={s.id} scenario={s} />)}
          </div>
        </section>
      )}

      {/* My scenarios section */}
      <section className="flex flex-col gap-5 pt-14">
        <div className="flex items-center gap-3">
          <h2 className="m-0 text-fs-section font-normal">My scenarios</h2>
          <select
            aria-label="Sort scenarios"
            value={sortBy}
            onChange={e => setSortBy(e.target.value as SortBy)}
            className="ml-auto h-10 rounded-control border border-line-2 bg-surface-1 px-3 text-fs-label text-text-1"
          >
            <option value="updatedAt">Last modified</option>
            <option value="name">Name A–Z</option>
            <option value="vcn_count">VCN count</option>
          </select>
        </div>
        <MyScenariosTable
          scenarios={filteredUserScenarios}
          isLoading={userScenariosLoading}
          emptyContent={myScenariosEmptyCopy}
        />
      </section>
    </div>
  );
}
