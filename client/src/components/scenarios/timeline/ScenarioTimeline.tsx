// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ScenarioTimeline - the main dnd-timeline wrapper for the scenario builder.
 * Renders swim lanes (rows) with draggable/resizable event blocks.
 * Wires dnd-timeline's drag and resize events back to BuilderState mutations.
 */
import React, { useMemo, useRef, useCallback, useState, useEffect } from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { TimelineContext, useTimelineContext } from "dnd-timeline";
import type { Range, DragEndEvent, ResizeEndEvent } from "dnd-timeline";
import {
  moveBlock,
  resizeBlock,
  type BuilderState,
  type ScenarioBlock,
} from "../../../lib/scenarioBuilder.js";
import { SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID } from "../../../lib/siteLimitConstants.js";
import { blockColor, BLOCK_TEXT_ON_FILL, isMarkerBlock } from "./blockColors";
import { trackGeometry } from "./trackGeometry";
import { formatScenarioClock } from "@/lib/builder-time";
import { formatDuration } from "@/lib/format";
import { timeTickStep } from "@/lib/chart-theme";
import { useContainerWidth } from "../preview/useContainerWidth";

type DragMode = "move" | "resize-left" | "resize-right";

/** Snap drag updates to integer seconds so block bounds stay clean. */
const SNAP_MS = 1000;
/** Minimum block duration when resizing visually. */
const MIN_RESIZE_DURATION_MS = 1000;

function snap(ms: number): number {
  return Math.round(ms / SNAP_MS) * SNAP_MS;
}
import type { SetStateOptions } from "@/hooks/useBuilderHistory.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import type { TimelineRowData } from "./TimelineRow.js";

// Padding at the end of the timeline so there's empty space to drag into
const RANGE_END_PADDING_MS = 30_000;
// Minimum timeline duration (60 seconds) even if no blocks
const MIN_TIMELINE_MS = 60_000;
// Zoom bounds: never less than 10s visible, never more than 48h visible
const MIN_VIEW_DURATION_MS = 10_000;
const MAX_VIEW_DURATION_MS = 48 * 3600 * 1000;
// Default label-column width (190px desktop, 112px phone — PD-51 responsive contract).
const DEFAULT_LABEL_WIDTH = 190;

/** Human labels for marker actions — colour comes from blockColor(action). */
const MARKER_LABELS: Record<string, string> = {
  "control.session.start": "Start",
  "control.session.stop": "Stop",
  "program.enroll": "Enroll",
  "program.unenroll": "Unenroll",
};

interface ScenarioTimelineProps {
  state: BuilderState;
  onStateChange: (state: BuilderState, opts?: SetStateOptions) => void;
  /**
   * F024: ends a coalesced undo run. Required because the hand-rolled drag
   * below fires onStateChange on EVERY mousemove — a one-second drag at 60 Hz
   * pushes ~60 history entries and wipes the whole 20-deep stack three times
   * over. Worse than the per-keystroke case the finding was filed for.
   */
  onEndCoalesce: () => void;
  validationErrors: ValidationError[];
  evModelConfig?: Record<string, { maxPowerKw: number }>;
  selectedBlockId?: string | null;
  /** Select-only click model (D-03): every block button and marker calls
   * this; ScenarioTimeline never renders an edit popover itself any more —
   * the Inspector (mounted by the parent) is the only edit surface. */
  onBlockClick?: (blockId: string) => void;
  /** Notified when the visible range changes (zoom/pan) - for keeping the
   * physics preview chart's x-axis aligned with the timeline. */
  onViewRangeChange?: (range: Range) => void;
  /**
   * Label-column width in px. Default 190 (desktop); callers pass 112 below
   * the phone breakpoint, and legacy tests pin 120 to keep their geometry
   * numbers from the pre-reskin sidebar unchanged.
   */
  labelWidth?: number;
  /**
   * Optional expected-power / limit series for the overview strip's
   * polyline preview. Declared here (Plan 51-02) so the wiring contract is
   * fixed; Plan 51-08 passes the lifted envelope — nothing in this plan
   * computes or supplies it.
   */
  overviewSeries?: Array<{ t: number; expectedKw: number; siteLimitKw: number | null }>;
  /**
   * Shared hover/focus state (D-02 Script panel, Power preview crosshair —
   * Plan 51-08 wires the other two consumers). The timeline side only reads:
   * it never calls onStateChange/onEndCoalesce from these.
   */
  hoverTimeMs?: number | null;
  onHoverTimeChange?: (t: number | null) => void;
  /** When set to a time outside the current view, recentres the view on it (same span), then the caller clears it. */
  focusTimeMs?: number | null;
}

/**
 * Derive rows — explicit algorithm per REVIEWS MED #10 (Gemini):
 *
 * Step A: filter out marker blocks (existing behavior, preserved).
 * Step B: partition into site-limit blocks and non-site-limit blocks.
 * Step C: build the rows array:
 *   1. If any site-limit blocks exist, prepend ONE static row entry
 *      {id: SITE_LIMIT_ROW_ID, label: 'Site limit'} — NOT one per block.
 *      All N site-limit blocks share this single visual row via matching rowId.
 *   2. Follow with per-block row entries for non-site-limit blocks (unchanged).
 *
 * Guarantees (Pitfall 6 + REVIEWS MED #10):
 * - Exactly ONE site-limit row entry regardless of how many site-limit blocks exist.
 * - Site-limit row appears at the top (prepended before other rows).
 * - Non-site-limit blocks retain their current per-block row behavior unchanged.
 */
