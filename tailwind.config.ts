// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { Config } from "tailwindcss";

/**
 * DSYS-04 (Phase 52): the old shadcn key names below are kept only as
 * aliases of v3 tokens (client/src/styles/tokens-v3.css) — the old CSS
 * custom properties they used to read from are gone. This wraps the v3
 * var() in color-mix() with the Tailwind `<alpha-value>` placeholder
 * (rather than a bare var()) so existing opacity-modifier utilities such
 * as `bg-muted/20` and `hover:bg-primary/90` keep compiling.
 */
function aliasV3(token: string): string {
  return `color-mix(in srgb, var(--${token}) calc(<alpha-value> * 100%), transparent)`;
}

export default {
  darkMode: ["class"],
  content: ["./client/index.html", "./client/src/**/*.{js,jsx,ts,tsx}"],
  theme: {
    extend: {
      borderRadius: {
        lg: ".5625rem", /* 9px */
        md: ".375rem", /* 6px */
        sm: ".1875rem", /* 3px */
        // v3 tokens (DSYS-01) — additive alongside the existing lg/md/sm scale.
        control: "var(--radius-control)",
        panel: "var(--radius-panel)",
      },
      colors: {
        // Old shadcn key names (DSYS-04, Phase 52) — aliases of v3 tokens
        // via aliasV3() above. Kept so the 55 files that consume these
        // utility classes (bg-primary, text-muted-foreground, etc.) need
        // no edits; only this config's values changed.
        background: aliasV3("bg-page"),
        foreground: aliasV3("text-1"),
        border: aliasV3("line-2"),
        input: aliasV3("line-3"),
        card: {
          DEFAULT: aliasV3("surface-1"),
          foreground: aliasV3("text-1"),
          border: aliasV3("line-2"),
        },
        popover: {
          DEFAULT: aliasV3("surface-3"),
          foreground: aliasV3("text-1"),
          border: aliasV3("line-3"),
        },
        primary: {
          DEFAULT: aliasV3("chalk"),
          foreground: aliasV3("bg-page"),
          border: aliasV3("chalk"),
        },
        secondary: {
          DEFAULT: aliasV3("surface-3"),
          foreground: aliasV3("text-1"),
          border: aliasV3("line-3"),
        },
        muted: {
          DEFAULT: aliasV3("surface-2"),
          foreground: aliasV3("text-4"),
          border: aliasV3("line-2"),
        },
        accent: {
          DEFAULT: aliasV3("line-2"),
          foreground: aliasV3("text-1"),
          border: aliasV3("line-3"),
        },
        destructive: {
          DEFAULT: aliasV3("status-fail"),
          foreground: aliasV3("on-status"),
          border: aliasV3("status-fail"),
        },
        ring: aliasV3("chalk"),
        status: {
          online: "rgb(34 197 94)",
          away: "rgb(245 158 11)",
          busy: "rgb(239 68 68)",
          offline: "rgb(156 163 175)",
        },
        // v3 design tokens (DSYS-01) — raw var() passthrough, not the old
        // HSL-component wrapper the pre-DSYS-04 shadcn keys used: tokens.css
        // stores finished hex/oklch/rgba strings, not bare H S% L% components. Opacity
        // modifiers (e.g. bg-bg-page/50) intentionally do not work on these
        // keys; tokens.css already pre-composes the two that need
        // translucency (--status-pass-bg, --status-fail-bg).
        "bg-page": "var(--bg-page)",
        "bg-outer": "var(--bg-outer)",
        "chart-well": "var(--chart-well)",
        "surface-1": "var(--surface-1)",
        "surface-2": "var(--surface-2)",
        "surface-3": "var(--surface-3)",
        "line-1": "var(--line-1)",
        "line-2": "var(--line-2)",
        "line-3": "var(--line-3)",
        "line-4": "var(--line-4)",
        "text-1": "var(--text-1)",
        "text-2": "var(--text-2)",
        "text-3": "var(--text-3)",
        "text-4": "var(--text-4)",
        chalk: "var(--chalk)",
        "brand-bar": "var(--brand-bar)",
        "brand-v": "var(--brand-v)",
        "status-pass": "var(--status-pass)",
        "status-pass-bg": "var(--status-pass-bg)",
        "status-fail": "var(--status-fail)",
        "status-fail-text": "var(--status-fail-text)",
        "status-fail-bg": "var(--status-fail-bg)",
        "status-fail-well": "var(--status-fail-well)",
        "status-warn": "var(--status-warn)",
        "on-status": "var(--on-status)",
        "data-limit": "var(--data-limit)",
        "data-primary": "var(--data-primary)",
        "data-secondary": "var(--data-secondary)",
        "data-under": "var(--data-under)",
        "data-command": "var(--data-command)",
        "data-other": "var(--data-other)",
        "ramp-1": "var(--ramp-1)",
        "ramp-2": "var(--ramp-2)",
        "ramp-3": "var(--ramp-3)",
        "ramp-4": "var(--ramp-4)",
        "ramp-5": "var(--ramp-5)",
        "run-1": "var(--run-1)",
        "run-2": "var(--run-2)",
        "run-3": "var(--run-3)",
        "run-4": "var(--run-4)",
      },
      // v3 breakpoints (--bp-tablet: 640px, --bp-desktop: 1024px) equal
      // Tailwind's default sm/lg, so `screens` is deliberately not changed.
      fontFamily: {
        sans: ["var(--font-sans)"],
        serif: ["var(--font-serif)"],
        mono: ["var(--font-mono)"],
      },
      // v3 typography scale (DSYS-01 / DESIGN.md's 8-role fixed scale).
      // Additive — the existing fontSize scale (if any shadcn default is
      // used elsewhere) is untouched; these are new, uniquely-named keys.
      fontSize: {
        "fs-verdict": ["var(--fs-verdict)", { lineHeight: "1", letterSpacing: "-1.5px" }],
        "fs-value": ["var(--fs-value)", { lineHeight: "1", letterSpacing: "-1px" }],
        "fs-title": ["var(--fs-title)", { lineHeight: "1.15", letterSpacing: "-0.8px" }],
        "fs-section": ["var(--fs-section)", { lineHeight: "1.3", letterSpacing: "-0.3px" }],
        "fs-panel": ["var(--fs-panel)", { lineHeight: "1.4", letterSpacing: "0" }],
        "fs-body": ["var(--fs-body)", { lineHeight: "1.5", letterSpacing: "0" }],
        "fs-label": ["var(--fs-label)", { lineHeight: "1.45", letterSpacing: "0" }],
        "fs-caption": ["var(--fs-caption)", { lineHeight: "1.4", letterSpacing: "0" }],
      },
      spacing: {
        "page-pad": "var(--page-pad)",
      },
      maxWidth: {
        content: "var(--content-max)",
      },
      // Opacity modifiers do not apply to the var() colour keys above, by
      // design — see the comment on "bg-page" in `colors`.
      transitionTimingFunction: {
        ease: "var(--ease)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        // Login v3 reference (`Login v3.dc.html` line 10) — headline/figure
        // entrance animation, additive alongside the existing accordion keys.
        "vb-drop": {
          "0%": { transform: "translateY(-9px)", opacity: "0" },
          "60%": { transform: "translateY(1px)", opacity: "1" },
          "100%": { transform: "translateY(0)" },
        },
        "vb-clamp": {
          "0%": { transform: "scaleY(1.25)" },
          "55%": { transform: "scaleY(1.25)" },
          "80%": { transform: "scaleY(.94)" },
          "100%": { transform: "scaleY(1)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "vb-drop": "vb-drop .7s cubic-bezier(.4,0,.2,1) .15s both",
        "vb-clamp": "vb-clamp .9s cubic-bezier(.4,0,.2,1) .15s both",
      },
    },
  },
  plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography")],
} satisfies Config;
