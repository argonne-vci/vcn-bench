// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Opt-in Recharts styling constants and helpers encoding DESIGN.md's "Data
 * (series only)" and "Charts" rules (DSYS-03).
 *
 * Rules these exports encode directly:
 *  - One hue per role: `CHART_COLORS.primary` (cyan) is the metered-power
 *    line (OCPP, what the CSMS saw) — the same hue the Live Dashboard uses for
 *    its single metered line — `.secondary` (run-2 pink) is the physics
 *    actual-power line shown beside it, `.limit` (chalk, dashed) is the limit
 *    line, `.command` (chalk) marks limit-command events, `.overLimit`
 *    (status-fail) marks over-limit bars.
 *  - `RAMP_COLORS` (5-step cyan ramp) and `rampColors(count)` pick evenly
 *    spread steps for top-5/arrival-group charts using 1-5 series.
 *  - `RUN_COLORS` (4 colours) and `runColor(index)` assign comparison-run
 *    colours in card order.
 *  - `TOP_N_COLORS` is the ramp plus the "everything else" grey bucket.
 *  - Every line/marker/bar bundle (`PRIMARY_LINE_PROPS`, `SECONDARY_LINE_PROPS`,
 *    `LIMIT_LINE_PROPS`, `COMMAND_MARKER_PROPS`, `OVER_LIMIT_BAR_PROPS`,
 *    `ZERO_LINE_PROPS`) renders with no fill — every series is a stroke only.
 *  - `AXIS_PROPS` / `X_AXIS_PROPS` style ticks and the axis line consistently;
 *    `LEGEND_PROPS` places a legend above the plot.
 *  - `niceTicks(max)` rounds a value-axis max to clean, evenly spaced ticks
 *    (round steps, 0-aligned). `timeTickStep(spanSeconds)` picks one even
 *    time step for an x-axis spanning that many seconds.
 *
 * Rules a consumer MUST apply by omission — nothing here does this for you:
 *  - Never render Recharts' grid component at all. Omitting it is the
 *    correct way to get "no gridlines" — do not render it with a transparent
 *    stroke, which still pays its layout cost and can leak through themes.
 *  - Never draw a line/area series with a fill colour or a gradient def. Every
 *    bundle above already sets `fill: "none"`; do not override it.
 *  - Keep the legend above the plot, never below or inline to the side.
 *  - Align the first and last tick labels to the plot edges — never let a
 *    tick clip at an axis boundary.
 *
 * Opt-in only: this module exports named constants a chart can spread onto
 * its own Recharts elements. It never registers a global default style for
 * any Recharts element, and no existing chart component is touched by
 * introducing it — every chart keeps rendering exactly as before until it is
 * explicitly migrated to these exports.
 */

export const CHART_COLORS = {
  limit: "var(--data-limit)",
  primary: "var(--data-primary)",
  // RUNDET-01 follow-up: was --data-secondary (a washed-out warm grey that
  // read too close to both --data-limit and --data-primary). --run-2 is a
  // pre-validated categorical hue (tokens-v3.css) distinct from both. This is
  // the only consumer of .secondary (power-section.tsx legend + the Actual
  // Line in fleet-limit-chart.tsx — swapped from Metered so the fleet chart's
  // Metered line matches the Live Dashboard's single metered line, both cyan),
  // so changing it here keeps both in sync.
  secondary: "var(--run-2)",
  under: "var(--data-under)",
  command: "var(--data-command)",
  other: "var(--data-other)",
  overLimit: "var(--status-fail)",
  axis: "var(--line-3)",
  zeroLine: "var(--line-4)",
  tick: "var(--text-4)",
  legend: "var(--text-3)",
} as const;

export const RAMP_COLORS = [
  "var(--ramp-1)",
  "var(--ramp-2)",
  "var(--ramp-3)",
  "var(--ramp-4)",
  "var(--ramp-5)",
] as const;

export const RUN_COLORS = [
  "var(--run-1)",
  "var(--run-2)",
  "var(--run-3)",
  "var(--run-4)",
] as const;

/**
 * Which RAMP_COLORS indices to use for a given series count, chosen so the
 * selected steps are spread evenly across the 5-step ramp rather than
 * clustering at one end (e.g. 2 series use the 2nd and 4th steps, not the
 * 1st and 2nd).
 */