function deriveRows(blocks: ScenarioBlock[]): TimelineRowData[] {
  // Step A: filter out marker blocks
  const rowBlocks = blocks.filter((b) => !isMarkerBlock(b));
  if (rowBlocks.length === 0) {
    return [{ id: "empty", label: "No blocks" }];
  }

  // Step B: partition into site-limit and non-site-limit
  const siteLimitBlocks = rowBlocks.filter((b) => b.action === SITE_LIMIT_ACTION);
  const nonSiteLimitBlocks = rowBlocks.filter((b) => b.action !== SITE_LIMIT_ACTION);

  // Step C: build rows — one static row for ALL site-limit blocks (REVIEWS MED #10),
  // followed by per-block rows for non-site-limit blocks (sorted by start time).
  const siteLimitRow: TimelineRowData[] = siteLimitBlocks.length > 0
    ? [{ id: SITE_LIMIT_ROW_ID, label: "Site limit" }]
    : [];

  const sorted = [...nonSiteLimitBlocks].sort((a, b) => a.span.start - b.span.start);
  const otherRows: TimelineRowData[] = sorted.map((b) => ({ id: b.id, label: b.label }));

  return [...siteLimitRow, ...otherRows];
}

/** Compute the natural timeline range from the current block set. */
function computeNaturalRange(blocks: ScenarioBlock[]): Range {
  const maxEnd = blocks.reduce((max, b) => Math.max(max, b.span.end), 0);
  return {
    start: 0,
    end: Math.max(maxEnd + RANGE_END_PADDING_MS, MIN_TIMELINE_MS),
  };
}

