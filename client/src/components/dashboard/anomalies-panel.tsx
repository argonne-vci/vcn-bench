// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * AnomaliesPanel — Phase 49 Plan 06 Task 1 (DASH-01).
 *
 * Renders the `Anomaly[]` list produced by `buildAnomalies` (client/src/lib/anomalies.ts).
 * Reference: `Live Dashboard v5.dc.html` lines 187-192 (markup), JS 347-353/410.
 */
import React from "react";
import { anomalyCountText, type Anomaly } from "@/lib/anomalies";
import { MISSING_DASH } from "@/lib/format";

interface AnomaliesPanelProps {
  anomalies: Anomaly[];
  isDone: boolean;
  selectedKey?: string | null;
  onPick?: (anomaly: Anomaly) => void;
}

const VISIBLE_CAP = 6;

function formatAtS(atS: number | null): string {
  if (atS === null) return MISSING_DASH;
  const minutes = Math.floor(atS / 60);
  const seconds = atS % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function AnomaliesPanel({ anomalies, isDone, selectedKey, onPick }: AnomaliesPanelProps) {
  const [expanded, setExpanded] = React.useState(false);

  const count = anomalies.length;
  const visible = expanded ? anomalies : anomalies.slice(0, VISIBLE_CAP);
  const hiddenCount = Math.max(0, count - VISIBLE_CAP);

  return (
    <div className="flex min-h-0 flex-col gap-2.5 overflow-hidden bg-bg-page px-5 py-4">
      <div className="flex items-baseline justify-between">
        <h3 className="m-0 text-fs-label font-medium">Anomalies</h3>
        <span className={`text-fs-caption ${count > 0 ? "text-status-fail-text" : "text-text-4"}`}>
          {anomalyCountText(count, isDone)}
        </span>
      </div>
      {count === 0 ? (
        <span className="pt-2 text-fs-label text-text-4">Nothing needs attention.</span>
      ) : (
        <>
          <div className="flex flex-col">
            {visible.map((anomaly) => {
              const isSelected = selectedKey === anomaly.key;
              const dotClass = anomaly.tone === "fail" ? "bg-status-fail-text" : "bg-status-warn";
              const toneClass = anomaly.tone === "fail" ? "text-status-fail-text" : "text-status-warn";
              return (
                <button
                  key={anomaly.key}
                  type="button"
                  aria-label={`${anomaly.what}: ${anomaly.label}, ${anomaly.detail}`}
                  onClick={() => onPick?.(anomaly)}
                  className={`-mx-1.5 grid grid-cols-[8px_90px_1fr_auto] items-baseline gap-2.5 rounded-control px-1.5 py-1.5 text-left text-fs-caption hover:bg-surface-2 ${
                    isSelected ? "bg-surface-3" : ""
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
                  <span className="truncate font-mono">{anomaly.label}</span>
                  <span className="min-w-0 truncate">
                    <span className={toneClass}>{anomaly.what}</span>{" "}
                    <span className="text-text-4">{anomaly.detail}</span>
                  </span>
                  <span className="tabular-nums text-text-4">{formatAtS(anomaly.atS)}</span>
                </button>
              );
            })}
          </div>
          {count > VISIBLE_CAP && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="text-fs-caption text-text-3 underline underline-offset-[3px]"
            >
              {expanded ? "Show fewer" : `+${hiddenCount} more`}
            </button>
          )}
        </>
      )}
    </div>
  );
}
