// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  CHART_COLORS,
  RAMP_COLORS,
  RUN_COLORS,
  rampColors,
  runColor,
  TOP_N_COLORS,
  PRIMARY_LINE_PROPS,
  SECONDARY_LINE_PROPS,
  LIMIT_LINE_PROPS,
  COMMAND_MARKER_PROPS,
  OVER_LIMIT_BAR_PROPS,
  ZERO_LINE_PROPS,
  AXIS_PROPS,
  X_AXIS_PROPS,
  LEGEND_PROPS,
  niceTicks,
  timeTickStep,
  vcnColor,
  vcnColorByIndex,
  VCN_CATEGORICAL_COLORS,
} from "./chart-theme";

const CHART_THEME_PATH = path.resolve(process.cwd(), "client/src/lib/chart-theme.ts");

describe("chart-theme", () => {
  it("CHART_COLORS maps every DESIGN.md role to its CSS variable", () => {
    expect(CHART_COLORS).toEqual({
      limit: "var(--data-limit)",
      primary: "var(--data-primary)",
      // RUNDET-01 follow-up: Metered moved off --data-secondary (too close to
      // Limit/Actual) onto --run-2, a pre-validated categorical hue.
      secondary: "var(--run-2)",
      under: "var(--data-under)",
      command: "var(--data-command)",
      other: "var(--data-other)",
      overLimit: "var(--status-fail)",
      axis: "var(--line-3)",
      zeroLine: "var(--line-4)",
      tick: "var(--text-4)",
      legend: "var(--text-3)",
    });
  });

  it("RAMP_COLORS and RUN_COLORS are the full token ramps, in order", () => {
    expect(RAMP_COLORS).toEqual([
      "var(--ramp-1)",
      "var(--ramp-2)",
      "var(--ramp-3)",
      "var(--ramp-4)",
      "var(--ramp-5)",
    ]);
    expect(RUN_COLORS).toEqual([
      "var(--run-1)",
      "var(--run-2)",
      "var(--run-3)",
      "var(--run-4)",
    ]);
  });

  describe("rampColors", () => {
    it("selects representative, evenly-spread ramp steps for 1-5 series", () => {
      expect(rampColors(1)).toEqual(["var(--ramp-3)"]);
      expect(rampColors(2)).toEqual(["var(--ramp-2)", "var(--ramp-4)"]);
      expect(rampColors(3)).toEqual(["var(--ramp-1)", "var(--ramp-3)", "var(--ramp-5)"]);
      expect(rampColors(4)).toEqual([
        "var(--ramp-1)",
        "var(--ramp-2)",
        "var(--ramp-4)",
        "var(--ramp-5)",
      ]);
      expect(rampColors(5)).toEqual([
        "var(--ramp-1)",
        "var(--ramp-2)",
        "var(--ramp-3)",
        "var(--ramp-4)",
        "var(--ramp-5)",
      ]);
    });

    it("throws RangeError outside the supported 1-5 range", () => {
      expect(() => rampColors(0)).toThrow(RangeError);
      expect(() => rampColors(6)).toThrow(RangeError);
    });
  });

  describe("runColor", () => {
    it("maps index 0-3 to run-1..run-4 in card order", () => {
      expect(runColor(0)).toBe("var(--run-1)");
      expect(runColor(1)).toBe("var(--run-2)");
      expect(runColor(2)).toBe("var(--run-3)");
      expect(runColor(3)).toBe("var(--run-4)");
    });

    it("throws RangeError outside the supported 0-3 range", () => {
      expect(() => runColor(4)).toThrow(RangeError);
      expect(() => runColor(-1)).toThrow(RangeError);
    });
  });

  it("TOP_N_COLORS is the five ramp colours followed by the 'other' bucket", () => {
    expect(TOP_N_COLORS).toEqual([...RAMP_COLORS, CHART_COLORS.other]);
  });

  it("line/marker/bar prop bundles encode DESIGN.md's no-fill, opt-in styling", () => {
    expect(PRIMARY_LINE_PROPS).toEqual({
      stroke: CHART_COLORS.primary,
      strokeWidth: 2,
      fill: "none",
      dot: false,
      isAnimationActive: false,
    });
    expect(SECONDARY_LINE_PROPS).toEqual({
      stroke: CHART_COLORS.secondary,
      strokeWidth: 1.5,
      fill: "none",
      dot: false,
      isAnimationActive: false,
    });
    expect(LIMIT_LINE_PROPS).toEqual({
      stroke: CHART_COLORS.limit,
      strokeWidth: 1.5,
      strokeDasharray: "6 4",
      fill: "none",
      dot: false,
      isAnimationActive: false,
    });
    expect(COMMAND_MARKER_PROPS).toEqual({ fill: CHART_COLORS.command, shape: "diamond" });
    expect(OVER_LIMIT_BAR_PROPS).toEqual({ fill: CHART_COLORS.overLimit, isAnimationActive: false });
    expect(ZERO_LINE_PROPS).toEqual({ stroke: CHART_COLORS.zeroLine });
  });

  it("axis/legend prop bundles encode no-gridline, legend-above styling", () => {
    expect(AXIS_PROPS).toEqual({
      axisLine: { stroke: CHART_COLORS.axis },
      tickLine: false,
      tick: { fill: CHART_COLORS.tick, fontSize: 13, fontFamily: "var(--font-sans)" },
    });
    expect(X_AXIS_PROPS).toEqual({ ...AXIS_PROPS, interval: "preserveStartEnd" });
    expect(LEGEND_PROPS).toEqual({ verticalAlign: "top", align: "left" });
  });

  describe("niceTicks", () => {
    it("rounds a max value to clean, evenly-spaced round-number ticks", () => {
      expect(niceTicks(150)).toEqual([0, 50, 100, 150]);
      expect(niceTicks(137)).toEqual([0, 50, 100, 150]);
      expect(niceTicks(12)).toEqual([0, 5, 10, 15]);
      expect(niceTicks(1)).toEqual([0, 0.5, 1]);
    });

    it("returns [0] for a non-positive max", () => {
      expect(niceTicks(0)).toEqual([0]);
      expect(niceTicks(-3)).toEqual([0]);
    });
  });

  describe("timeTickStep", () => {
    it("picks one even time step keeping the x-axis to a readable division count", () => {
      expect(timeTickStep(90)).toBe(30);
      expect(timeTickStep(600)).toBe(120);
      expect(timeTickStep(3600)).toBe(600);
      expect(timeTickStep(8 * 3600)).toBe(3600);
    });
  });

  describe("vcnColor", () => {
    it("is stable across repeated calls for the same id", () => {
      expect(vcnColor("vcn_abc123")).toBe(vcnColor("vcn_abc123"));
      expect(vcnColor("vcn_1")).toBe(vcnColor("vcn_1"));
    });

    it("returns a valid hsl() string with lightness/saturation in their documented bands", () => {
      expect(vcnColor("vcn_1")).toMatch(/^hsl\(\d+(\.\d+)?, (5[5-9]|[6-8][0-9]|85)%, (4[5-9]|[5-6][0-9]|70)%\)$/);
    });

    it("gives different ids different hues (not a constant color)", () => {
      const colors = new Set(["vcn_1", "vcn_2", "vcn_3", "vcn_4"].map(vcnColor));
      expect(colors.size).toBeGreaterThan(1);
    });

    it("is a pure function of the id string, independent of any index", () => {
      // "Color follows the entity": the same id always maps to the same
      // color no matter where it appears in a list.
      const a = vcnColor("vcn_xyz");
      const b = vcnColor("vcn_xyz");
      expect(a).toBe(b);
    });
  });

  describe("vcnColorByIndex", () => {
    it("gives 6 VCNs in view 6 pairwise-distinct colors (regression: 3 near-identical greens)", () => {
      const colors = Array.from({ length: 6 }, (_, i) => vcnColorByIndex(i));
      expect(new Set(colors).size).toBe(6);
    });

    it("the first 8 indices are exactly the fixed, validated 8-hue categorical order, in order", () => {
      const colors = Array.from({ length: 8 }, (_, i) => vcnColorByIndex(i));
      expect(colors).toEqual([...VCN_CATEGORICAL_COLORS]);
      expect(new Set(colors).size).toBe(8);
    });

    it("is stable for the same index (pure function, not time- or render-dependent)", () => {
      expect(vcnColorByIndex(3)).toBe(vcnColorByIndex(3));
    });

    it("wraps past index 7 without repeating the exact same hex (cycle shifts lightness)", () => {
      expect(vcnColorByIndex(8)).not.toBe(vcnColorByIndex(0));
      expect(vcnColorByIndex(9)).not.toBe(vcnColorByIndex(1));
    });
  });

  it("never renders the grid component, draws a gradient fill, or installs a global default-prop override", () => {
    const source = fs.readFileSync(CHART_THEME_PATH, "utf-8");
    expect(/CartesianGrid|linearGradient|defaultProps/.test(source)).toBe(false);
  });
});
