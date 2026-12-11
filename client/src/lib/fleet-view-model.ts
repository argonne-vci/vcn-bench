// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * fleet-view-model.ts — Plan 49-09 Task 2. Pure derivations backing the
 * Live Dashboard's fleet view: the real six VCN states mapped onto the
 * reference's six visual slots (STATE_VISUALS), a VCN→EV-model map, grouping
 * active VCNs by model (worst group first), the per-VCN limit summary, and
 * per-VCN bar-segment tones. No React — Tailwind class strings are data
 * here, consumed directly by `fleet-view.tsx`.
 *
 * Thresholds cite `Live Dashboard v5.dc.html:340-343` (the reference's own
 * `gs`/`cols` derivation): excess = sum of max(0, err - 5% of that VCN's
 * limit); a group is "bad" when excess exceeds half the group's median
 * limit; groups render worst-excess-first.
 */
import type { VcnStateSlice } from "@/types/dashboard";
import type { ModelEntry } from "@/lib/evModels";

/**
 * The label to show a user for a VCN, matching the `vcn_<index>` convention
 * the Scenario Builder already uses (cbid_overrides keys, timeline targets)
 * instead of the runtime-generated `vcn_<hash>` id. Falls back to the real
 * id when no cohort index is known (e.g. a run recorded before this field
 * existed). Never use this for data correlation — only for display text.
 */
export function displayVcnId(vcnId: string, cohortIndex: number | null | undefined): string {
  return typeof cohortIndex === "number" ? `vcn_${cohortIndex}` : vcnId;
}

/**
 * The "Charging"/Active VCN-status colour — 49-UI-SPEC.md Color section,
 * resolved inconsistency #7: not a near-duplicate of any declared token
 * (sits between --line-4 and --text-4), kept as a screen-local literal
 * rather than added to tokens.css or collapsed into an existing token,
 * because doing either would make two of the six VCN states visually
 * indistinguishable in the state grid/legend. The only hex literal in this
 * module.
 */
export const CHARGING_STATE_COLOR = "#6b6461";

/**
 * Tailwind's content scanner reads these files as plain text to find class
 * names — it can't evaluate `` `bg-[${CHARGING_STATE_COLOR}]` ``, so that
 * interpolated form never gets a generated CSS rule and silently renders
 * nothing (background-color: transparent). The literal strings below MUST
 * stay in sync with CHARGING_STATE_COLOR by hand; fleet-view-model.test.ts
 * asserts the hex value so a future edit here can't drift unnoticed.
 */

export interface StateVisual {
  label: string;
  fillClass: string;
  ringClass?: string;
  textClass: string;
  description: string;
}

/**
 * The six real VcnStateSlice.state values (vcn_runtime/vcn.js), mapped onto
 * the reference's six visual slots per planner decision PD-04: Active, not
 * "Charging" — the runtime's own state name, carrying the reference's
 * Charging visual.
 */
export const STATE_VISUALS: Record<string, StateVisual> = {
  active: {
    label: "Active",
    fillClass: "bg-[#6b6461]",
    textClass: "text-text-1",
    description: "Session running, drawing power.",
  },
  finishing: {
    label: "Finishing",
    fillClass: "bg-line-4",
    textClass: "text-text-1",
    description: "Session winding down.",
  },
  enrolled: {
    label: "Enrolled",
    fillClass: "bg-line-2",
    textClass: "text-text-1",
    description: "Booted and authorized, no session yet.",
  },
  idle: {
    label: "Idle",
    fillClass: "bg-transparent",
    ringClass: "shadow-[inset_0_0_0_1.5px_#6b6461]",
    textClass: "text-text-1",
    description: "Not connected yet.",
  },
  error: {
    label: "Error",
    fillClass: "bg-status-fail",
    textClass: "text-status-fail-text",
    description: "Bench or station error. See Anomalies.",
  },
  offline: {
    label: "Offline",
    fillClass: "bg-transparent",
    ringClass: "shadow-[inset_0_0_0_1.5px_var(--status-warn)]",
    textClass: "text-status-warn",
    description: "Disconnected from the CSMS.",
  },
};

/** Median of a non-empty, already-value array; 0 for an empty input. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export interface EvModelConfigLike {
  default?: string;
  overrides?: Record<string, string>;
  vcnIds?: string[];
}

/**
 * A VCN→EV-model-name map. The run's own `evModelConfig` (default + index-
 * keyed overrides + the vcnIds the index maps to) is authoritative when
 * present; a scorecard-sourced `vcn_model_map` (Map or plain object) is the
 * fallback for a run with no evModelConfig. Neither source gives an empty
 * map.
 */
export function buildVcnModelMap(
  evModelConfig: EvModelConfigLike | null | undefined,
  scorecardMap?: Map<string, string> | Record<string, string> | null,
): Map<string, string> {
  const map = new Map<string, string>();

  if (evModelConfig?.vcnIds && evModelConfig.default) {
    evModelConfig.vcnIds.forEach((vcnId, index) => {
      const override = evModelConfig.overrides?.[String(index)];
      map.set(vcnId, override ?? evModelConfig.default!);
    });
    return map;
  }

  if (scorecardMap) {
    if (scorecardMap instanceof Map) {
      for (const [vcnId, model] of scorecardMap) map.set(vcnId, model);
    } else {
      for (const [vcnId, model] of Object.entries(scorecardMap)) map.set(vcnId, model);
    }
  }

  return map;
}

