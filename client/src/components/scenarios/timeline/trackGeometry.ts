// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * trackGeometry — the single pointer-x <-> track-fraction <-> time mapping
 * shared by the timeline's wheel-zoom handler, its hover handler (Plan
 * 51-02 Task 3) and the overview scrubber strip (Plan 51-02 Task 2).
 *
 * Review finding 51-02 MEDIUM: before this module, the sidebar/label-column
 * width was baked independently into the wheel handler, the marker overlay
 * CSS `left`, and (with this plan) the hover handler and overview strip —
 * four independent places that could silently drift out of sync as the
 * label column's width changed from the fixed 120px sidebar to the
 * responsive 190/112px label column. `trackGeometry` is the one place that
 * maps a `clientX` to a fraction of the track (the area to the right of the
 * label column) and, from there, to a scenario time.
 *
 * Deliberately NOT used by drag/resize: `startDrag` in ScenarioTimeline.tsx
 * measures the track element's own width directly and works in pixel deltas
 * from the drag's start point, so the label column never enters that math
 * and must stay byte-for-byte unchanged (ROADMAP criterion 2).
 */

export interface TrackGeometry {
  /** Absolute (viewport) x where the track begins, i.e. past the label column. */
  trackLeft: number;
  /** Track width in px; 0 when the container is narrower than the label column. */
  trackWidth: number;
  /**
   * Fraction of the track a given viewport x falls at. Unclamped: a value
   * below 0 means the pointer is over the label column, and a value above 1
   * means the pointer is past the right edge of the track. Returns NaN when
   * trackWidth is 0 (division by zero would otherwise silently yield
   * +/-Infinity or NaN depending on sign, which is worse to debug).
   */
  fractionAt(clientX: number): number;
  /** Maps a viewport x to a scenario time given the current visible view range. */
  timeAt(clientX: number, view: { start: number; end: number }): number;
}

/**
 * Build a `TrackGeometry` for a container whose bounding rect is `rect` and
 * whose label column is `labelWidth` px wide. Pass the overview strip's own
 * rect with `labelWidth: 0` — it sits in the right-hand grid cell with no
 * label column of its own.
 */
export function trackGeometry(
  rect: { left: number; width: number },
  labelWidth: number,
): TrackGeometry {
  const trackLeft = rect.left + labelWidth;
  const trackWidth = Math.max(0, rect.width - labelWidth);

  const fractionAt = (clientX: number): number => {
    if (trackWidth === 0) return NaN;
    return (clientX - trackLeft) / trackWidth;
  };

  const timeAt = (clientX: number, view: { start: number; end: number }): number => {
    const span = view.end - view.start;
    return view.start + fractionAt(clientX) * span;
  };

  return { trackLeft, trackWidth, fractionAt, timeAt };
}
