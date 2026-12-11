// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The label / value / caption row used by the Run Info card.
 *
 * Phase 41 (RMETA-06) wrote these local to `run-detail.tsx` with a comment
 * saying Phase 42 may promote them. Phase 42 does: the OPERATOR-DECLARED block
 * renders the same rows beneath the MEASURED block, so both need one helper.
 *
 * One behavioural change came with the move — the caption no longer carries the
 * `/70` opacity modifier. Reduced to 70 percent it measured 3.05:1 in light and
 * 3.75:1 in dark against a 4.5:1 bar, and this phase's unverified disclosure is
 * styled by that class. `field.test.tsx` guards it.
 */
import React from "react";

/** The em dash a field renders when its value was never recorded. */
export function MissingValue() {
  return (
    <span className="text-muted-foreground" aria-label="Not recorded" title="Not recorded">
      &mdash;
    </span>
  );
}

export function Field({
  label,
  value,
  caption,
  mono = true,
}: {
  label: string;
  value: React.ReactNode;
  caption?: string;
  mono?: boolean;
}) {
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={`text-sm mt-1 ${mono ? "font-mono" : ""}`}>{value}</div>
      {caption && (
        <div className="text-[11px] text-muted-foreground mt-0.5">{caption}</div>
      )}
    </div>
  );
}
