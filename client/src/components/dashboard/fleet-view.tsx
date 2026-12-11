// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * fleet-view.tsx — Plan 49-09 Task 3. The grouped-by-model fleet chart, the
 * VCN state grid + legend, the fleet summary panel, and the selection chip
 * that ties them together. Built from `Live Dashboard v5.dc.html` lines
 * 96-104, 123-134, 155-158, 168-171 and the embedded `Component` JS's
 * `gs`/`cols`/`cells`/`states` derivation (lines 115-124, 334-343, 380).
 *
 * Every clickable element here is a real `<button type="button">` —
 * A11Y-01's conversion of the reference's `<div onClick>` bar columns, group
 * labels, state-grid cells, and the selection chip's `×`.
 */
import React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MissingValue } from "@/components/missing-value";
import { formatCount } from "@/lib/format";
import { niceTicks } from "@/lib/chart-theme";
import { classifyMessage, messageValue } from "@/lib/anomalies";
import {
  STATE_VISUALS,
  gridColumns,
  vcnBarSegments,
  displayVcnId,
  type StateCountEntry,
  type VcnModelGroup,
  type PerVcnLimitSummary,
} from "@/lib/fleet-view-model";
import type { VcnStateSlice, OcppMessage } from "@/types/dashboard";

export type FleetSelection = { kind: "vcn"; vcnId: string } | { kind: "group"; model: string } | null;

function isVcnDimmed(selection: FleetSelection, vcnId: string, groupModel: string): boolean {
  if (!selection) return false;
  if (selection.kind === "vcn") return selection.vcnId !== vcnId;
  return selection.model !== groupModel;
}

function isGroupDimmed(selection: FleetSelection, groupModel: string, groups: VcnModelGroup[]): boolean {
  if (!selection) return false;
  if (selection.kind === "group") return selection.model !== groupModel;
  const owningGroup = groups.find((g) => g.vcns.some((v) => v.vcn.vcnId === selection.vcnId));
  return (owningGroup?.model ?? null) !== groupModel;
}

export interface FleetGroupsChartProps {
  groups: VcnModelGroup[];
  perVcnLimit: PerVcnLimitSummary;
  rejected: Set<string>;
  selection: FleetSelection;
  onSelectVcn: (vcnId: string) => void;
  onSelectGroup: (model: string) => void;
  onHoverVcn: (vcnId: string | null) => void;
  modelLabel: (model: string) => string;
}