const RAMP_SELECTIONS: Record<number, readonly number[]> = {
  1: [2],
  2: [1, 3],
  3: [0, 2, 4],
  4: [0, 1, 3, 4],
  5: [0, 1, 2, 3, 4],
};

export function rampColors(count: number): string[] {
  const indices = RAMP_SELECTIONS[count];
  if (!indices) {
    throw new RangeError(`rampColors: count must be an integer 1-5, got ${count}`);
  }
  return indices.map((i) => RAMP_COLORS[i]);
}

export function runColor(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= RUN_COLORS.length) {
    throw new RangeError(`runColor: index must be an integer 0-${RUN_COLORS.length - 1}, got ${index}`);
  }
  return RUN_COLORS[index];
}

export const TOP_N_COLORS = [...RAMP_COLORS, CHART_COLORS.other] as const;

/** FNV-1a-style 32-bit hash — deterministic, no crypto dependency needed here. */
function hashStringToUint32(s: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Fixed 8-hue categorical order (dataviz skill `references/palette.md`, dark
 * mode column — this app is dark-surface only). This exact order passes the
 * skill's validator on the default *adjacent* pairlist (worst adjacent CVD
 * Delta E 8.4, worst adjacent normal-vision Delta E 19.3, both >= their
 * floors) — the slot ordering is itself the CVD-safety mechanism, so it must
 * never be re-sorted or cycled for the first 8 series.
 */
export const VCN_CATEGORICAL_COLORS = [
  "#3987e5", // 1 blue
  "#d95926", // 2 orange
  "#199e70", // 3 aqua
  "#c98500", // 4 yellow
  "#d55181", // 5 magenta
  "#008300", // 6 green
  "#9085e9", // 7 violet
  "#e66767", // 8 red
] as const;

/**
 * Per-VCN color assigned by the VCN's **position** in the currently-displayed
 * list (not a hash of its id) — RUNDET-01 follow-up (F: "3 near-identical
 * greens for a 6-VCN fleet"). The old id-hash approach picked hue/lightness/
 * saturation independently per id with no knowledge of who else was on
 * screen, so a small fleet could land several ids in the same hue family by
 * chance. Position-based assignment walks the fixed 8-hue categorical order
 * above, so up to 8 VCNs in view always get 8 maximally-separated hues.
 *
 * True categorical identity tops out at 8 fixed hues (dataviz skill — a 9th
 * series is never a generated hue). These per-VCN charts intentionally show
 * every VCN with no "Other" bucket (RUNDET-01 follow-up), so beyond index 7
 * this wraps the same 8 hues with an alternating lighten/darken shift via
 * `color-mix()` — a repeat is still visually distinct from its same-hue
 * sibling, without inventing a hue the validator never checked.
 *
 * Callers must derive `index` from a stable per-render ordering (e.g. the
 * API's own energy-ranked `vcns` array, or Live Dashboard's fixed `vcnIds`
 * list) — never from a Set/Map whose iteration order can reflect
 * hide/show toggling — so a VCN's color never changes when sibling VCNs are
 * toggled, matching "color follows the entity, never its rank."
 */
export function vcnColorByIndex(index: number): string {
  const n = VCN_CATEGORICAL_COLORS.length;
  const slot = ((index % n) + n) % n;
  const base = VCN_CATEGORICAL_COLORS[slot];
  const cycle = Math.floor(index / n);
  if (cycle <= 0) return base;
  const towards = cycle % 2 === 1 ? "white" : "black";
  const pct = Math.min(45, 15 * Math.ceil(cycle / 2));
  return `color-mix(in oklab, ${base} ${100 - pct}%, ${towards})`;
}

/**
 * @deprecated id-hash color assignment — kept only for any caller that still
 * needs a color with no positional context. Prefer `vcnColorByIndex` with a
 * stable per-render index; see its doc comment for why (small-fleet hue
 * collisions, F: 3 near-identical greens for a 6-VCN fleet).
 */
export function vcnColor(id: string): string {
  const hue = (hashStringToUint32(id) * 137.50776) % 360;
  const lightness = 45 + (hashStringToUint32(`${id}:l`) % 26); // 45-70%
  const saturation = 55 + (hashStringToUint32(`${id}:s`) % 31); // 55-85%
  return `hsl(${hue.toFixed(1)}, ${saturation}%, ${lightness}%)`;
}

export const PRIMARY_LINE_PROPS = {
  stroke: CHART_COLORS.primary,
  strokeWidth: 2,
  fill: "none",
  dot: false,
  isAnimationActive: false,
} as const;

