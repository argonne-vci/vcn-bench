// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * LogoMark — inline SVG logo geometry transcribed from `Login v3.dc.html`
 * lines 70-76 (`mark()`). Its geometry is identical to the C2PA-stripped
 * `client/public/vcn-logo-mark.svg` (size 28) and `client/public/favicon.svg`
 * (size 16) shipped from the design handoff;
 * `client/src/components/brand/brand-assets.test.tsx` enforces that parity.
 *
 * Decorative only (`aria-hidden`) — the adjacent wordmark/heading carry the
 * accessible name wherever this mark is used.
 */
import React from "react";

export interface LogoMarkProps {
  size: number;
  /** Plays the reference's drop/clamp entrance animation once on mount. */
  animate?: boolean;
  className?: string;
}

export function LogoMark({ size, animate = false, className }: LogoMarkProps) {
  const barStrokeWidth = size <= 20 ? 3.2 : 2.6;
  const vStrokeWidth = barStrokeWidth + 0.6;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      className={className}
      style={{ display: "block", flex: "none", overflow: "visible" }}
      aria-hidden="true"
    >
      <rect x={0} y={0} width={32} height={32} rx={7} fill="var(--surface-3)" />
      <path
        d="M4 7H28"
        stroke="var(--brand-bar)"
        strokeWidth={barStrokeWidth}
        strokeLinecap="round"
        className={animate ? "animate-vb-drop motion-reduce:animate-none" : undefined}
      />
      <path
        d="M8 12L16 25L24 12"
        stroke="var(--brand-v)"
        strokeWidth={vStrokeWidth}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={animate ? "animate-vb-clamp motion-reduce:animate-none" : undefined}
        style={animate ? { transformOrigin: "16px 25px", transformBox: "view-box" } : undefined}
      />
    </svg>
  );
}
