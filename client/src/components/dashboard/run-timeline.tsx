// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * RunTimeline — the Live Dashboard's timeline strip (Plan 49-08 Task 3): a
 * fleet-wide "Limits" lane (SetChargingProfile traffic + rejections seen in
 * the protocol log), an observed phase strip, elapsed-minute ticks, a
 * chalk diamond marker at each detected limit change, a now marker, and a
 * remaining-time / Done / Stopped indicator. Built from
 * `Live Dashboard v5.dc.html` lines 72-91.
 *
 * The command tint uses chalk (--data-command), never the reference's
 * leftover pre-v3 violet tint — planner decision PD-06 (same rationale as
 * UI-SPEC resolved inconsistency #1).
 */
import React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatDuration, MISSING_DASH } from "@/lib/format";
import { formatMmSs } from "@/lib/live-dashboard-model";
import { timeTickStep } from "@/lib/chart-theme";
import type { DisplayBucket, LimitChange, PhaseSegment } from "@/hooks/use-run-history";
import type { RunHeaderVariant } from "@/components/dashboard/run-header";

export interface RunTimelineProps {
  points: { tS: number }[];
  phases: PhaseSegment[];
  buckets: DisplayBucket[];
  limitChanges: LimitChange[];
  spanS: number;
  nowS: number;
  variant: RunHeaderVariant;
  remaining: number | null;
  selectedRow?: React.ReactNode;
}

const PHASE_LABEL: Record<string, string> = {
  enrolling: "Enrolling",
  executing: "Running",
  completing: "Completing",
};

const PHASE_DESCRIPTION: Record<string, string> = {
  enrolling: "Boot, authorize, start transactions.",
  executing: "Sessions active, following limits.",
  completing: "Stopping transactions, disconnecting.",
};

function phaseLabel(phase: string | null, enrollingCount: number): string {
  if (phase === null) return "";
  if (phase === "enrolling") return `Enrolling ${enrollingCount}`;
  return PHASE_LABEL[phase] ?? phase;
}

function phaseDescription(phase: string | null): string {
  if (phase === null) return "";
  return PHASE_DESCRIPTION[phase] ?? "";
}

/** Timestamp range label for a bucket/phase tooltip: "{m:ss}–{m:ss}". */
function rangeLabel(startS: number, endS: number): string {
  return `${formatMmSs(startS)}–${formatMmSs(endS)}`;
}

function bucketTooltipBody(bucket: DisplayBucket): string {
  if (!bucket.reached) return "No data yet.";
  if (bucket.scpReq === 0) return "No commands seen.";
  const accepted = bucket.scpAccepted;
  const rejected = bucket.scpReq - bucket.scpAccepted;
  return `${bucket.scpReq} SetChargingProfile seen, ${accepted} accepted, ${rejected} rejected`;
}

/** Each bucket's own width — width varies by span (10 s up to 60 s, Task 3's action text). */
function bucketWidthS(buckets: DisplayBucket[]): number {
  return buckets.length > 0 ? buckets[0].endS - buckets[0].startS : 10;
}

function maxScpReq(buckets: DisplayBucket[]): number {
  let max = 0;
  for (const b of buckets) {
    if (b.scpReq > max) max = b.scpReq;
  }
  return max;
}

function bucketStyle(bucket: DisplayBucket, maxReq: number): React.CSSProperties {
  if (!bucket.reached) return {};
  if (bucket.limitChanged) return {};
  if (bucket.scpReq > 0) {
    const opacity = 0.22 + 0.28 * Math.min(1, bucket.scpReq / Math.max(1, maxReq));
    return { opacity };
  }
  return {};
}

function bucketClasses(bucket: DisplayBucket): string {
  const classes = ["flex-1", "relative"];
  if (!bucket.reached) {
    classes.push("bg-chart-well");
  } else if (bucket.limitChanged) {
    classes.push("bg-data-command");
  } else if (bucket.scpReq > 0) {
    classes.push("bg-data-command");
  } else {
    classes.push("bg-surface-2");
  }
  if (bucket.rejected) {
    classes.push("shadow-[inset_0_2px_0_var(--status-fail-text)]");
  }
  return classes.join(" ");
}

function remainingDisplay(
  variant: RunHeaderVariant,
  remaining: number | null,
): { big: string; label: string } {
  if (variant === "finished") return { big: "Done", label: "" };
  if (variant === "cancelled" || variant === "failed") return { big: "Stopped", label: "" };
  return { big: remaining === null ? MISSING_DASH : formatDuration(remaining), label: "remaining" };
}

/** Limit changes grouped with the following bucket, for the marker tooltip's accepted/rejected line. */
function bucketAfter(buckets: DisplayBucket[], tS: number): DisplayBucket | null {
  return buckets.find((b) => tS >= b.startS && tS < b.endS) ?? null;
}

