// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared block colour + marker/bar classification — Plan 51-01 (PD-51-15).
 *
 * `blockColor`/`BLOCK_TEXT_ON_FILL` give the timeline (Plan 51-02), the
 * Inspector (Plan 51-04) and the Script panel (Plan 51-07) one action →
 * v3 CSS-variable colour map, replacing the 7 distinct legacy Tailwind
 * palette classes / hex literals previously scattered across
 * `ScenarioTimeline.tsx` (`getBlockBg`, marker hex colours).
 *
 * `isMarkerBlock`/`MARKER_ACTIONS` are moved here unchanged from
 * `ScenarioTimeline.tsx:31-45` (review finding 51-07 HIGH — classification
 * by optional `blockKind` was duplicated per-component; a toolbar-created
 * setpoint/envelope block, which has no `blockKind`, was at risk of being
 * classified as a marker in one component and a bar in another). With one
 * shared rule, the timeline, Inspector and Script panel all classify the
 * exact toolbar template shape (`TimelineToolbar.tsx`'s `handleAddBlock` —
 * target "all", rowId "all", no `blockKind`) identically.
 */
import type { ScenarioBlock } from "../../../lib/scenarioTypes";
import { SITE_LIMIT_ACTION } from "../../../lib/siteLimitConstants";

/** Near-black text colour used on top of a filled block/chip background. */
export const BLOCK_TEXT_ON_FILL = "var(--bg-page)";

/**
 * Map a block's action to its v3 ramp/data CSS-variable colour. Actions the
 * 5-step ramp has no dedicated slot for fall back to the neutral
 * `--data-other` grey (UI-SPEC "7 actions vs 5 ramp steps").
 */
export function blockColor(action: string): string {
  switch (action) {
    case "control.session.start":
      return "var(--ramp-3)";
    case "control.session.stop":
      return "var(--ramp-5)";
    case "control.setpoint":
      return "var(--ramp-2)";
    case "control.envelope":
      return "var(--ramp-4)";
    case "program.enroll":
    case "program.unenroll":
      return "var(--text-1)";
    case SITE_LIMIT_ACTION:
      return "var(--data-limit)";
    default:
      return "var(--data-other)";
  }
}

/** Block actions rendered as point-in-time markers - not resizable. */
export const MARKER_ACTIONS: ReadonlySet<string> = new Set([
  "control.session.start",
  "control.session.stop",
  "program.enroll",
  "program.unenroll",
]);

// blockKind checked first — fleet session blocks (blockKind='duration') must
// render as bars even though their action is in MARKER_ACTIONS. Legacy CSMS
// Injection blocks with no blockKind fall back to the action-based check.
export function isMarkerBlock(block: ScenarioBlock): boolean {
  if (block.blockKind === 'duration') return false;
  if (block.blockKind === 'marker') return true;
  return MARKER_ACTIONS.has(block.action);
}
