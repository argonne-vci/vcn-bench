// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared Scenario Builder time helpers — Plan 51-01 (PD-51-15).
 *
 * `formatScenarioClock` and `countActiveSessionsAt` are pure, tested helpers
 * so the Power preview (this plan), the timeline (Plan 51-02), the Script
 * panel (Plan 51-07) and the hover crosshair (Plan 51-10) all format
 * scenario time and count active sessions identically — one implementation,
 * not a per-component copy.
 */
import type { ScenarioBlock } from "./scenarioTypes";

/**
 * Format a millisecond offset as the reference's scenario clock: "m:ss"
 * under an hour, "h:mm:ss" at an hour or more. Seconds are floored (never
 * rounded, so 59,999 ms reads "0:59" not "1:00"). Negative input clamps to
 * 0 (reference `fmt`, `Scenario Builder v4.dc.html` JS line 216).
 */
export function formatScenarioClock(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Count fleet charging sessions active at time `tMs` — blocks with
 * `blockKind: "duration"` and `action: "control.session.start"` whose span
 * covers `tMs` (start inclusive, end exclusive). Markers, site-limit blocks
 * and setpoints are ignored; this counts only real per-VCN charging
 * sessions, matching the fleet-session shape
 * `extractFleetSessionsFromBlocks` (`shared/demandEnvelope.ts`) projects.
 */
export function countActiveSessionsAt(blocks: ScenarioBlock[], tMs: number): number {
  let count = 0;
  for (const b of blocks) {
    if (b.blockKind !== "duration") continue;
    if (b.action !== "control.session.start") continue;
    if (tMs >= b.span.start && tMs < b.span.end) count++;
  }
  return count;
}