/** Inner component that attaches the timeline ref for width measurement. */
function TimelineRows({
  rows: _rows,
  state,
  onStateChange,
  onEndCoalesce,
  validationErrors,
  selectedBlockId,
  onBlockClick,
  labelWidth,
  hoverTimeMs,
}: {
  rows: TimelineRowData[];
  state: BuilderState;
  onStateChange: (s: BuilderState, opts?: SetStateOptions) => void;
  onEndCoalesce: () => void;
  validationErrors: ValidationError[];
  selectedBlockId?: string | null;
  onBlockClick?: (blockId: string) => void;
  labelWidth: number;
  hoverTimeMs?: number | null;
}) {
  const { setTimelineRef, range: ctxRange } = useTimelineContext();
  const totalMs = ctxRange.end - ctxRange.start;

  // Ref to track the block-area container width for drag math
  const areaRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // All non-marker blocks sorted by start time. Marker actions (session
  // start/stop, enroll/unenroll) are drawn as vertical lines overlaid on top
  // of the row stack so they remain visible at any zoom level.
  const rowBlocks = [...state.blocks]
    .filter((b) => !isMarkerBlock(b))
    .sort((a, b) => a.span.start - b.span.start);
  const markerBlocks = [...state.blocks].filter((b) => isMarkerBlock(b));

  // stateRef keeps a live reference so drag closures always see the latest state
  const stateRef = useRef(state);
  stateRef.current = state;

  const startDrag = useCallback((
    block: ScenarioBlock,
    areaEl: HTMLDivElement,
    startX: number,
    mode: DragMode,
  ) => {
    const areaWidth = areaEl.getBoundingClientRect().width;
    const msPerPx = totalMs / areaWidth;
    const originalStart = block.span.start;
    const originalEnd = block.span.end;
    const isMarker = isMarkerBlock(block);

    // One history entry per gesture, not per mousemove (F024). Keyed by block
    // AND mode so a move followed by a resize of the same block stay separate.
    const dragKey = `drag:${block.id}:${mode}`;

    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - startX;
      const deltMs = dx * msPerPx;

      if (mode === "move") {
        const newStart = Math.max(0, snap(originalStart + deltMs));
        onStateChange(moveBlock(stateRef.current, block.id, newStart), { coalesceKey: dragKey });
        return;
      }

      // Markers have no meaningful duration - ignore resize drags
      if (isMarker) return;

      if (mode === "resize-right") {
        const newEnd = Math.max(originalStart + MIN_RESIZE_DURATION_MS, snap(originalEnd + deltMs));
        onStateChange(resizeBlock(stateRef.current, block.id, { start: originalStart, end: newEnd }), { coalesceKey: dragKey });
        return;
      }

      // resize-left: clamp so start can't pass (end - min duration) or go negative
      const rawStart = snap(originalStart + deltMs);
      const newStart = Math.min(Math.max(0, rawStart), originalEnd - MIN_RESIZE_DURATION_MS);
      onStateChange(resizeBlock(stateRef.current, block.id, { start: newStart, end: originalEnd }), { coalesceKey: dragKey });
    };

    const onUp = () => {
      onEndCoalesce();
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [onStateChange, onEndCoalesce, totalMs]);

  // Ref for the marker overlay container - its width is the drag track for
  // marker drags.
  const markerLayerRef = useRef<HTMLDivElement>(null);
  // Tracks markers that were just dragged so the trailing click (which fires
  // after mouseup) doesn't open the popover.
  const draggedMarkerIdsRef = useRef<Set<string>>(new Set());

  return (
    <div ref={setTimelineRef} className="relative">
      {/* Vertical marker overlay - spans full row stack, sits above blocks
          but does not intercept clicks except on the line itself. */}
      <div
        ref={markerLayerRef}
        className="pointer-events-none absolute inset-0 z-30"
        style={{ left: labelWidth }}
      >
        {markerBlocks.map((m) => {
          const pct = ((m.span.start - ctxRange.start) / totalMs) * 100;
          if (pct < 0 || pct > 100) return null;
          const markerErrors = validationErrors.filter((e) => e.blockId === m.id);
          const markerHasWarning = markerErrors.some((e) => e.severity === "warning");
          const markerHasError = markerErrors.some((e) => e.severity === "error");
          const markerIndicatorColor = markerHasError
            ? "var(--status-fail)"
            : markerHasWarning
              ? "var(--status-warn)"
              : null;
          const color = markerIndicatorColor ?? blockColor(m.action);
          const label = MARKER_LABELS[m.action] ?? m.action;
          const isSelected = selectedBlockId === m.id;

          const beginMarkerDrag = (e: React.MouseEvent) => {
            if (e.button !== 0) return;
            const layerEl = markerLayerRef.current;
            if (!layerEl) return;
            e.preventDefault();
            e.stopPropagation();
            // Track whether this is actually a drag (vs a quiet click) so the
            // popover-opening click handler can decide whether to fire.
            let dragged = false;
            const startX = e.clientX;
            startDrag(m, layerEl, startX, "move");
            const moveDetect = (ev: MouseEvent) => {
              if (Math.abs(ev.clientX - startX) > 3) dragged = true;
            };
            const upDetect = () => {
              window.removeEventListener("mousemove", moveDetect);
              window.removeEventListener("mouseup", upDetect);
              if (dragged) {
                draggedMarkerIdsRef.current.add(m.id);
                // Clear on the next tick so the trailing click can see it
                setTimeout(() => {
                  draggedMarkerIdsRef.current.delete(m.id);
                }, 0);
              }
            };
            window.addEventListener("mousemove", moveDetect);
            window.addEventListener("mouseup", upDetect);
          };

          const markerEl = (
            <button
              type="button"
              data-block-id={m.id}
              className="pointer-events-auto absolute top-0 bottom-0 group cursor-ew-resize text-left"
              style={{ left: `${pct}%`, transform: "translateX(-50%)", width: 14 }}
              onMouseDown={beginMarkerDrag}
              onClick={(e) => {
                e.stopPropagation();
                // Suppress the click that follows a drag
                if (draggedMarkerIdsRef.current.has(m.id)) return;
                onBlockClick?.(m.id);
              }}
              title={markerErrors.length > 0
                ? markerErrors.map((e) => e.message).join("\n")
                : `${label} @ ${(m.span.start / 1000).toFixed(1)}s, draggable`}
            >
              {/* Vertical line */}
              <span
                className="block absolute top-0 bottom-0 left-1/2 -translate-x-1/2 pointer-events-none"
                style={{
                  width: isSelected ? 3 : 2,
                  background: color,
                  boxShadow: isSelected ? `0 0 0 1px var(--chalk)` : undefined,
                }}
              />
              {/* Top label chip */}
              <span
                data-block-label
                className={cn(
                  "absolute -top-px left-1/2 flex h-6 -translate-x-1/2 items-center whitespace-nowrap rounded-control bg-line-2 px-2.5 text-fs-caption text-text-1 pointer-events-none",
                  isSelected && "shadow-[inset_0_0_0_1px_var(--chalk)]",
                )}
              >
                {label}
                {markerIndicatorColor && (
                  <>
                    <AlertTriangle className="ml-0.5 inline h-2.5 w-2.5" aria-hidden="true" />
                    <span className="sr-only">has errors</span>
                  </>
                )}
              </span>
            </button>
          );

          // D-03: select-only — a click opens the Inspector (owned by the
          // parent) instead of an anchored popover.
          return <React.Fragment key={m.id}>{markerEl}</React.Fragment>;
        })}
        {hoverTimeMs != null && (() => {
          const hoverPct = ((hoverTimeMs - ctxRange.start) / totalMs) * 100;
          if (hoverPct < 0 || hoverPct > 100) return null;
          return (
            <div
              data-testid="timeline-hover-line"
              className="pointer-events-none absolute inset-y-0 border-l border-text-3"
              style={{ left: `${hoverPct}%` }}
            />
          );
        })()}
      </div>

      {rowBlocks.length === 0 && (
        <div className="flex border-t border-line-1" style={{ minHeight: 48 }}>
          <div
            className="flex shrink-0 items-center truncate pl-5 pr-2 text-fs-label text-text-4"
            style={{ width: labelWidth }}
          >
            {state.blocks.length === 0 ? "No blocks" : "(markers only)"}
          </div>
          <div className="relative flex-1" data-timeline-track />
        </div>
      )}

      {/* ── Site Limit row (REVIEWS MED #10 — single grouped row for ALL site_limit blocks) ─── */}
      {(() => {
        const siteLimitBlocks = rowBlocks.filter((b) => b.action === SITE_LIMIT_ACTION);
        if (siteLimitBlocks.length === 0) return null;

        // All site_limit blocks share a single row area; use SITE_LIMIT_ROW_ID as the area key.
        return (
          <div
            key={SITE_LIMIT_ROW_ID}
            className="flex h-10 border-t border-line-1"
          >
            {/* Sidebar label — "Site limit" */}
            <div
              className="flex shrink-0 items-center truncate pl-5 pr-2 text-fs-label text-text-3"
              style={{ width: labelWidth }}
              title="Site limit"
            >
              Site limit
            </div>
            {/* Shared block area for all site_limit blocks in this row */}
            <div
              className="relative flex-1"
              data-timeline-track
              ref={(el) => {
                if (el) areaRefs.current.set(SITE_LIMIT_ROW_ID, el);
                else areaRefs.current.delete(SITE_LIMIT_ROW_ID);
              }}
            >
              {siteLimitBlocks.map((block) => {
                const leftPct = ((block.span.start - ctxRange.start) / totalMs) * 100;
                const widthPct = ((block.span.end - block.span.start) / totalMs) * 100;
                const blockErrors = validationErrors.filter((e) => e.blockId === block.id);
                const hasErrors = blockErrors.length > 0;
                const isSelected = selectedBlockId === block.id;

                const beginSlDrag = (e: React.MouseEvent, dragMode: DragMode) => {
                  if (e.button !== 0) return;
                  const areaEl = areaRefs.current.get(SITE_LIMIT_ROW_ID);
                  if (!areaEl) return;
                  e.preventDefault();
                  e.stopPropagation();
                  startDrag(block, areaEl, e.clientX, dragMode);
                };

                const blockEl = (
                  <button
                    type="button"
                    data-block-id={block.id}
                    className={cn(
                      "absolute top-[3px] bottom-[3px] overflow-hidden rounded-[2px] cursor-grab active:cursor-grabbing text-left",
                      hasErrors && "ring-2 ring-red-500",
                      isSelected && "ring-2 ring-white"
                    )}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%`, zIndex: isSelected ? 10 : 1 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onBlockClick?.(block.id);
                    }}
                    onMouseDown={(e) => beginSlDrag(e, "move")}
                  >
                    <span
                      className="absolute inset-0 flex items-center whitespace-nowrap rounded-control border border-dashed border-chalk px-2.5 text-fs-caption text-chalk"
                      style={{
                        background: isSelected ? "rgba(250,250,250,0.12)" : "rgba(250,250,250,0.04)",
                      }}
                    >
                      <span
                        className="block absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize bg-black/0 hover:bg-white/40 z-20"
                        onMouseDown={(e) => beginSlDrag(e, "resize-left")}
                        onClick={(e) => e.stopPropagation()}
                        title="Drag to change start time"
                      />
                      <span className="truncate text-fs-caption" data-block-label>{block.label}</span>
                      <span
                        className="block absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize bg-black/0 hover:bg-white/40 z-20"
                        onMouseDown={(e) => beginSlDrag(e, "resize-right")}
                        onClick={(e) => e.stopPropagation()}
                        title="Drag to change duration"
                      />
                    </span>
                  </button>
                );

                // D-03: select-only — a click opens the Inspector instead of
                // an anchored SiteLimitBlockEditor popover.
                return (
                  <React.Fragment key={block.id}>
                    {blockEl}
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* ── Non-site-limit blocks — one row per block (unchanged behavior) ──────────── */}
      {rowBlocks.filter((b) => b.action !== SITE_LIMIT_ACTION).map((block) => {
        const leftPct = ((block.span.start - ctxRange.start) / totalMs) * 100;
        const widthPct = ((block.span.end - block.span.start) / totalMs) * 100;
        const blockErrors = validationErrors.filter((e) => e.blockId === block.id);
        const hasErrors = blockErrors.length > 0;
        const isSelected = selectedBlockId === block.id;

        const isMarker = isMarkerBlock(block);
        const beginDrag = (e: React.MouseEvent, mode: DragMode) => {
          if (e.button !== 0) return;
          const areaEl = areaRefs.current.get(block.id);
          if (!areaEl) return;
          e.preventDefault();
          e.stopPropagation();
          startDrag(block, areaEl, e.clientX, mode);
        };

        const blockEl = (
          <button
            type="button"
            data-block-id={block.id}
            className={cn(
              "absolute top-[3px] bottom-[3px] overflow-hidden rounded-[2px] cursor-grab active:cursor-grabbing text-left",
              hasErrors && "ring-2 ring-red-500",
              isSelected && "ring-2 ring-white"
            )}
            style={{ left: `${leftPct}%`, width: `${widthPct}%`, zIndex: isSelected ? 10 : 1 }}
            onClick={(e) => {
              e.stopPropagation();
              onBlockClick?.(block.id);
            }}
            onMouseDown={(e) => beginDrag(e, "move")}
          >
            <span
              className="absolute inset-0 opacity-[.82]"
              style={{ background: blockColor(block.action) }}
              aria-hidden="true"
            />
            <span className="relative flex h-full items-center px-2.5 select-none">
              {!isMarker && (
                <span
                  className="block absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize bg-black/0 hover:bg-white/40 z-20"
                  onMouseDown={(e) => beginDrag(e, "resize-left")}
                  onClick={(e) => e.stopPropagation()}
                  title="Drag to change start time"
                />
              )}
              <span
                className="truncate text-fs-caption"
                style={{ color: BLOCK_TEXT_ON_FILL }}
                data-block-label
              >
                {block.label}
              </span>
              {!isMarker && (
                <span
                  className="block absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize bg-black/0 hover:bg-white/40 z-20"
                  onMouseDown={(e) => beginDrag(e, "resize-right")}
                  onClick={(e) => e.stopPropagation()}
                  title="Drag to change duration"
                />
              )}
            </span>
          </button>
        );

        return (
          <div
            key={block.id}
            className="flex h-[52px] border-t border-line-1"
          >
            {/* Sidebar label */}
            <div
              className="flex shrink-0 items-center truncate pl-5 pr-2 text-fs-label text-text-3"
              style={{ width: labelWidth }}
              title={block.label}
            >
              {block.label}
            </div>
            {/* Block area */}
            <div
              className="relative flex-1"
              data-timeline-track
              ref={(el) => {
                if (el) areaRefs.current.set(block.id, el);
                else areaRefs.current.delete(block.id);
              }}
            >
              {blockEl}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ScenarioTimeline({
  state,
  onStateChange,
  onEndCoalesce,
  validationErrors,
  selectedBlockId,
  onBlockClick,
  onViewRangeChange,
  labelWidth = DEFAULT_LABEL_WIDTH,
  overviewSeries,
  hoverTimeMs,
  onHoverTimeChange,
  focusTimeMs,
}: ScenarioTimelineProps) {
  const rows = useMemo(() => deriveRows(state.blocks), [state.blocks]);
  const naturalRange = useMemo(() => computeNaturalRange(state.blocks), [state.blocks]);

  // User-controlled view range. Null = follow the natural range.
  const [viewRange, setViewRange] = useState<Range | null>(null);

  // If the user hasn't zoomed/panned, follow the natural range as blocks
  // grow. Once viewRange is set, leave it alone - the user can hit Fit to
  // restore the natural range.
  const effectiveRange: Range = viewRange ?? naturalRange;

  // Notify parent (so the physics preview chart can align its x-axis).
  useEffect(() => {
    onViewRangeChange?.(effectiveRange);
  }, [effectiveRange, onViewRangeChange]);

  // Shared focus state (D-02 Script panel row pin, reference `reveal`, JS
  // line 243): when a focus time lands outside the current view, recentre
  // the view on it, keeping the span. Reacts only to focusTimeMs itself
  // changing, not to every pan/zoom — re-running on effectiveRange would
  // fight the user's own drags.
  useEffect(() => {
    if (focusTimeMs == null) return;
    if (focusTimeMs >= effectiveRange.start && focusTimeMs <= effectiveRange.end) return;
    const totalDuration = naturalRange.end - naturalRange.start;
    const focusSpan = effectiveRange.end - effectiveRange.start;
    const newStart = Math.max(0, Math.min(totalDuration - focusSpan, focusTimeMs - focusSpan / 2));
    setViewRange({ start: newStart, end: newStart + focusSpan });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on focusTimeMs only
  }, [focusTimeMs]);

  const isZoomed = viewRange !== null;

  // Measures the rendered width of the ruler's tick row, so the tick
  // thinning below can react to the three-column layout squeeze, not just
  // the viewport width labelWidth already accounts for.
  const [tickAreaRef, tickAreaWidth] = useContainerWidth();
  const [overviewAreaRef, overviewAreaWidth] = useContainerWidth();

  const handleDragEnd = (event: DragEndEvent) => {
    const blockId = String(event.active.id);
    const newSpan = event.active.data.current?.getSpanFromDragEvent?.(event);
    if (!newSpan) return;

    // Convert newSpan (Range: {start: number, end: number}) to ms offset newStart
    const block = state.blocks.find((b) => b.id === blockId);
    if (!block) return;

    // Check if block was dragged to a different row
    const newRowId = event.over?.id ? String(event.over.id) : block.rowId;

    let nextState = moveBlock(state, blockId, newSpan.start);
    // If rowId changed, update block's rowId and target
    if (newRowId !== block.rowId) {
      nextState = {
        ...nextState,
        blocks: nextState.blocks.map((b) =>
          b.id === blockId
            ? { ...b, rowId: newRowId, target: newRowId }
            : b
        ),
      };
    }
    onStateChange(nextState);
  };

  const handleResizeEnd = (event: ResizeEndEvent) => {
    const blockId = String(event.active.id);
    const newSpan = event.active.data.current?.getSpanFromResizeEvent?.(event);
    if (!newSpan) return;

    onStateChange(resizeBlock(state, blockId, { start: newSpan.start, end: newSpan.end }));
  };

  const handleRangeChanged = (updateFn: (prev: Range) => Range) => {
    // Drive dnd-timeline's range from our viewRange state so library-internal
    // pans (if any) round-trip through React state.
    setViewRange((prev) => updateFn(prev ?? effectiveRange));
  };

  const handleBlockClick = (blockId: string) => {
    onBlockClick?.(blockId);
  };

  // ── Wheel zoom / pan ──────────────────────────────────────────────────────
  const scrollAreaRef = useRef<HTMLDivElement>(null);

  // ── Shared hover state (timeline side) — read-only, never touches builder
  // state (review finding 51-02 / T-51-03). Uses the same trackGeometry the
  // wheel handler and overview strip use (review finding 51-02 MEDIUM).
  const lastHoverEmitRef = useRef<number | null>(null);

  const handleBodyMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const geom = trackGeometry(el.getBoundingClientRect(), labelWidth);
    const fraction = geom.fractionAt(e.clientX);
    if (Number.isNaN(fraction) || fraction < 0 || fraction > 1) return;
    const raw = geom.timeAt(e.clientX, effectiveRange);
    const t = Math.round(raw / 100) * 100;
    if (lastHoverEmitRef.current === t) return;
    lastHoverEmitRef.current = t;
    onHoverTimeChange?.(t);
  };

  const handleBodyMouseLeave = () => {
    lastHoverEmitRef.current = null;
    onHoverTimeChange?.(null);
  };

  // Plain wheel = zoom around cursor; shift + wheel (or horizontal wheel) = pan.
  // Attached as a non-passive listener so we can preventDefault and not scroll
  // the page while the cursor is over the timeline.
  useEffect(() => {
    const el = scrollAreaRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      // Ignore wheels that originate inside the label column - let normal
      // scrolling happen there. trackGeometry is the single pointer-x <->
      // fraction mapping shared with the hover handler and overview strip
      // (review finding 51-02 MEDIUM) — drag/resize deliberately does NOT
      // go through it (see trackGeometry.ts header comment).
      const rect = el.getBoundingClientRect();
      const geom = trackGeometry(rect, labelWidth);
      const fraction = geom.fractionAt(e.clientX);
      if (Number.isNaN(fraction) || fraction < 0) return;

      e.preventDefault();

      const trackWidth = geom.trackWidth;
      if (trackWidth <= 0) return;

      const current = viewRange ?? naturalRange;
      const span = current.end - current.start;

      // Horizontal pan: shift+wheel, or any wheelDeltaX
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const dx = (e.shiftKey ? e.deltaY : e.deltaX);
        // 1 wheel unit ≈ 1 px pan
        const panMs = (dx / trackWidth) * span;
        const newStart = Math.max(0, current.start + panMs);
        setViewRange({ start: newStart, end: newStart + span });
        return;
      }

      // Zoom: wheel up = zoom in, wheel down = zoom out. Keep the start edge
      // fixed (so labels never get cropped) and only move the end edge.
      const zoomFactor = Math.exp(e.deltaY * 0.0015);
      const newSpan = Math.min(
        MAX_VIEW_DURATION_MS,
        Math.max(MIN_VIEW_DURATION_MS, span * zoomFactor),
      );
      if (newSpan === span) return;

      setViewRange({ start: current.start, end: current.start + newSpan });
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewRange, naturalRange, labelWidth]);

  // ── Overview scrubber: zoom presets + draggable window ───────────────────
  // "total" is the scenario's full natural extent (always starts at 0, see
  // computeNaturalRange) — the overview strip always maps across this whole
  // span, regardless of the current zoomed view.
  const total = naturalRange.end - naturalRange.start;
  const span = effectiveRange.end - effectiveRange.start;
  const totalS = total / 1000;
  const isLongDataset = totalS >= 7200;
  const presetSeconds = isLongDataset ? [7200, 1800, 600] : [300, 120, 60];
  const presetLabels = isLongDataset ? ["2 h", "30 min", "10 min"] : ["5 min", "2 min", "1 min"];

  const zoomPresets = useMemo(() => {
    const presets: { label: string; spanMs: number | null }[] = [{ label: "Fit", spanMs: null }];
    presetSeconds.forEach((s, i) => {
      if (s * 1000 < total) presets.push({ label: presetLabels[i], spanMs: s * 1000 });
    });
    return presets;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- presetSeconds/presetLabels are derived from totalS/isLongDataset each render, not stable refs
  }, [total, isLongDataset]);

  const pickZoomSpan = (spanMs: number) => {
    // Reference `pick` (JS line 260): centre on the hovered time when known,
    // else the current view midpoint.
    const center = hoverTimeMs ?? (effectiveRange.start + effectiveRange.end) / 2;
    const newSpan = Math.min(total, spanMs);
    const newStart = Math.max(0, Math.min(total - newSpan, center - newSpan / 2));
    setViewRange(newSpan >= total ? null : { start: newStart, end: newStart + newSpan });
  };

  const viewLabel = isZoomed
    ? `Showing ${formatScenarioClock(effectiveRange.start)}–${formatScenarioClock(effectiveRange.end)} of ${formatScenarioClock(total)}`
    : `Showing all ${formatDuration(Math.round(totalS))}`;

  // Overview strip pointer drag (reference `ovDown`, JS line 261). Element-
  // scoped pointer capture — no window listeners, so no unmount cleanup is
  // needed (review finding 51-02 LOW / T-51-03).
  const overviewGrabRef = useRef<{ offsetMs: number; spanMs: number } | null>(null);

  const applyOverviewDrag = (
    clientX: number,
    rect: { left: number; width: number },
    offsetMs: number,
    spanMs: number,
  ) => {
    const geom = trackGeometry(rect, 0);
    const t = geom.fractionAt(clientX) * total;
    const newStart = Math.max(0, Math.min(total - spanMs, t - offsetMs));
    setViewRange({ start: newStart, end: newStart + spanMs });
  };

  const handleOverviewPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (span >= total) return; // not zoomed - strip ignores the press entirely
    const rect = e.currentTarget.getBoundingClientRect();
    const geom = trackGeometry(rect, 0);
    const t = geom.fractionAt(e.clientX) * total;
    const offsetMs = t >= effectiveRange.start && t <= effectiveRange.end ? t - effectiveRange.start : span / 2;
    e.currentTarget.setPointerCapture(e.pointerId);
    overviewGrabRef.current = { offsetMs, spanMs: span };
    applyOverviewDrag(e.clientX, rect, offsetMs, span);
  };

  const handleOverviewPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const grab = overviewGrabRef.current;
    if (!grab) return;
    applyOverviewDrag(e.clientX, e.currentTarget.getBoundingClientRect(), grab.offsetMs, grab.spanMs);
  };

  const endOverviewDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    // Always release — a release call when nothing is captured is a no-op
    // per spec, and gating it on hasPointerCapture is untestable in jsdom
    // (the project-wide stub in test-setup.ts always reports false).
    if (overviewGrabRef.current) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    overviewGrabRef.current = null;
  };

  // Overview strip tick labels: same shared timeTickStep table the Timeline
  // ruler below uses (keyed on the full run length, since the overview strip
  // always spans the whole run regardless of zoom), then thinned by the
  // strip's own measured width the same way the ruler thins its ticks.
  // Previously a fixed 2-min step regardless of run length (reference
  // `ovStep`, JS line 258) produced 29 overlapping, unreadable labels for
  // the default 1h blank-scenario case.
  const MIN_TICK_LABEL_SPACING_PX = 64;
  const overviewTickStepMs = timeTickStep(totalS) * 1000;
  const allOverviewTicks: number[] = [];
  for (let t = overviewTickStepMs; t < total; t += overviewTickStepMs) {
    allOverviewTicks.push(t);
  }
  const maxOverviewTicksForWidth = overviewAreaWidth > 0
    ? Math.max(1, Math.floor(overviewAreaWidth / MIN_TICK_LABEL_SPACING_PX))
    : allOverviewTicks.length;
  const overviewTickStride = Math.max(1, Math.ceil(allOverviewTicks.length / maxOverviewTicksForWidth));
  const overviewTicks = overviewTickStride > 1
    ? allOverviewTicks.filter((_, i) => i % overviewTickStride === 0)
    : allOverviewTicks;

  const overviewSeriesMax = overviewSeries && overviewSeries.length > 0
    ? Math.max(1, ...overviewSeries.map((p) => Math.max(p.expectedKw, p.siteLimitKw ?? 0)))
    : 1;
  const overviewYFor = (kw: number) => (100 - (kw / (overviewSeriesMax * 1.1)) * 100).toFixed(2);
  const overviewExpectedPoints = overviewSeries
    ?.map((p) => `${p.t},${overviewYFor(p.expectedKw)}`)
    .join(" ");
  const overviewLimitPoints = overviewSeries
    ?.filter((p): p is typeof p & { siteLimitKw: number } => p.siteLimitKw != null)
    .map((p) => `${p.t},${overviewYFor(p.siteLimitKw)}`)
    .join(" ");

  const windowLeftPct = total > 0 ? (effectiveRange.start / total) * 100 : 0;
  const windowWidthPct = total > 0 ? Math.min(100, (span / total) * 100) : 100;

  // Timeline body tick row — spaced by the shared timeTickStep so these
  // ticks and the Power preview's x-axis ticks fall on the same times.
  const spanS = span / 1000;
  const tickStepMs = timeTickStep(spanS) * 1000;
  const timelineTicks: number[] = [];
  for (
    let t = Math.ceil(effectiveRange.start / tickStepMs) * tickStepMs;
    t <= effectiveRange.end + 1;
    t += tickStepMs
  ) {
    timelineTicks.push(t);
  }

  // timeTickStep picks a step from the time span alone, with no idea how
  // narrow the rendered tick row actually is (e.g. Script + Inspector both
  // open at 1280px) — label-less-dense, evenly-spaced thinning keeps the
  // already-shared step (SB40 "tick step stays even") while stopping labels
  // from overlapping into illegible mush in that layout.
  const maxTicksForWidth = tickAreaWidth > 0
    ? Math.max(1, Math.floor(tickAreaWidth / MIN_TICK_LABEL_SPACING_PX))
    : timelineTicks.length;
  const tickStride = Math.max(1, Math.ceil(timelineTicks.length / maxTicksForWidth));
  const visibleTimelineTicks = tickStride > 1
    ? timelineTicks.filter((_, i) => i % tickStride === 0)
    : timelineTicks;

  return (
    <div className="flex flex-col gap-3 min-w-0">
      {/* Overview panel */}
      <div
        className="grid items-center rounded-panel border border-line-2 bg-chart-well py-3 pr-6"
        style={{ gridTemplateColumns: `${labelWidth}px minmax(0,1fr)` }}
      >
        <div className="flex flex-col pl-5 leading-[1.35]">
          <span className="text-fs-label">Whole run</span>
          <span className="text-fs-caption text-text-4">{viewLabel}</span>
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-1 gap-y-3">
            <span className="mr-1.5 text-fs-label text-text-4">Zoom</span>
            {zoomPresets.map((preset) => {
              const active = preset.label === "Fit"
                ? !isZoomed
                : Math.abs(Math.min(total, preset.spanMs as number) - span) < 1000;
              return (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => (preset.label === "Fit" ? setViewRange(null) : pickZoomSpan(preset.spanMs as number))}
                  className={cn(
                    "relative h-8 min-w-11 flex-none whitespace-nowrap rounded-control px-2.5 text-fs-label before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-['']",
                    active ? "bg-line-2 text-text-1" : "text-text-3 hover:bg-surface-3",
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div
            ref={overviewAreaRef}
            data-testid="timeline-overview"
            className="relative h-11 touch-none select-none overflow-hidden rounded-control bg-surface-1 cursor-grab"
            onPointerDown={handleOverviewPointerDown}
            onPointerMove={handleOverviewPointerMove}
            onPointerUp={endOverviewDrag}
            onPointerCancel={endOverviewDrag}
          >
            <svg
              aria-hidden="true"
              viewBox={`0 0 ${Math.max(total, 1)} 100`}
              preserveAspectRatio="none"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              {overviewExpectedPoints && (
                <polyline
                  points={overviewExpectedPoints}
                  fill="none"
                  stroke="var(--data-primary)"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {overviewLimitPoints && (
                <polyline
                  points={overviewLimitPoints}
                  fill="none"
                  stroke="var(--data-limit)"
                  strokeWidth={1}
                  strokeDasharray="4 3"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>
            {overviewTicks.map((t) => (
              <span
                key={t}
                className="pointer-events-none absolute bottom-0.5 px-1 text-fs-caption text-text-4"
                style={{ left: `${(t / total) * 100}%`, transform: "translateX(-50%)" }}
              >
                {formatScenarioClock(t)}
              </span>
            ))}
            <div
              className="pointer-events-none absolute inset-y-0 rounded-control border border-chalk bg-[rgba(250,250,250,0.08)]"
              style={{ left: `${windowLeftPct}%`, width: `${windowWidthPct}%` }}
            />
          </div>
        </div>
      </div>

      {/* Timeline panel */}
      <div className="overflow-hidden rounded-panel border border-line-2 bg-chart-well">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-line-1 px-5 py-3.5">
          <h2 className="m-0 text-fs-section font-normal">Timeline</h2>
        </div>
        <div
          className="relative pb-3 pr-6"
          onMouseMove={handleBodyMouseMove}
          onMouseLeave={handleBodyMouseLeave}
        >
          <div className="grid" style={{ gridTemplateColumns: `${labelWidth}px minmax(0,1fr)` }}>
            <span />
            <div ref={tickAreaRef} className="relative h-7 text-fs-caption text-text-4">
              {visibleTimelineTicks.map((t) => {
                const pct = ((t - effectiveRange.start) / span) * 100;
                const tx = (t - effectiveRange.start) < span * 0.03
                  ? "0"
                  : (effectiveRange.end - t) < span * 0.03
                    ? "-100%"
                    : "-50%";
                return (
                  <span
                    key={t}
                    className="absolute top-1"
                    style={{ left: `${pct}%`, transform: `translateX(${tx})` }}
                  >
                    {formatScenarioClock(t)}
                  </span>
                );
              })}
            </div>
          </div>
          <div ref={scrollAreaRef} data-testid="timeline-scroll-area">
            <TimelineContext
              range={effectiveRange}
              onRangeChanged={handleRangeChanged}
              onDragEnd={handleDragEnd}
              onResizeEnd={handleResizeEnd}
              sidebarWidth={labelWidth}
            >
              <TimelineRows
                rows={rows}
                state={state}
                onStateChange={onStateChange}
                onEndCoalesce={onEndCoalesce}
                validationErrors={validationErrors}
                selectedBlockId={selectedBlockId}
                onBlockClick={handleBlockClick}
                labelWidth={labelWidth}
                hoverTimeMs={hoverTimeMs}
              />
            </TimelineContext>
          </div>
        </div>
        {/* Hint footer - only visible until the user zooms */}
        {!isZoomed && state.blocks.length > 0 && (
          <div className="border-t border-line-1 px-5 py-2 text-fs-caption text-text-4">
            Scroll zooms, Shift+scroll pans
          </div>
        )}
      </div>
    </div>
  );
}
