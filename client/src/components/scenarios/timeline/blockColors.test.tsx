// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * blockColors — Plan 51-01 (PD-51-15, review finding 51-07 HIGH).
 *
 * Named `.test.tsx` (not `.test.ts`) because `vitest.config.ts`'s `include`
 * globs cover `client/src/components/**\/*.test.tsx` but NOT
 * `client/src/components/**\/*.test.ts` — a `.test.ts` file beside this
 * module would silently never run (planner-found, revision 2). The module
 * itself is pure and needs no DOM, so this file omits the
 * `@vitest-environment jsdom` docblock and runs in the default node
 * environment.
 */
import { describe, it, expect } from "vitest";
import {
  blockColor,
  BLOCK_TEXT_ON_FILL,
  isMarkerBlock,
  MARKER_ACTIONS,
} from "./blockColors";
import { SITE_LIMIT_ACTION } from "../../../lib/siteLimitConstants";
import type { ScenarioBlock } from "../../../lib/scenarioTypes";

describe("blockColor", () => {
  it("maps control.session.start to ramp-3", () => {
    expect(blockColor("control.session.start")).toBe("var(--ramp-3)");
  });

  it("maps control.session.stop to ramp-5", () => {
    expect(blockColor("control.session.stop")).toBe("var(--ramp-5)");
  });

  it("maps control.setpoint to ramp-2", () => {
    expect(blockColor("control.setpoint")).toBe("var(--ramp-2)");
  });

  it("maps control.envelope to ramp-4", () => {
    expect(blockColor("control.envelope")).toBe("var(--ramp-4)");
  });

  it("maps program.enroll and program.unenroll to text-1", () => {
    expect(blockColor("program.enroll")).toBe("var(--text-1)");
    expect(blockColor("program.unenroll")).toBe("var(--text-1)");
  });

  it("maps SITE_LIMIT_ACTION to data-limit", () => {
    expect(blockColor(SITE_LIMIT_ACTION)).toBe("var(--data-limit)");
  });

  it("falls back to data-other for any other action", () => {
    expect(blockColor("some.unknown.action")).toBe("var(--data-other)");
  });
});

describe("BLOCK_TEXT_ON_FILL", () => {
  it("is var(--bg-page)", () => {
    expect(BLOCK_TEXT_ON_FILL).toBe("var(--bg-page)");
  });
});

describe("MARKER_ACTIONS", () => {
  it("has exactly the four marker actions", () => {
    expect([...MARKER_ACTIONS].sort()).toEqual(
      [
        "control.session.start",
        "control.session.stop",
        "program.enroll",
        "program.unenroll",
      ].sort(),
    );
  });
});

describe("isMarkerBlock", () => {
  const base: Omit<ScenarioBlock, "action" | "blockKind"> = {
    id: "b",
    target: "vcn_0",
    rowId: "vcn_0",
    span: { start: 0, end: 1000 },
    params: {},
    label: "Block",
  };

  it("blockKind duration + action control.session.start -> false (bar, not marker)", () => {
    const block: ScenarioBlock = { ...base, action: "control.session.start", blockKind: "duration" };
    expect(isMarkerBlock(block)).toBe(false);
  });

  it("blockKind marker + action control.setpoint -> true", () => {
    const block: ScenarioBlock = { ...base, action: "control.setpoint", blockKind: "marker" };
    expect(isMarkerBlock(block)).toBe(true);
  });

  it.each([
    "control.session.start",
    "control.session.stop",
    "program.enroll",
    "program.unenroll",
  ])("no blockKind + action %s -> true", (action) => {
    const block: ScenarioBlock = { ...base, action };
    expect(isMarkerBlock(block)).toBe(true);
  });

  it.each(["control.setpoint", "control.envelope"])(
    "no blockKind + action %s (the TimelineToolbar.handleAddBlock template shape) -> false",
    (action) => {
      // Exact shape TimelineToolbar.tsx's handleAddBlock emits: target "all",
      // rowId "all", span, params, label, no blockKind.
      const block: ScenarioBlock = {
        id: "b",
        target: "all",
        rowId: "all",
        span: { start: 0, end: 5000 },
        params: {},
        label: "Block",
        action,
      };
      expect(isMarkerBlock(block)).toBe(false);
    },
  );
});
