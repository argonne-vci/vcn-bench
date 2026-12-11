// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Theme-aware styling for the Recharts default tooltip.
 *
 * The bug this fixes is NOT the one it looks like. Four charts set
 * `labelStyle={{ color: "#111" }}` — near-black text — which reads like a
 * dark-mode contrast failure. It is not: Recharts hardcodes the tooltip box
 * background to `#fff` (`recharts/lib/component/DefaultTooltipContent.js:108`)
 * and nothing in this app overrode it, so dark text on a white box was legible
 * in both modes.
 *
 * The real defect is the white box itself. On a dark dashboard, hovering a
 * chart flashed a white panel. So the fix is to style the CONTAINER from the
 * theme, and let the text follow it.
 *
 * Deliberately narrow: this is the popover treatment and nothing else. It does
 * not touch series colours, axes, grid or legend — an earlier attempt to
 * centralize all of that changed the palette and was reverted (see the revert
 * of fa49216). If a future change wants a full chart theme, this file is a
 * reasonable seed, but the palette is a separate decision that needs eyes on a
 * running screen first.
 */

/**
 * Matches DESIGN.md's tooltip treatment: a `--surface-3` fill with a
 * `--line-3` border (DSYS-04, Phase 52 — the old `popover`/`popover-border`
 * shadcn tokens this used to read from are gone).
 */
export const RECHARTS_TOOLTIP = {
  contentStyle: {
    backgroundColor: "var(--surface-3)",
    border: "1px solid var(--line-3)",
    borderRadius: "var(--radius-panel)",
    color: "var(--text-1)",
  },
  labelStyle: {
    color: "var(--text-1)",
    fontWeight: 600,
  },
  itemStyle: {
    color: "var(--text-1)",
  },
} as const;