export const SECONDARY_LINE_PROPS = {
  stroke: CHART_COLORS.secondary,
  strokeWidth: 1.5,
  fill: "none",
  dot: false,
  isAnimationActive: false,
} as const;

export const LIMIT_LINE_PROPS = {
  stroke: CHART_COLORS.limit,
  strokeWidth: 1.5,
  strokeDasharray: "6 4",
  fill: "none",
  dot: false,
  isAnimationActive: false,
} as const;

export const COMMAND_MARKER_PROPS = {
  fill: CHART_COLORS.command,
  shape: "diamond",
} as const;

export const OVER_LIMIT_BAR_PROPS = {
  fill: CHART_COLORS.overLimit,
  isAnimationActive: false,
} as const;

export const ZERO_LINE_PROPS = {
  stroke: CHART_COLORS.zeroLine,
} as const;

export const AXIS_PROPS = {
  axisLine: { stroke: CHART_COLORS.axis },
  tickLine: false,
  tick: { fill: CHART_COLORS.tick, fontSize: 13, fontFamily: "var(--font-sans)" },
} as const;

export const X_AXIS_PROPS = {
  ...AXIS_PROPS,
  interval: "preserveStartEnd",
} as const;

export const LEGEND_PROPS = {
  verticalAlign: "top",
  align: "left",
} as const;

/**
 * Round a value-axis max up to clean, evenly spaced ticks starting at 0.
 *
 * Picks the smallest step from {1, 2, 2.5, 5} x 10^k (k an integer, positive
 * or negative) such that `ceil(max / step) <= maxIntervals`, then returns
 * `0, step, 2*step, ..., ceil(max/step)*step`. A non-positive max has no
 * meaningful tick range and returns `[0]`.
 */
export function niceTicks(max: number, maxIntervals = 3): number[] {
  if (max <= 0) return [0];

  const mantissas = [1, 2, 2.5, 5];
  for (let k = -12; k <= 12; k++) {
    const decade = Math.pow(10, k);
    for (const m of mantissas) {
      const step = m * decade;
      const count = Math.ceil(max / step);
      if (count <= maxIntervals) {
        const ticks: number[] = [];
        for (let i = 0; i <= count; i++) {
          // Guard against float accumulation (e.g. 0.1 + 0.2) on fractional steps.
          ticks.push(Number((i * step).toPrecision(10)));
        }
        return ticks;
      }
    }
  }
  // Unreachable for any finite positive max: a sufficiently large k always
  // satisfies the constraint. Kept as a defined fallback, not a throw.
  return [0, max];
}

/**
 * Pick one even time step (in seconds) for an x-axis spanning `spanSeconds`.
 *
 * Steps are drawn from a fixed, human-legible table (seconds, minutes,
 * quarter/half hours) rather than a single closed-form ratio: dashboards
 * read better with roughly 3 divisions on a short span and can tolerate
 * more on a long one, so the allowed span-per-step grows with the step's
 * own size. Each `[step, maxSpan]` pair means "spans up to `maxSpan`
 * seconds use `step`-second gridlines"; the table is scanned in ascending
 * step order and the first match wins.
 */
const TIME_TICK_STEPS: readonly (readonly [number, number])[] = [
  [1, 3],
  [2, 6],
  [5, 15],
  [10, 30],
  [15, 45],
  [30, 90],
  [60, 180],
  [120, 600],
  [300, 1500],
  [600, 3600],
  [900, 5400],
  [1800, 10800],
  [3600, 28800],
  [7200, 57600],
  [14400, 115200],
  [21600, 172800],
  [43200, 345600],
  [86400, Infinity],
];

export function timeTickStep(spanSeconds: number): number {
  if (spanSeconds <= 0) return TIME_TICK_STEPS[0][0];
  for (const [step, maxSpan] of TIME_TICK_STEPS) {
    if (spanSeconds <= maxSpan) return step;
  }
  return TIME_TICK_STEPS[TIME_TICK_STEPS.length - 1][0];
}

/**
 * Shared Y-axis tick formatter for power charts (RUNDET-01 axis-units fix):
 * every tick gets the " kW" unit, not just the 0 tick. One helper so every
 * Run Detail power chart's axis reads consistently instead of ad hoc
 * per-chart formatting.
 */
export function kwTickFormatter(value: number): string {
  return `${value} kW`;
}