export function FleetGroupsChart({
  groups,
  perVcnLimit,
  rejected,
  selection,
  onSelectVcn,
  onSelectGroup,
  onHoverVcn,
  modelLabel,
}: FleetGroupsChartProps) {
  const totalVcns = groups.reduce((sum, g) => sum + g.vcns.length, 0);
  const gapClass = totalVcns >= 500 ? "gap-0" : "gap-px";

  const ymax = React.useMemo(() => {
    let maxKw = perVcnLimit.valueKw;
    for (const group of groups) {
      for (const entry of group.vcns) {
        const metered = entry.vcn.meterPowerKw ?? entry.vcn.powerKw;
        if (metered > maxKw) maxKw = metered;
      }
    }
    const ticks = niceTicks(maxKw * 1.1);
    return ticks[ticks.length - 1] || 1;
  }, [groups, perVcnLimit]);

  const limitPct = ymax > 0 ? Math.min(100, (perVcnLimit.valueKw / ymax) * 100) : 0;

  return (
    <div className="flex flex-col gap-3" onMouseLeave={() => onHoverVcn(null)}>
      <div className="flex gap-2">
        <div className="relative h-[236px] w-9 flex-none text-right text-fs-caption text-text-4">
          <span className="absolute -top-1.5 right-0">{ymax.toFixed(0)} kW</span>
          <span className="absolute right-0 top-1/2 -translate-y-1/2">{(ymax / 2).toFixed(0)}</span>
          <span className="absolute -bottom-1.5 right-0">0</span>
        </div>
        <div className="relative h-[236px] flex-1 border-b border-line-3">
          <div
            className="absolute inset-x-0 z-[1] border-t border-dashed border-text-1"
            style={{ bottom: `${limitPct}%` }}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="absolute bottom-0.5 right-0 bg-bg-page pl-1.5 text-fs-caption text-text-1 underline decoration-dotted underline-offset-[3px]"
                >
                  {`limit ${perVcnLimit.valueKw.toFixed(2)} kW`}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <span className="font-medium text-text-1">Per-VCN limit</span>
                <br />
                {`${perVcnLimit.explanation} Anything above the line is over limit.`}
              </TooltipContent>
            </Tooltip>
          </div>
          <div className="absolute inset-0 flex gap-3">
            {groups.map((group) => {
              const bad = group.bad;
              return (
                <div
                  key={group.model}
                  className={`flex h-full min-w-0 ${gapClass}`}
                  style={{
                    flexGrow: group.vcns.length,
                    flexBasis: 0,
                    background: bad ? "color-mix(in oklch, var(--status-warn) 5%, transparent)" : undefined,
                  }}
                >
                  {group.vcns.map(({ vcn }) => {
                    const segments = vcnBarSegments(vcn, rejected.has(vcn.vcnId));
                    const basePct = (segments.baseKw / ymax) * 100;
                    const overPct = (segments.overKw / ymax) * 100;
                    const overClass =
                      segments.tone === "fail"
                        ? "bg-status-fail"
                        : segments.tone === "warn"
                          ? "bg-status-warn"
                          : "bg-line-4";
                    const dimmed = isVcnDimmed(selection, vcn.vcnId, group.model);
                    return (
                      <button
                        key={vcn.vcnId}
                        type="button"
                        aria-label={`${displayVcnId(vcn.vcnId, vcn.cohortIndex)}, ${(vcn.meterPowerKw ?? vcn.powerKw).toFixed(2)} kW, limit ${vcn.setpointKw.toFixed(2)} kW`}
                        onClick={() => onSelectVcn(vcn.vcnId)}
                        onMouseEnter={() => onHoverVcn(vcn.vcnId)}
                        className={`flex h-full flex-1 flex-col-reverse ${dimmed ? "opacity-25" : ""}`}
                      >
                        <div className="bg-line-4" style={{ height: `${basePct}%` }} />
                        <div className={overClass} style={{ height: `${overPct}%` }} />
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className="hidden gap-3 pl-11 sm:flex">
        {groups.map((group) => {
          const bad = group.bad;
          const dimmed = isGroupDimmed(selection, group.model, groups);
          const excessOver005 = group.excessKw > 0.05;
          return (
            <button
              key={group.model}
              type="button"
              onClick={() => onSelectGroup(group.model)}
              style={{ flexGrow: group.vcns.length, flexBasis: 0 }}
              className={`flex min-w-0 flex-col gap-px text-left ${dimmed ? "opacity-40" : ""}`}
            >
              <span className="text-fs-caption text-text-4">{`${group.vcns.length} VCNs`}</span>
              <span
                className={`text-fs-caption leading-[1.2] [text-wrap:balance] ${bad ? "text-status-warn" : "text-text-1"}`}
              >
                {modelLabel(group.model)}
              </span>
              <span
                className={`mt-0.5 text-fs-label font-medium tabular-nums ${
                  bad ? "text-status-warn" : excessOver005 ? "text-text-3" : "text-text-4"
                }`}
              >
                {group.excessKw > 0.05 ? `+${group.excessKw.toFixed(1)} kW` : "on target"}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface VcnStateGridProps {
  vcns: VcnStateSlice[];
  selection: FleetSelection;
  onSelectVcn: (vcnId: string) => void;
  onHoverVcn: (vcnId: string | null) => void;
}

const VcnCell = React.memo(function VcnCell({
  vcn,
  selected,
  dimmed,
  onSelect,
  onHover,
}: {
  vcn: VcnStateSlice;
  selected: boolean;
  dimmed: boolean;
  onSelect: () => void;
  onHover: () => void;
}) {
  const visual = STATE_VISUALS[vcn.state];
  const classes = [
    "aspect-square rounded-[1px]",
    visual?.fillClass ?? "bg-line-2",
    visual?.ringClass ?? "",
    selected ? "shadow-[0_0_0_2px_var(--text-1)]" : "",
    dimmed ? "opacity-25" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      aria-label={`${displayVcnId(vcn.vcnId, vcn.cohortIndex)}, ${visual?.label ?? vcn.state}`}
      onClick={onSelect}
      onMouseEnter={onHover}
      className={classes}
    />
  );
});

export function VcnStateGrid({ vcns, selection, onSelectVcn, onHoverVcn }: VcnStateGridProps) {
  const columns = gridColumns(vcns.length);
  const gapClass = vcns.length >= 1000 ? "gap-px" : "gap-[3px]";

  return (
    <div
      className={`grid ${gapClass}`}
      style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}
      onMouseLeave={() => onHoverVcn(null)}
    >
      {vcns.map((vcn) => (
        <VcnCell
          key={vcn.vcnId}
          vcn={vcn}
          selected={selection?.kind === "vcn" && selection.vcnId === vcn.vcnId}
          dimmed={selection?.kind === "vcn" && selection.vcnId !== vcn.vcnId}
          onSelect={() => onSelectVcn(vcn.vcnId)}
          onHover={() => onHoverVcn(vcn.vcnId)}
        />
      ))}
    </div>
  );
}

export function StateLegend({ counts }: { counts: StateCountEntry[] }) {
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-fs-caption">
      {counts.map((entry) => {
        const visual = STATE_VISUALS[entry.key];
        return (
          <Tooltip key={entry.key}>
            <TooltipTrigger asChild>
              <div className="flex cursor-help items-center gap-2">
                <span
                  className={`h-[9px] w-[9px] rounded-[1px] ${visual?.fillClass ?? "bg-line-2"} ${visual?.ringClass ?? ""}`}
                />
                <span className="text-text-3">{entry.label}</span>
                <span className={`ml-auto font-medium tabular-nums ${visual?.textClass ?? "text-text-1"}`}>
                  {formatCount(entry.count)}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="font-medium text-text-1">{entry.label}</span>
              <br />
              {visual?.description}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

export interface FleetSummaryPanelProps {
  meteredKw: number;
  limitKw: number;
  counts: StateCountEntry[];
}

export function FleetSummaryPanel({ meteredKw, limitKw, counts }: FleetSummaryPanelProps) {
  const over = meteredKw - limitKw;
  const isOver = limitKw > 0 && over > limitKw * 0.005;

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-1 border-b border-line-2 p-5">
        <span className="text-fs-caption text-text-4">Fleet vs limit</span>
        <span className="text-fs-verdict font-medium tabular-nums">
          {meteredKw.toFixed(2)}
          <span className="text-fs-body text-text-4">{` / ${limitKw.toFixed(2)} kW`}</span>
        </span>
        <span className={`text-fs-label font-medium ${isOver ? "text-status-warn" : "text-text-3"}`}>
          {over > 0 ? `+${over.toFixed(2)} kW over limit` : "under limit"}
        </span>
      </div>
      <div className="flex flex-col gap-2.5 p-4">
        {counts.map((entry) => {
          const visual = STATE_VISUALS[entry.key];
          return (
            <Tooltip key={entry.key}>
              <TooltipTrigger asChild>
                <div className="flex cursor-help items-center gap-2.5 text-fs-body">
                  <span
                    className={`h-3 w-3 rounded-[2px] ${visual?.fillClass ?? "bg-line-2"} ${visual?.ringClass ?? ""}`}
                  />
                  <span className="text-text-3">{entry.label}</span>
                  <span className="ml-auto text-fs-panel font-medium tabular-nums">{formatCount(entry.count)}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent side="left">
                <span className="font-medium text-text-1">{entry.label}</span>
                <br />
                {visual?.description}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

export interface SelectionChipProps {
  label: string;
  onClear: () => void;
}

export function SelectionChip({ label, onClear }: SelectionChipProps) {
  return (
    <button
      type="button"
      aria-label={`Clear selection ${label}`}
      onClick={onClear}
      className="flex items-center gap-1.5 rounded-control bg-text-1 px-2.5 py-[3px] text-fs-caption font-medium text-bg-page"
    >
      {label}
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        fill="none"
        aria-hidden="true"
        className="shrink-0"
      >
        <path d="M1 1L9 9M9 1L1 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

/** "{m}:{ss}" — mirrors live-dashboard-model.ts's formatMmSs without importing a page-adjacent module. */
function formatMmSs(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function DirectionArrow({ fromVcn }: { fromVcn: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-label={fromVcn ? "from VCN" : "from CSMS"}
      className="shrink-0"
    >
      {fromVcn ? (
        <path
          d="M8.5 5H1.5M1.5 5L4 2.5M1.5 5L4 7.5"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M1.5 5H8.5M8.5 5L6 2.5M8.5 5L6 7.5"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

export interface SingleVcnViewProps {
  vcn: VcnStateSlice;
  modelLabel: string;
  stateSinceS: number;
  messages: OcppMessage[];
}

/**
 * The single-VCN fleet-focus view (Plan 49-10 Task 2) — id, model, state
 * since, Metered/Limit readouts, tracking error against a per-VCN ±5%
 * tolerance, and up to seven of the VCN's own protocol messages. Reference:
 * `Live Dashboard v5.dc.html:136-141`.
 */
export function SingleVcnView({ vcn, modelLabel, stateSinceS, messages }: SingleVcnViewProps) {
  const visual = STATE_VISUALS[vcn.state];
  const metered = vcn.meterPowerKw ?? vcn.powerKw;
  const limit = vcn.setpointKw;
  const err = metered - limit;
  const threshold = Math.max(0.1, limit * 0.05);
  const within = Math.abs(err) <= threshold;

  return (
    <div className="grid flex-1 grid-cols-1 gap-10 pl-11 pt-2.5 md:grid-cols-2">
      <div className="flex flex-col gap-3.5">
        <span className="font-mono text-fs-label text-text-3">{displayVcnId(vcn.vcnId, vcn.cohortIndex)}</span>
        <span className="text-fs-section font-medium">{modelLabel}</span>
        <span className="text-fs-label text-text-3">
          {`${visual?.label ?? vcn.state} since ${formatMmSs(stateSinceS)}`}
        </span>
        <div className="mt-2.5 flex gap-9">
          <div className="flex flex-col gap-0.5">
            <span className="text-fs-caption text-text-4">Metered</span>
            <span className="text-fs-verdict font-medium tabular-nums text-data-primary">
              {metered.toFixed(2)}
              <span className="text-fs-body text-text-4"> kW</span>
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-fs-caption text-text-4">Limit</span>
            <span className="text-fs-value tabular-nums">
              {limit.toFixed(2)}
              <span className="text-fs-body text-text-4"> kW</span>
            </span>
          </div>
        </div>
        <span className="text-fs-label text-text-3">
          Tracking error{" "}
          <span className="font-medium text-text-1">
            {err >= 0 ? "+" : ""}
            {err.toFixed(2)} kW
          </span>
          , {within ? "within ±5%" : "outside ±5%"}
        </span>
      </div>
      <div className="flex flex-col gap-3.5">
        <span className="text-fs-caption text-text-4">Last messages</span>
        {messages.map((msg) => {
          const tone = classifyMessage(msg);
          const value = messageValue(msg);
          const toneClass =
            tone === "error" ? "text-status-fail-text" : tone === "warning" ? "text-status-warn" : "text-text-3";
          return (
            <div
              key={`${msg.vcnId}:${msg.timestamp}:${msg.messageType}`}
              className="grid grid-cols-[96px_14px_1fr_auto] gap-2 text-fs-caption text-text-3"
            >
              <span className="font-mono">
                {new Date(msg.timestamp).toLocaleTimeString("en-US", { hour12: false })}
              </span>
              <DirectionArrow fromVcn={msg.direction === "sent"} />
              <span className="min-w-0 truncate text-text-1">{msg.messageType}</span>
              <span className={toneClass}>{value}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface VehicleProfilePanelProps {
  maxPowerKw: number | null;
  nominalVoltageV: number | null;
  sampleIntervalMs: number | null;
  idTag: string | null;
}

function ProfileRow({ label, value, mono }: { label: string; value: string | null; mono?: boolean }) {
  return (
    <div className="flex justify-between text-fs-body">
      <span className="text-text-3">{label}</span>
      <span className={`font-medium ${mono ? "font-mono" : ""}`}>
        {value ?? <MissingValue className="text-text-4" />}
      </span>
    </div>
  );
}

/**
 * The single-VCN side panel (Plan 49-10 Task 2) — the four fields a run's
 * scenario YAML and `/api/models` carry for its one VCN. Reference:
 * `Live Dashboard v5.dc.html:160`.
 */
export function VehicleProfilePanel({
  maxPowerKw,
  nominalVoltageV,
  sampleIntervalMs,
  idTag,
}: VehicleProfilePanelProps) {
  const meterIntervalS = sampleIntervalMs != null ? sampleIntervalMs / 1000 : null;
  return (
    <div className="flex flex-col gap-3.5 p-5">
      <span className="text-fs-caption text-text-4">Vehicle profile</span>
      <ProfileRow label="Max charge rate" value={maxPowerKw != null ? `${maxPowerKw} kW` : null} />
      <ProfileRow label="Nominal voltage" value={nominalVoltageV != null ? `${nominalVoltageV} V` : null} />
      <ProfileRow
        label="Meter interval"
        value={meterIntervalS != null ? `${meterIntervalS % 1 === 0 ? meterIntervalS : meterIntervalS.toFixed(1)} s` : null}
      />
      <ProfileRow label="idTag" value={idTag} mono />
    </div>
  );
}

export interface SingleVcnTileProps {
  vcn: VcnStateSlice;
}

/**
 * The single-VCN small panel shown in power focus — a static tile instead of
 * a one-cell grid (Plan 49-10 Task 2). Reference: `Live Dashboard v5.dc.html:173`.
 */
export function SingleVcnTile({ vcn }: SingleVcnTileProps) {
  const visual = STATE_VISUALS[vcn.state];
  const metered = vcn.meterPowerKw ?? vcn.powerKw;
  return (
    <div className="flex items-center gap-4">
      <div className="h-[72px] w-[72px] flex-none rounded-control bg-text-2" aria-hidden="true" />
      <div className="flex flex-col gap-1">
        <span className="font-mono text-fs-caption">{displayVcnId(vcn.vcnId, vcn.cohortIndex)}</span>
        <span className="text-fs-label font-medium">{visual?.label ?? vcn.state}</span>
        <span className="text-fs-caption text-text-4">
          {metered.toFixed(2)} kW, limit {vcn.setpointKw.toFixed(2)}
        </span>
      </div>
    </div>
  );
}

export interface SelectedVcnSegment {
  startS: number;
  endS: number;
  state: string;
}

export interface SelectedVcnStripProps {
  vcnId: string;
  segments: SelectedVcnSegment[];
  spanS: number;
}

/**
 * The selected/focused VCN's state strip under the run timeline (Plan 49-10
 * Task 2) — contiguous state runs coloured per STATE_VISUALS, with the vcnId
 * labelled to its left. Reference: `Live Dashboard v5.dc.html:85`.
 */
export function SelectedVcnStrip({ vcnId, segments, spanS }: SelectedVcnStripProps) {
  return (
    <div className="relative h-2.5 bg-surface-1">
      {segments.map((seg, i) => {
        const visual = STATE_VISUALS[seg.state];
        const leftPct = spanS > 0 ? (seg.startS / spanS) * 100 : 0;
        const widthPct = spanS > 0 ? ((seg.endS - seg.startS) / spanS) * 100 : 0;
        return (
          <div
            key={i}
            className={`absolute inset-y-0 ${visual?.fillClass ?? "bg-line-2"} ${visual?.ringClass ?? ""}`}
            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
          />
        );
      })}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="absolute right-[calc(100%+8px)] top-1/2 max-w-14 -translate-y-1/2 truncate text-fs-caption text-text-1">
            {vcnId}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{vcnId}</TooltipContent>
      </Tooltip>
    </div>
  );
}
