// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FleetEvModelPicker — controlled per-VCN EV model picker for the scenario
 * builder. Plan 15-08 / FLEET-05. Restyled to the v3 EV models tab body in
 * Plan 51-05 (BUILD-01, reference `Scenario Builder v4.dc.html` lines
 * 145-153).
 *
 * This component is a port of the JSX subtree previously under the "Fleet
 * Models" tab in client/src/pages/configure.tsx. The differences vs.
 * configure.tsx:
 *
 *   - No internal localStorage — state is fully controlled by the parent
 *     via `evModelConfig` + `onChange`.
 *   - No Tabs wrapper — rendered inline in the builder's bottom tabs.
 *   - `models` + `modelsLoading` are injected by the parent (the builder
 *     already fetches /api/models for the per-VCN max-power derivation
 *     in Plan 15-04 HARD-06; we reuse that query rather than fetching
 *     twice).
 *
 * Configure.tsx is intentionally NOT modified here — HARD-04/05 in Plan 03
 * still owns that surface. The picker that lives here is the parallel
 * builder-side surface.
 *
 * Chip semantics (review finding 51-05 MEDIUM): a Radix Checkbox renders a
 * `<button role="checkbox">`, so it cannot be nested inside a `<label>`
 * without creating invalid interactive nesting. Each model-pool chip is
 * instead a sibling pair — a visually-hidden Checkbox (`peer sr-only`)
 * followed by a `<label htmlFor={same id}>` carrying the chip look. Clicking
 * the label activates the checkbox (native `for` behavior) exactly once; the
 * focus ring lives on `peer-focus-visible` on the label.
 */
import React, { useEffect, useMemo, useState } from "react";
import { ArrowUpDown, ArrowUp, ArrowDown, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { useViewportWidth, TABLET_BELOW } from "@/hooks/useViewportWidth";
import {
  type EvModelConfig,
  type ModelEntry,
  buildDistributionSummary,
  randomizeModels,
} from "@/lib/evModels";

type SortKey = keyof ModelEntry;
type SortDir = "asc" | "desc";

function sortModels(models: ModelEntry[], key: SortKey, dir: SortDir): ModelEntry[] {
  return [...models].sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    const cmp =
      typeof av === "string"
        ? (av as string).localeCompare(bv as string)
        : (av as number) - (bv as number);
    return dir === "asc" ? cmp : -cmp;
  });
}

export interface FleetEvModelPickerProps {
  vcnCount: number;
  evModelConfig: EvModelConfig;
  onChange: (cfg: EvModelConfig) => void;
  models: ModelEntry[];
  modelsLoading: boolean;
}

