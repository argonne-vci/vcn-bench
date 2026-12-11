// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * builder-time — Plan 51-01 (PD-51-15). Pure, no DOM; runs in the default
 * node environment.
 */
import { describe, it, expect } from "vitest";
import { formatScenarioClock, countActiveSessionsAt } from "./builder-time";
import type { ScenarioBlock } from "./scenarioTypes";

describe("formatScenarioClock", () => {
  it("formats under a minute as m:ss", () => {
    expect(formatScenarioClock(10_000)).toBe("0:10");
  });

  it("formats under an hour as m:ss", () => {
    expect(formatScenarioClock(125_000)).toBe("2:05");
  });

  it("formats an hour or more as h:mm:ss", () => {
    expect(formatScenarioClock(3_725_000)).toBe("1:02:05");
  });

  it("clamps negative input to 0:00", () => {
    expect(formatScenarioClock(-5)).toBe("0:00");
  });

  it("floors seconds (59,999 ms reads 0:59, not 1:00)", () => {
    expect(formatScenarioClock(59_999)).toBe("0:59");
  });
});

describe("countActiveSessionsAt", () => {
  const sessionBlock = (
    id: string,
    start: number,
    end: number,
  ): ScenarioBlock => ({
    id,
    action: "control.session.start",
    target: "vcn_0",
    rowId: "vcn_0",
    span: { start, end },
    params: {},
    label: "Session",
    blockKind: "duration",
  });

  it("counts a duration session.start block whose span covers t (start inclusive, end exclusive)", () => {
    const blocks = [sessionBlock("a", 0, 10_000)];
    expect(countActiveSessionsAt(blocks, 0)).toBe(1);
    expect(countActiveSessionsAt(blocks, 5_000)).toBe(1);
    expect(countActiveSessionsAt(blocks, 10_000)).toBe(0); // end exclusive
  });

  it("counts multiple overlapping sessions", () => {
    const blocks = [
      sessionBlock("a", 0, 10_000),
      sessionBlock("b", 5_000, 15_000),
    ];
    expect(countActiveSessionsAt(blocks, 7_000)).toBe(2);
    expect(countActiveSessionsAt(blocks, 12_000)).toBe(1);
  });

  it("ignores markers (no blockKind, or blockKind marker)", () => {
    const marker: ScenarioBlock = {
      id: "m",
      action: "control.session.start",
      target: "vcn_1",
      rowId: "vcn_1",
      span: { start: 0, end: 1 },
      params: {},
      label: "Start",
    };
    expect(countActiveSessionsAt([marker], 0)).toBe(0);
  });

  it("ignores site-limit blocks", () => {
    const siteLimit: ScenarioBlock = {
      id: "sl",
      action: "control.site_limit",
      target: "all",
      rowId: "__site_limit__",
      span: { start: 0, end: 60_000 },
      params: { kw: 20 },
      label: "Site Limit",
      blockKind: "duration",
    };
    expect(countActiveSessionsAt([siteLimit], 0)).toBe(0);
  });

  it("ignores setpoint blocks", () => {
    const setpoint: ScenarioBlock = {
      id: "sp",
      action: "control.setpoint",
      target: "all",
      rowId: "all",
      span: { start: 0, end: 60_000 },
      params: { kw: 5 },
      label: "Setpoint",
      blockKind: "duration",
    };
    expect(countActiveSessionsAt([setpoint], 0)).toBe(0);
  });
});