/** The ModelEntry displayName when found in `models`, else a humanized fallback (underscores to spaces). */
export function modelDisplayName(name: string, models?: ModelEntry[] | null): string {
  const found = models?.find((m) => m.name === name);
  if (found) return found.displayName;
  return name.replace(/_/g, " ");
}

export interface VcnModelGroup {
  model: string;
  vcns: { vcn: VcnStateSlice; errKw: number }[];
  excessKw: number;
  bad: boolean;
  medianLimitKw: number;
}

/**
 * Active VCNs grouped by EV model, each group's VCNs sorted by (metered -
 * limit) descending, groups sorted by excess descending (worst first). With
 * an empty `modelMap`, every active VCN forms one group labelled "All
 * VCNs" (no model data to group by).
 */
export function groupActiveVcnsByModel(
  vcns: VcnStateSlice[],
  modelMap: Map<string, string>,
): VcnModelGroup[] {
  const active = vcns.filter((v) => v.state === "active");
  const useAllVcns = modelMap.size === 0;

  const byModel = new Map<string, { vcn: VcnStateSlice; errKw: number }[]>();
  for (const vcn of active) {
    const metered = vcn.meterPowerKw ?? vcn.powerKw;
    const errKw = metered - vcn.setpointKw;
    const key = useAllVcns ? "All VCNs" : (modelMap.get(vcn.vcnId) ?? "Unknown");
    const list = byModel.get(key) ?? [];
    list.push({ vcn, errKw });
    byModel.set(key, list);
  }

  const groups: VcnModelGroup[] = [];
  for (const [model, entries] of byModel) {
    entries.sort((a, b) => b.errKw - a.errKw);
    const limits = entries.map((e) => e.vcn.setpointKw);
    const medianLimitKw = median(limits);
    let excessKw = 0;
    for (const e of entries) {
      const threshold = e.vcn.setpointKw * 0.05;
      excessKw += Math.max(0, e.errKw - threshold);
    }
    const bad = excessKw > medianLimitKw * 0.5;
    groups.push({ model, vcns: entries, excessKw, bad, medianLimitKw });
  }

  groups.sort((a, b) => b.excessKw - a.excessKw);
  return groups;
}

export interface PerVcnLimitSummary {
  valueKw: number;
  explanation: string;
}

/**
 * The per-VCN limit value shown beside the fleet chart's dashed limit line:
 * the shared value (fleet limit ÷ active count) when every active VCN has
 * the same limit, else the median with a generic explanation.
 */
export function perVcnLimitSummary(
  activeVcns: VcnStateSlice[],
  totalSetpointKw: number,
): PerVcnLimitSummary {
  const n = activeVcns.length;
  if (n === 0) {
    return { valueKw: 0, explanation: "No active VCNs." };
  }

  const limits = activeVcns.map((v) => v.setpointKw);
  const allEqual = limits.every((l) => l === limits[0]);
  if (allEqual) {
    const value = totalSetpointKw / n;
    return {
      valueKw: value,
      explanation: `Fleet limit ${totalSetpointKw.toFixed(2)} kW divided by ${n} active VCNs is ${value.toFixed(2)} kW each.`,
    };
  }

  return {
    valueKw: median(limits),
    explanation: `Median of ${n} active VCNs' limits.`,
  };
}

export interface VcnBarSegment {
  baseKw: number;
  overKw: number;
  tone: "normal" | "warn" | "fail";
}

/**
 * The grouped-bar-chart column for one VCN: an under-limit base segment and
 * an over-limit segment, toned fail (a rejected SetChargingProfile) over
 * warn (more than 5% over its own limit) over normal.
 */
export function vcnBarSegments(vcn: VcnStateSlice, rejected: boolean): VcnBarSegment {
  const metered = vcn.meterPowerKw ?? vcn.powerKw;
  const limitKw = vcn.setpointKw;
  const baseKw = Math.min(metered, limitKw);
  const overKw = Math.max(0, metered - limitKw);
  const threshold = limitKw * 0.05;

  let tone: VcnBarSegment["tone"] = "normal";
  if (rejected) {
    tone = "fail";
  } else if (overKw > threshold) {
    tone = "warn";
  }

  return { baseKw, overKw, tone };
}

export interface StateCountEntry {
  key: string;
  label: string;
  count: number;
}

/** All six STATE_VISUALS states in order, including states with a zero count. */
export function orderedStateCounts(stateCounts: Record<string, number>): StateCountEntry[] {
  return Object.entries(STATE_VISUALS).map(([key, visual]) => ({
    key,
    label: visual.label,
    count: stateCounts[key] ?? 0,
  }));
}

/** Grid-cell columns for the VCN state grid: 50 at 1,000+ VCNs, else 30. */
export function gridColumns(n: number): number {
  return n >= 1000 ? 50 : 30;
}