export function FleetEvModelPicker({
  vcnCount,
  evModelConfig,
  onChange,
  models,
  modelsLoading,
}: FleetEvModelPickerProps) {
  const vw = useViewportWidth();

  // ── Local UI-only state (browser sort/search, randomize seed, etc.) ──────
  // These don't affect evModelConfig and are not persisted anywhere.
  const [modelSearch, setModelSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("displayName");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [selectedModelRow, setSelectedModelRow] = useState<string | null>(null);
  const [selectedVcns, setSelectedVcns] = useState<Set<number>>(new Set());
  const [randomizeSeedInput, setRandomizeSeedInput] = useState("");
  const [randomizePool, setRandomizePool] = useState<Set<string>>(new Set());
  const [distributionSummary, setDistributionSummary] = useState<string | null>(null);

  // Default the randomize pool to all models once they load.
  useEffect(() => {
    if (models.length > 0 && randomizePool.size === 0) {
      setRandomizePool(new Set(models.map((m) => m.name)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models]);

  // ── Filter + sort ─────────────────────────────────────────────────────────
  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const filtered = q
      ? models.filter((m) => m.displayName.toLowerCase().includes(q))
      : models;
    return sortModels(filtered, sortKey, sortDir);
  }, [models, modelSearch, sortKey, sortDir]);

  function handleSortClick(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  }

  function SortIndicator({ col }: { col: SortKey }) {
    if (sortKey !== col) {
      return <ArrowUpDown className="ml-1 inline h-3 w-3 opacity-40" aria-hidden="true" />;
    }
    return sortDir === "asc" ? (
      <ArrowUp className="ml-1 inline h-3 w-3" aria-hidden="true" />
    ) : (
      <ArrowDown className="ml-1 inline h-3 w-3" aria-hidden="true" />
    );
  }

  // ── Override helpers ──────────────────────────────────────────────────────
  function getVcnModel(i: number): string {
    return evModelConfig.overrides[String(i)] ?? evModelConfig.default;
  }
  function getVcnBadge(i: number): "default" | "override" | "randomized" {
    const isRandomized = evModelConfig.seed !== null && evModelConfig.pool !== null;
    if (isRandomized && String(i) in evModelConfig.overrides) return "randomized";
    if (String(i) in evModelConfig.overrides) return "override";
    return "default";
  }
  function assignModelToSelectedVcns() {
    if (!selectedModelRow || selectedVcns.size === 0) return;
    const next = { ...evModelConfig.overrides };
    for (const i of selectedVcns) next[String(i)] = selectedModelRow;
    onChange({ ...evModelConfig, overrides: next, seed: null, pool: null });
    setSelectedVcns(new Set());
    setDistributionSummary(null);
  }
  function revertVcn(i: number) {
    const next = { ...evModelConfig.overrides };
    delete next[String(i)];
    onChange({ ...evModelConfig, overrides: next });
    setDistributionSummary(null);
  }
  function resetAllOverrides() {
    onChange({ ...evModelConfig, overrides: {}, seed: null, pool: null });
    setSelectedVcns(new Set());
    setDistributionSummary(null);
  }

  // ── Randomize (mulberry32 via randomizeModels) ────────────────────────────
  // WR-06: handleRandomize REPLACES all overrides with a fresh randomized set
  // (not a merge). This means "randomized" badge is always correct for VCNs
  // in overrides when seed/pool are non-null — any prior manual override is
  // cleared when randomize runs again. getVcnBadge relies on this invariant:
  // if seed/pool are set, every override entry originated from the randomize call.
  function handleRandomize() {
    const pool = Array.from(randomizePool);
    if (pool.length === 0) return;
    const seedVal =
      randomizeSeedInput.trim() !== "" ? parseInt(randomizeSeedInput.trim(), 10) : undefined;
    const { overrides, actualSeed } = randomizeModels(vcnCount, pool, seedVal);
    onChange({ default: evModelConfig.default, overrides, seed: actualSeed, pool });
    setRandomizeSeedInput(String(actualSeed));
    setDistributionSummary(buildDistributionSummary(overrides));
  }

  // ── Counts ────────────────────────────────────────────────────────────────
  const overrideCount = Object.keys(evModelConfig.overrides).length;
  const isRandomized = evModelConfig.seed !== null && evModelConfig.pool !== null;
  const defaultCount = Math.max(0, vcnCount - overrideCount);

  return (
    <div className="flex min-w-0 max-w-[1200px] flex-col gap-8">
      <div
        className="grid gap-8"
        style={{ gridTemplateColumns: vw < TABLET_BELOW ? "minmax(0,1fr)" : "360px minmax(0,1fr)" }}
      >
        {/* Cohort default */}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="fleet-ev-cohort-default" className="text-fs-label text-text-3">
            Cohort default
          </Label>
          {modelsLoading ? (
            <Skeleton className="h-10 w-full" />
          ) : (
            <Select
              value={evModelConfig.default}
              onValueChange={(val) => onChange({ ...evModelConfig, default: val })}
            >
              <SelectTrigger
                id="fleet-ev-cohort-default"
                className="h-10 rounded-control border-line-2 bg-surface-1 text-fs-label"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {models.map((m) => (
                  <SelectItem key={m.name} value={m.name}>
                    {m.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <p className="text-fs-caption text-text-4">
            {vcnCount} VCN{vcnCount !== 1 ? "s" : ""}: {defaultCount} default
            {overrideCount > 0 && `, ${overrideCount} override${overrideCount !== 1 ? "s" : ""}`}
            {isRandomized && ", randomized"}
          </p>
        </div>

        {/* Model pool for randomize — FLEET-12 (D-15): sits beside the cohort
            default so users randomize first, then inspect or override
            individual assignments. */}
        <div className="flex flex-col gap-2.5">
          <div className="flex items-baseline gap-3">
            <span className="text-fs-label text-text-3">Random pool</span>
            <span className="text-fs-caption text-text-4">
              {randomizePool.size} of {models.length} models selected
            </span>
          </div>
          <div className="flex flex-wrap gap-x-1.5 gap-y-4">
            {models.map((m) => {
              const inPool = randomizePool.has(m.name);
              const id = `fleet-pool-${m.name}`;
              return (
                <div key={m.name} className="relative inline-flex">
                  <Checkbox
                    id={id}
                    checked={inPool}
                    onCheckedChange={(checked) => {
                      setRandomizePool((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(m.name);
                        else next.delete(m.name);
                        return next;
                      });
                    }}
                    className="peer sr-only"
                  />
                  <label
                    htmlFor={id}
                    className={`relative inline-flex min-w-11 cursor-pointer items-center rounded-control border px-2.5 py-1 text-fs-caption before:absolute before:inset-x-0 before:-inset-y-2 before:content-[''] peer-focus-visible:ring-2 peer-focus-visible:ring-chalk ${
                      inPool
                        ? "border-line-4 bg-surface-3 text-text-1"
                        : "border-line-2 bg-transparent text-text-4"
                    }`}
                  >
                    {m.displayName}
                  </label>
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2">
            <Input
              type="number"
              placeholder="Seed (random if blank)"
              value={randomizeSeedInput}
              onChange={(e) => setRandomizeSeedInput(e.target.value)}
              className="h-10 w-[220px] max-w-full rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
            />
            <button
              type="button"
              onClick={handleRandomize}
              disabled={randomizePool.size === 0}
              className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2 disabled:opacity-50"
            >
              Randomize
            </button>
          </div>
          {distributionSummary && (
            <p className="text-fs-caption leading-relaxed text-text-4">
              Distribution: {distributionSummary}
            </p>
          )}
        </div>
      </div>

      {/* Model-browser table, relabeled per the reference — FLEET-12 (D-15) */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="m-0 text-fs-panel font-normal">Model specs</h3>
          <span className="text-fs-label text-text-4">
            What the physics model uses for each vehicle
          </span>
        </div>
        <Input
          placeholder="Search models..."
          value={modelSearch}
          onChange={(e) => setModelSearch(e.target.value)}
          className="h-10 w-[220px] max-w-full rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
        {modelsLoading ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <div className="min-w-0 max-w-full overflow-x-auto rounded-panel border border-line-2">
            <div className="max-h-[320px] min-w-[720px] overflow-y-auto">
              <table className="w-full text-fs-label tabular-nums">
                <thead className="sticky top-0 z-10 bg-surface-2 text-fs-caption text-text-4">
                  <tr>
                    {([
                      ["displayName", "Model", "left"],
                      ["capacityKwh", "Battery kWh", "right"],
                      ["maxChargeA", "Max A", "right"],
                      ["maxPowerKw", "Max kW", "right"],
                      ["rampRateUpAPerS", "Ramp up", "right"],
                      ["rampRateDownAPerS", "Ramp down", "right"],
                      ["latencyUpS", "Latency up", "right"],
                      ["latencyDownS", "Latency down", "right"],
                    ] as const).map(([col, label, align]) => (
                      <th
                        key={col}
                        className={`whitespace-nowrap px-1.5 py-1 font-medium ${
                          align === "right" ? "text-right" : "text-left"
                        }`}
                        aria-sort={sortKey === col ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                      >
                        <button
                          type="button"
                          onClick={() => handleSortClick(col)}
                          className="inline-flex items-center rounded-sm font-medium hover:text-text-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk"
                        >
                          {label}
                          <SortIndicator col={col} />
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredModels.map((m) => (
                    <tr
                      key={m.name}
                      className={`cursor-pointer border-t border-line-1 transition-colors duration-200 hover:bg-surface-1 ${
                        selectedModelRow === m.name
                          ? "bg-surface-3 shadow-[inset_0_0_0_1px_var(--line-4)]"
                          : ""
                      }`}
                      onClick={() =>
                        setSelectedModelRow((prev) => (prev === m.name ? null : m.name))
                      }
                    >
                      <td className="px-1.5 py-0.5 font-medium">
                        <button
                          type="button"
                          aria-pressed={selectedModelRow === m.name}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedModelRow((prev) => (prev === m.name ? null : m.name));
                          }}
                          className="rounded-sm text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk"
                        >
                          {m.displayName}
                        </button>
                      </td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.capacityKwh}</td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">
                        {(Math.ceil(m.maxChargeA * 10) / 10).toFixed(1)}
                      </td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.maxPowerKw}</td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.rampRateUpAPerS}</td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.rampRateDownAPerS}</td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.latencyUpS}</td>
                      <td className="px-1.5 py-0.5 text-right text-text-2">{m.latencyDownS}</td>
                    </tr>
                  ))}
                  {filteredModels.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-2 py-3 text-center text-text-4">
                        No models match search
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {selectedModelRow && (
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-fs-caption text-text-4">
              Selected: <span className="font-medium text-text-1">{selectedModelRow.replace(/_/g, " ")}</span>
            </p>
            {selectedVcns.size > 0 && (
              <button
                type="button"
                onClick={assignModelToSelectedVcns}
                className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
              >
                Assign to {selectedVcns.size} VCN{selectedVcns.size !== 1 ? "s" : ""}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Per-VCN override list */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <h3 className="text-fs-caption text-text-4">
            VCN assignments ({overrideCount} override{overrideCount !== 1 ? "s" : ""})
          </h3>
          {overrideCount > 0 && (
            <button
              type="button"
              className="text-fs-caption text-text-4 underline hover:text-text-1"
              onClick={resetAllOverrides}
            >
              Reset all
            </button>
          )}
        </div>
        <div className="max-h-[480px] overflow-y-auto rounded-panel border border-line-2">
          {Array.from({ length: vcnCount }, (_, i) => {
            const model = getVcnModel(i);
            const badge = getVcnBadge(i);
            const isSelected = selectedVcns.has(i);
            return (
              <div
                key={i}
                className={`flex min-h-11 items-center gap-2 border-t border-line-1 px-3 py-0 text-fs-label first:border-t-0 hover:bg-surface-1 ${
                  isSelected ? "bg-surface-3" : ""
                }`}
              >
                <Checkbox
                  aria-label={`Select VCN ${i}`}
                  checked={isSelected}
                  onCheckedChange={(checked) => {
                    setSelectedVcns((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(i);
                      else next.delete(i);
                      return next;
                    });
                  }}
                />
                <span className="w-12 shrink-0 font-mono text-fs-caption text-text-4">
                  VCN {i}
                </span>
                <span className="flex-1 truncate">{model.replace(/_/g, " ")}</span>
                <span
                  className={`shrink-0 rounded-[3px] px-1.5 py-0.5 text-fs-caption font-medium capitalize ${
                    badge === "default"
                      ? "bg-surface-3 text-text-3"
                      : badge === "randomized"
                        ? "border border-line-3 text-text-2"
                        : "bg-line-2 text-text-1"
                  }`}
                >
                  {badge}
                </span>
                {badge !== "default" && (
                  <button
                    type="button"
                    className="inline-flex h-11 w-11 items-center justify-center text-text-3 hover:text-status-fail-text"
                    onClick={() => revertVcn(i)}
                    aria-label={`Revert VCN ${i} to default`}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