export function RunTimeline({
  points,
  phases,
  buckets,
  limitChanges,
  spanS,
  nowS,
  variant,
  remaining,
  selectedRow,
}: RunTimelineProps) {
  // No fleet_snapshot has landed yet — the caller's skeleton covers this case
  // for live mode, but a defensive empty render avoids a div-by-zero-shaped
  // strip if RunTimeline is ever mounted before the first sample.
  if (points.length === 0) return null;

  const maxReq = maxScpReq(buckets);
  const bucketWidth = bucketWidthS(buckets);
  const tickStep = timeTickStep(spanS);
  const tickCount = spanS > 0 ? Math.floor(spanS / tickStep) : 0;
  const ticks: number[] = [];
  for (let i = 0; i <= tickCount; i++) ticks.push(i * tickStep);
  if (spanS > 0 && ticks[ticks.length - 1] !== spanS) ticks.push(spanS);

  const nowPct = spanS > 0 ? `${Math.min(100, (nowS / spanS) * 100)}%` : "0%";
  const remainingInfo = remainingDisplay(variant, remaining);

  return (
    <div
      className="grid gap-px sm:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_300px]"
      data-testid="run-timeline"
    >
      <div className="relative bg-bg-page pb-3.5 pl-16 pr-5 pt-1">
        <div className="relative">
          <div className="relative my-1.5 flex h-2 gap-px">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="absolute right-[calc(100%+8px)] -top-1 whitespace-nowrap text-fs-caption text-text-4 underline decoration-dotted underline-offset-[3px]"
                >
                  Limits
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <span className="font-medium text-text-1">Limit commands, whole fleet</span>
                <br />
                {`SetChargingProfile traffic seen in the protocol log, ${bucketWidth} s per bucket. Solid = limit changed. Red edge = rejections.`}
              </TooltipContent>
            </Tooltip>
            {buckets.map((bucket, i) => (
              <Tooltip key={i}>
                <TooltipTrigger asChild>
                  <div
                    className={bucketClasses(bucket)}
                    style={bucketStyle(bucket, maxReq)}
                    data-testid="limits-bucket"
                  />
                </TooltipTrigger>
                <TooltipContent side="top">
                  <span className="font-medium text-text-1">
                    {rangeLabel(bucket.startS, bucket.endS)}
                    {!bucket.reached ? " (not reached)" : ""}
                  </span>
                  <br />
                  {bucketTooltipBody(bucket)}
                </TooltipContent>
              </Tooltip>
            ))}
          </div>

          <div className="flex h-[30px] gap-[3px] text-fs-caption">
            {phases.map((segment, i) => {
              const widthPct = spanS > 0 ? ((segment.endS - segment.startS) / spanS) * 100 : 0;
              const isLastReached = segment.reached && i === phases.filter((p) => p.reached).length - 1;
              const toneClasses = !segment.reached
                ? "bg-surface-1 text-text-4"
                : isLastReached
                  ? "bg-line-2 font-medium text-text-1"
                  : "bg-surface-3 text-text-4";
              return (
                <Tooltip key={i}>
                  <TooltipTrigger asChild>
                    <div
                      style={{ width: `${widthPct}%` }}
                      className={`flex min-w-0 shrink items-center truncate rounded-control px-2.5 max-[640px]:px-1 ${toneClasses}`}
                    >
                      {phaseLabel(segment.phase, segment.enrollingCount)}
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    <span className="font-medium text-text-1">
                      {rangeLabel(segment.startS, segment.endS)}{" "}
                      {phaseLabel(segment.phase, segment.enrollingCount)}
                    </span>
                    <br />
                    {phaseDescription(segment.phase)}
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          <div className="relative mt-1 h-[18px] text-fs-caption text-text-4">
            {ticks.map((tS, i) => (
              <span
                key={tS}
                className={`absolute whitespace-nowrap${i === ticks.length - 1 ? " -translate-x-full" : ""}`}
                style={{ left: spanS > 0 ? `${(tS / spanS) * 100}%` : "0%" }}
              >
                {formatDuration(tS)}
              </span>
            ))}
            {limitChanges.map((change, i) => {
              const reached = change.tS <= nowS;
              const after = bucketAfter(buckets, change.tS);
              const accepted = after ? after.scpAccepted : 0;
              const rejected = after ? after.scpReq - after.scpAccepted : 0;
              return (
                <Tooltip key={i}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`Limit changed at ${formatMmSs(change.tS)}`}
                      className="absolute -top-2 -ml-[9px] flex h-[18px] w-[18px] items-center justify-center"
                      style={{ left: spanS > 0 ? `${(change.tS / spanS) * 100}%` : "0%" }}
                    >
                      <span
                        className={`h-2 w-2 rotate-45 ${
                          reached ? "bg-data-command" : "bg-bg-page shadow-[inset_0_0_0_1px_var(--data-command)]"
                        }`}
                      />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <span className="font-medium text-text-1">{formatMmSs(change.tS)} Limit change</span>
                    <br />
                    {`Fleet limit ${change.fromKw.toFixed(2)} kW to ${change.toKw.toFixed(2)} kW.`}
                    <br />
                    <span className={rejected > 0 ? "text-status-fail-text" : undefined}>
                      {`${accepted} accepted, ${rejected} rejected`}
                    </span>
                    <br />
                    <span className="text-text-4">Limit changes only. Repeats are in the Limits strip.</span>
                  </TooltipContent>
                </Tooltip>
              );
            })}
          </div>

          {selectedRow && <div className="relative mt-1">{selectedRow}</div>}

          <div
            className="pointer-events-none absolute top-0.5 h-[54px] w-0.5 rounded-[1px] bg-text-1"
            style={{ left: nowPct }}
          />
        </div>
      </div>
      <div className="flex items-end justify-end gap-2.5 bg-bg-page px-5 pb-3.5 pt-3">
        <span className="text-fs-section tabular-nums">{remainingInfo.big}</span>
        {remainingInfo.label && <span className="text-fs-caption text-text-4">{remainingInfo.label}</span>}
      </div>
    </div>
  );
}
