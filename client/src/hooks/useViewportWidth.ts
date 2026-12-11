// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useViewportWidth — Phase 50 Plan 01 (D-01 / PD-50-01).
 *
 * Shared viewport-width hook: returns the raw `window.innerWidth`, updated on
 * every `resize` event, and removes its listener on unmount. Every reference
 * screen (`Runs v3.dc.html`, `Scenarios v3.dc.html`, `Audit Packs v3.dc.html`,
 * `Scenario Detail v1.dc.html`) implements this exact pattern independently
 * via `componentDidMount`/`componentWillUnmount` — this hook collapses the
 * four duplicated implementations into one.
 *
 * No shared "breakpoint" enum is exported: each consumer screen derives its
 * own boolean flags from the returned number (per CONTEXT.md's D-01 and the
 * UI-SPEC's Responsive Breakpoint Contract). The four numeric cutoffs below
 * are shared because all four reference screens happen to use the identical
 * values, not because this hook defines a breakpoint system.
 */
import { useState, useEffect } from "react";

/** Below this width: template-card grids / KPI strips drop to their phone layout. */
export const PHONE_BELOW = 640;
/** Below this width: a shared table stacks into label/value card rows. */
export const NARROW_BELOW = 760;
/** Below this width: template-card grids drop from 3 columns to 2. */
export const TABLET_BELOW = 1024;
/** At or above this width: the Runs table shows its widest optional columns. */
export const WIDE_FROM = 1180;

export function useViewportWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window === "undefined" ? 1024 : window.innerWidth,
  );

  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return width;
}
