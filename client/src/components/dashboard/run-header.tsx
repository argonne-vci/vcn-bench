// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Live Dashboard run header (DASH-01) — live state header with the
 * "Cancel run…" → "Stop this run?" confirm dialog (Plan 49-08 Task 1), and
 * the done-state banner (Plan 49-08 Task 2). Built from
 * `Live Dashboard v5.dc.html` lines 54-70, 210-218.
 */
import React from "react";
import { useLocation } from "wouter";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { formatCount, formatDuration } from "@/lib/format";
import { formatMmSs, type DoneVariant } from "@/lib/live-dashboard-model";
import { useAuditPackDownload } from "@/lib/audit-pack";

export type RunHeaderVariant = "live" | "finished" | "cancelled" | "failed";

const TAG_LABEL: Record<RunHeaderVariant, string> = {
  live: "Running",
  finished: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
};

const TAG_CLASSES: Record<RunHeaderVariant, string> = {
  live: "bg-status-pass-bg text-status-pass",
  finished: "bg-line-2 text-text-1",
  cancelled: "bg-status-fail-bg text-status-fail-text",
  failed: "bg-status-fail-bg text-status-fail-text",
};

/** Outline button — "Keep running" / "Run again", no destructive hover. */
const OUTLINE_BUTTON_CLASSES =
  "h-10 rounded-control border border-line-3 bg-transparent px-4 text-fs-label text-text-1 whitespace-nowrap hover:bg-surface-3 disabled:opacity-60";

/** "Cancel run…" trigger — same outline shape, hover shifts toward fail. */
const CANCEL_TRIGGER_CLASSES =
  "h-10 rounded-control border border-line-3 bg-transparent px-4 text-fs-label text-text-1 whitespace-nowrap hover:border-status-fail hover:text-status-fail-text disabled:opacity-60";

interface RunHeaderProps {
  variant: RunHeaderVariant;
  runName: string;
  runId: string;
  vcnCount: number;
  csmsUrl: string | null;
  elapsedS: number;
  durationS: number | null;
  cancelling: boolean;
  onConfirmCancel: () => void;
  onRunAgain?: () => void;
}

export function RunHeader({
  variant,
  runName,
  runId,
  vcnCount,
  csmsUrl,
  elapsedS,
  durationS,
  cancelling,
  onConfirmCancel,
  onRunAgain,
}: RunHeaderProps) {
  const [cancelDialogOpen, setCancelDialogOpen] = React.useState(false);
  return (
    <div className="flex flex-wrap items-center gap-x-8 gap-y-4 pb-6 pt-8">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-3">
          <span
            className={`rounded-control px-2 py-0.5 text-fs-caption font-medium ${TAG_CLASSES[variant]}`}
          >
            {TAG_LABEL[variant]}
          </span>
          <h2 className="m-0 text-fs-title font-normal">{runName}</h2>
        </div>
        <span className="text-fs-label text-text-4">
          {formatCount(vcnCount)} VCNs
          {csmsUrl !== null && (
            <>
              {" on "}
              <span className="font-mono text-fs-caption">{csmsUrl}</span>
            </>
          )}
          {", run "}
          <span className="font-mono text-fs-caption">{runId.slice(0, 8)}</span>
        </span>
      </div>
      <div className="ml-auto flex items-center gap-7">
        <div className="flex flex-col items-end gap-0.5">
          <span className="text-fs-caption text-text-4">Elapsed</span>
          <span className="text-fs-body font-medium tabular-nums">
            {durationS === null
              ? formatDuration(elapsedS)
              : `${formatDuration(elapsedS)} of ${formatDuration(durationS)}`}
          </span>
        </div>
        {variant === "live" && (
          <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
            <AlertDialogTrigger asChild>
              <button type="button" disabled={cancelling} className={CANCEL_TRIGGER_CLASSES}>
                {cancelling ? "Cancelling…" : "Cancel run…"}
              </button>
            </AlertDialogTrigger>
            <AlertDialogContent
              onOverlayClick={() => setCancelDialogOpen(false)}
              className="w-[min(460px,calc(100%-40px))] gap-3.5 rounded-panel border border-line-3 bg-surface-3 p-6"
            >
              <AlertDialogHeader>
                <AlertDialogTitle className="text-fs-panel font-medium text-text-1">
                  Stop this run?
                </AlertDialogTitle>
                <AlertDialogDescription className="text-fs-label leading-[1.5] text-text-3">
                  {formatCount(vcnCount)} VCNs will receive RemoteStopTransaction and the run will be marked{" "}
                  <span className="text-text-1">cancelled</span>. Data up to {formatMmSs(elapsedS)}{" "}
                  is kept and can still be exported as an audit pack.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className={OUTLINE_BUTTON_CLASSES}>
                  Keep running
                </AlertDialogCancel>
                <AlertDialogAction
                  className="h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6]"
                  onClick={onConfirmCancel}
                >
                  Stop run
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
        {variant !== "live" && onRunAgain && (
          <button type="button" onClick={onRunAgain} className={OUTLINE_BUTTON_CLASSES}>
            Run again
          </button>
        )}
      </div>
    </div>
  );
}

interface DoneBannerProps {
  variant: DoneVariant;
  runId: string;
  elapsedS: number;
  endedAt: Date;
  onDismiss: () => void;
}

/** "HH:MM:SS", 24-hour, local time — zero-padded. */
function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function bannerTitle(variant: DoneVariant, elapsedS: number): string {
  if (variant === "cancelled") return `Run cancelled at ${formatMmSs(elapsedS)}`;
  if (variant === "failed") return "Run failed";
  return "Run completed";
}

function bannerSubline(variant: DoneVariant, elapsedS: number, clock: string): string {
  if (variant === "cancelled") return `Data up to ${clock} is kept.`;
  if (variant === "failed") return `Stopped at ${clock} after ${formatDuration(elapsedS)}`;
  return `Finished at ${clock} after ${formatDuration(elapsedS)}`;
}

/**
 * Done-state banner above the header (Plan 49-08 Task 2) —
 * `Live Dashboard v5.dc.html` lines 54-58. Stays on screen until Dismiss.
 */
export function DoneBanner({ variant, runId, elapsedS, endedAt, onDismiss }: DoneBannerProps) {
  const [, navigate] = useLocation();
  const { download, isBuilding } = useAuditPackDownload(runId);
  const clock = formatClock(endedAt);

  return (
    <div className="-mx-5 flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-2 bg-surface-3 px-5 py-2 text-fs-label sm:-mx-[var(--page-pad)] sm:px-[var(--page-pad)]">
      <span className="font-medium">{bannerTitle(variant, elapsedS)}</span>
      <span className="text-text-4">{bannerSubline(variant, elapsedS, clock)}</span>
      <div className="ml-auto flex gap-2">
        <button
          type="button"
          onClick={() => navigate(`/runs/${runId}`)}
          className="h-[30px] rounded-control bg-text-1 px-3 text-fs-caption font-medium text-bg-page"
        >
          Open run detail
        </button>
        <button
          type="button"
          onClick={download}
          disabled={isBuilding}
          className="h-[30px] rounded-control border border-line-3 px-3 text-fs-caption font-medium text-text-1 disabled:opacity-60"
        >
          {isBuilding ? "Building…" : "Download audit pack"}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="h-[30px] px-3 text-fs-caption text-text-4 hover:text-text-1"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
