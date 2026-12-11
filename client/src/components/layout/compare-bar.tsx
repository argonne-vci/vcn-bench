// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";

/**
 * CompareBar — v3 sticky selection bar for run multi-select (Phase 50 Plan 09).
 *
 * Renders nothing at count 0 (Runs v3.dc.html:74-80; UI Considerations
 * "zero-one-many — Runs bulk selection"). At count >= 1 it shows "{N} selected",
 * `note` (from `selectionNote`), "Compare" (enabled only via `canCompare`),
 * "Delete" (destructive text button, new this phase), and "Clear".
 *
 * Plain `<button>` + v3 utility classes, per the established Login/Live
 * Dashboard/Run Detail v3 precedent — not the legacy `Button` component.
 */
export interface CompareBarProps {
  count: number;
  note: string;
  canCompare: boolean;
  onClear: () => void;
  onCompare: () => void;
  onDelete: () => void;
}

/**
 * The note shown beside the selection count. `hasActive` wins over the
 * count-based messages — a running run in the selection always blocks
 * Compare, regardless of how many runs are selected.
 */
export function selectionNote({
  count,
  hasActive,
}: {
  count: number;
  hasActive: boolean;
}): string {
  if (hasActive) return "Running runs can't be compared";
  if (count < 2) return "Compare needs 2–4 runs";
  if (count > 4) return "Compare takes up to 4 runs";
  return "";
}

export function CompareBar({
  count,
  note,
  canCompare,
  onClear,
  onCompare,
  onDelete,
}: CompareBarProps) {
  if (count === 0) return null;
  return (
    <div
      role="region"
      aria-label="Selection actions"
      className="sticky bottom-6 z-20 mx-auto mt-6 flex max-w-[calc(100%-40px)] flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-line-3 bg-surface-3 py-2.5 pl-5 pr-2.5"
    >
      <span className="text-fs-label whitespace-nowrap">{count} selected</span>
      <span className="text-fs-label text-text-4">{note}</span>
      <button
        type="button"
        disabled={!canCompare}
        onClick={onCompare}
        className={
          canCompare
            ? "h-10 rounded-control bg-chalk px-4 text-fs-label text-bg-page"
            : "h-10 rounded-control bg-line-2 px-4 text-fs-label text-text-4"
        }
      >
        Compare
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="h-10 rounded-control px-3.5 text-fs-label text-status-fail-text hover:bg-line-2"
      >
        Delete
      </button>
      <button type="button" onClick={onClear} className="text-fs-label text-text-3">
        Clear
      </button>
    </div>
  );
}
