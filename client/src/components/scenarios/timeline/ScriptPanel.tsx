// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ScriptPanel — read-only chronological event list for the Scenario Builder
 * (D-02, Plan 51-07). Derives every timeline event from `state.blocks` with
 * no network call and no stored data (`Scenario Builder v4.dc.html` lines
 * 58-63). Hover/focus reports the row's time through `onHoverTime`; a click
 * (or Enter, via the native button) pins it through `onPin` — the panel
 * never mutates scenario state.
 *
 * Marker-vs-bar classification reuses the shared `isMarkerBlock` rule
 * (`./blockColors`, Plan 51-01) so a toolbar-created CSMS block with no
 * `blockKind` (setpoint/envelope/session-start templates,
 * `TimelineToolbar.tsx`'s `handleAddBlock`) is classified identically here,
 * on the timeline, and in the Inspector — never branching on
 * `blockKind === "duration"` alone (review finding 51-07 HIGH).
 */
import React from "react";
import type { ScenarioBlock } from "@/lib/scenarioTypes";
import type { ValidationError } from "@/lib/scenarioValidation";
import { SITE_LIMIT_ACTION } from "@/lib/siteLimitConstants";
import { formatScenarioClock } from "@/lib/builder-time";
import { blockColor, isMarkerBlock } from "./blockColors";

export interface ScriptRow {
  key: string;
  t: number;
  label: string;
  detail: string;
  color: string;
  blockId: string | null;
  hasError: boolean;
}

interface RawRow extends ScriptRow {
  order: number;
}

/** Print a kW value with up to one decimal, dropping a trailing ".0". */
function formatKw(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Pure projection of `state.blocks` into the Script panel's chronological
 * row list. No side effects, no backend call (D-02). Classification order
 * matches the review-round decision exactly: `isMarkerBlock` first (one
 * `:at` row), otherwise a bar (`:start`/`:end` rows) whose copy is chosen by
 * action/blockKind — never `blockKind === "duration"` alone.
 */
export function buildScriptRows(
  blocks: ScenarioBlock[],
  opts: { vcnCount: number; scenarioEndMs: number | null; erroredBlockIds: Set<string> },
): ScriptRow[] {
  const rows: RawRow[] = [];
  let order = 0;

  const targetDetail = (target: string): string =>
    target === "all" ? `All ${opts.vcnCount} VCNs` : target;

  for (const block of blocks) {
    const color = blockColor(block.action);
    const hasError = opts.erroredBlockIds.has(block.id);

    if (isMarkerBlock(block)) {
      let label: string;
      let detail: string;
      switch (block.action) {
        case "control.session.start":
          label = "Session start";
          detail = block.target;
          break;
        case "control.session.stop":
          label = "Session stop";
          detail = block.target;
          break;
        case "program.enroll":
          label = "Enroll";
          detail = targetDetail(block.target);
          break;
        case "program.unenroll":
          label = "Unenroll";
          detail = targetDetail(block.target);
          break;
        default:
          label = block.label;
          detail = targetDetail(block.target);
      }
      rows.push({
        key: `${block.id}:at`,
        t: block.span.start,
        label,
        detail,
        color,
        blockId: block.id,
        hasError,
        order: order++,
      });
      continue;
    }

    let startLabel: string;
    let startDetail: string;
    let endLabel: string;
    let endDetail: string;

    if (block.blockKind === "duration" && block.action === "control.session.start") {
      startLabel = `${block.target} arrives`;
      startDetail = `Departs at t+${formatScenarioClock(block.span.end)}`;
      endLabel = `${block.target} departs`;
      endDetail = "";
    } else if (block.action === SITE_LIMIT_ACTION) {
      const kw = formatKw(Number(block.params.kw));
      startLabel = "Site limit starts";
      startDetail = `Limit ${kw} kW`;
      endLabel = "Site limit ends";
      endDetail = `End of ${kw} kW step`;
    } else if (block.action === "control.setpoint") {
      const kw = formatKw(Number(block.params.kw));
      startLabel = "Setpoint starts";
      startDetail = `${kw} kW per VCN`;
      endLabel = "Setpoint ends";
      endDetail = "";
    } else if (block.action === "control.envelope") {
      const maxKw = formatKw(Number(block.params.max_kw));
      startLabel = "Envelope starts";
      startDetail = `Max ${maxKw} kW`;
      endLabel = "Envelope ends";
      endDetail = "";
    } else {
      startLabel = `${block.label} starts`;
      startDetail = "";
      endLabel = `${block.label} ends`;
      endDetail = "";
    }

    rows.push({
      key: `${block.id}:start`,
      t: block.span.start,
      label: startLabel,
      detail: startDetail,
      color,
      blockId: block.id,
      hasError,
      order: order++,
    });
    rows.push({
      key: `${block.id}:end`,
      t: block.span.end,
      label: endLabel,
      detail: endDetail,
      color,
      blockId: block.id,
      hasError,
      order: order++,
    });
  }

  if (opts.scenarioEndMs != null && opts.scenarioEndMs > 0) {
    rows.push({
      key: "scenario-end",
      t: opts.scenarioEndMs,
      label: "Scenario ends",
      detail: "",
      color: "var(--text-4)",
      blockId: null,
      hasError: false,
      order: order++,
    });
  }

  rows.sort((a, b) => a.t - b.t || a.order - b.order);

  return rows.map((r) => ({
    key: r.key,
    t: r.t,
    label: r.label,
    detail: r.detail,
    color: r.color,
    blockId: r.blockId,
    hasError: r.hasError,
  }));
}

export interface ScriptPanelProps {
  blocks: ScenarioBlock[];
  vcnCount: number;
  scenarioEndMs: number | null;
  validationErrors: ValidationError[];
  selectedBlockId: string | null;
  onHoverTime: (t: number | null) => void;
  onPin: (t: number, blockId: string | null) => void;
}

export function ScriptPanel({
  blocks,
  vcnCount,
  scenarioEndMs,
  validationErrors,
  selectedBlockId,
  onHoverTime,
  onPin,
}: ScriptPanelProps): React.ReactElement {
  const erroredBlockIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const err of validationErrors) {
      if (err.severity === "error") ids.add(err.blockId);
    }
    return ids;
  }, [validationErrors]);

  const rows = React.useMemo(
    () => buildScriptRows(blocks, { vcnCount, scenarioEndMs, erroredBlockIds }),
    [blocks, vcnCount, scenarioEndMs, erroredBlockIds],
  );

  // Dedupe hover/focus emissions at the panel boundary (review finding
  // 51-07 LOW): moving keyboard focus onto a row and then the pointer onto
  // the same row must report that row's time once, not twice. `onPin` is
  // never deduped — each click/Enter pins again.
  const lastEmittedRef = React.useRef<number | null | undefined>(undefined);
  const emitHover = React.useCallback(
    (t: number | null) => {
      if (t !== lastEmittedRef.current) {
        lastEmittedRef.current = t;
        onHoverTime(t);
      }
    },
    [onHoverTime],
  );

  return (
    <section aria-label="Script" className="overflow-hidden rounded-panel border border-line-2">
      <div className="flex flex-col gap-0.5 border-b border-line-2 px-[18px] py-4">
        <h3 className="m-0 text-fs-body font-normal">Script</h3>
        <span className="text-fs-caption text-text-4">Every event in order</span>
      </div>
      <ol className="m-0 max-h-[calc(100vh-200px)] list-none overflow-y-auto p-0">
        {rows.map((row) => (
          <li key={row.key}>
            <button
              type="button"
              onClick={() => onPin(row.t, row.blockId)}
              onMouseEnter={() => emitHover(row.t)}
              onMouseLeave={() => emitHover(null)}
              onFocus={() => emitHover(row.t)}
              onBlur={() => emitHover(null)}
              className={`grid w-full grid-cols-[52px_10px_minmax(0,1fr)] items-baseline gap-2.5 border-t border-line-1 px-[18px] py-2.5 text-left hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-chalk ${
                row.blockId === selectedBlockId ? "bg-surface-3" : ""
              }`}
            >
              <span className="font-mono text-fs-caption text-text-3">
                t+{formatScenarioClock(row.t)}
              </span>
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 self-center rounded-[2px]"
                style={{ background: row.color }}
              />
              <div className="flex min-w-0 flex-col">
                <span
                  className={
                    row.hasError ? "text-fs-label text-status-fail-text" : "text-fs-label text-text-1"
                  }
                >
                  {row.label}
                </span>
                {row.detail && <span className="text-fs-caption text-text-4">{row.detail}</span>}
              </div>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
