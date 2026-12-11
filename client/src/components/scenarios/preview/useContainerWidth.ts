// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useContainerWidth — returns the pixel width of a container element, updated
 * via ResizeObserver on every layout change.
 *
 * Why not ResponsiveContainer: Recharts' ResponsiveContainer measures its
 * parent width once at mount and again when its own ResizeObserver fires.
 * When a page reflow happens (e.g. description input opens/closes) the outer
 * div may not change size while its measured inner width shifts transiently —
 * the chart then renders at the stale narrow width and never recovers.
 * An explicit ResizeObserver on the chart's own ref always reads the
 * post-reflow width correctly.
 */
import { useEffect, useRef, useState } from "react";

export function useContainerWidth(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null!);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    // Initialise with the current width so the chart renders immediately.
    setWidth(el.getBoundingClientRect().width);

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return [ref, width];
}
