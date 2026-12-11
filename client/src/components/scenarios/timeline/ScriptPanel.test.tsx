// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScriptPanel — read-only chronological event list for the Scenario Builder
 * (D-02, Plan 51-07). Tests cover:
 *   1. buildScriptRows derivation directly against real block shapes,
 *      including the EXACT toolbar-template shape for setpoint/envelope/
 *      session-start (no `blockKind`) that review finding 51-07 HIGH flagged.
 *   2. Rendering: header, one row per buildScriptRows entry, swatch colour,
 *      accessible row names, zero-blocks empty body.
 *   3. Sorting, "Scenario ends" row, error marking.
 *
 * Task 2 (same plan) adds hover/focus/pin event-sequence tests.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { buildScriptRows, ScriptPanel } from "./ScriptPanel";
import { blockColor } from "./blockColors";
import { SITE_LIMIT_ACTION } from "@/lib/siteLimitConstants";
import type { ScenarioBlock } from "@/lib/scenarioTypes";
import type { ValidationError } from "@/lib/scenarioValidation";

afterEach(() => {
  cleanup();
});

function makeBlock(overrides: Partial<ScenarioBlock> & Pick<ScenarioBlock, "id" | "action">): ScenarioBlock {
  return {
    target: "all",
    rowId: "all",
    span: { start: 0, end: 1000 },
    params: {},
    label: overrides.action,
    ...overrides,
  };
}

describe("buildScriptRows", () => {
  it("yields arrives/departs rows for a fleet session with correct detail and color", () => {
    const block = makeBlock({
      id: "b1",
      action: "control.session.start",
      target: "vcn_3",
      rowId: "vcn_3",
      span: { start: 10_000, end: 100_000 },
      blockKind: "duration",
      label: "vcn_3 session",
    });
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      t: 10_000,
      label: "vcn_3 arrives",
      detail: "Departs at t+1:40",
      color: blockColor("control.session.start"),
      blockId: "b1",
    });
    expect(rows[1]).toMatchObject({
      t: 100_000,
      label: "vcn_3 departs",
      color: blockColor("control.session.start"),
      blockId: "b1",
    });
  });

  it("yields start/end rows with step-holds-until-next detail for a site limit block", () => {
    const block = makeBlock({
      id: "b2",
      action: SITE_LIMIT_ACTION,
      rowId: "__site_limit__",
      span: { start: 180_000, end: 360_000 },
      params: { kw: 50 },
      label: "Site limit",
    });
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ t: 180_000, label: "Site limit starts", detail: "Limit 50 kW" });
    expect(rows[1]).toMatchObject({ t: 360_000, label: "Site limit ends", detail: "End of 50 kW step" });
  });

  it("yields start/end rows for a toolbar-shaped setpoint block with no blockKind", () => {
    // EXACT shape TimelineToolbar.tsx's handleAddBlock emits.
    const block: ScenarioBlock = {
      id: "b3",
      action: "control.setpoint",
      target: "all",
      rowId: "all",
      span: { start: 20_000, end: 50_000 },
      params: { kw: 7 },
      label: "Setpoint 10kW",
    };
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ t: 20_000, label: "Setpoint starts", detail: "7 kW per VCN" });
    expect(rows[1]).toMatchObject({ t: 50_000, label: "Setpoint ends" });
  });

  it("yields start/end rows for a toolbar-shaped envelope block with no blockKind", () => {
    const block: ScenarioBlock = {
      id: "b3b",
      action: "control.envelope",
      target: "all",
      rowId: "all",
      span: { start: 20_000, end: 50_000 },
      params: { max_kw: 50, min_kw: 0 },
      label: "Envelope",
    };
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ t: 20_000, label: "Envelope starts", detail: "Max 50 kW" });
    expect(rows[1]).toMatchObject({ t: 50_000, label: "Envelope ends" });
  });

  it("gives a toolbar-shaped session.start block (no blockKind) exactly one marker row", () => {
    const block: ScenarioBlock = {
      id: "b4",
      action: "control.session.start",
      target: "all",
      rowId: "all",
      span: { start: 0, end: 30_000 },
      params: {},
      label: "Session Start",
    };
    const rows = buildScriptRows([block], { vcnCount: 5, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ t: 0, label: "Session start", detail: "all", blockId: "b4" });
  });

  it("gives a fleet session block (blockKind duration) two rows, matching isMarkerBlock's bar/marker split", () => {
    const toolbarShaped: ScenarioBlock = {
      id: "m1",
      action: "control.session.start",
      target: "all",
      rowId: "all",
      span: { start: 0, end: 30_000 },
      params: {},
      label: "Session Start",
    };
    const fleetSession: ScenarioBlock = {
      id: "m2",
      action: "control.session.start",
      target: "vcn_1",
      rowId: "vcn_1",
      span: { start: 0, end: 30_000 },
      params: {},
      label: "vcn_1 session",
      blockKind: "duration",
    };
    const rows = buildScriptRows([toolbarShaped, fleetSession], {
      vcnCount: 1,
      scenarioEndMs: null,
      erroredBlockIds: new Set(),
    });
    const m1Rows = rows.filter((r) => r.blockId === "m1");
    const m2Rows = rows.filter((r) => r.blockId === "m2");
    expect(m1Rows).toHaveLength(1);
    expect(m2Rows).toHaveLength(2);
  });

  it("gives an enroll marker 'Enroll' / 'All {vcnCount} VCNs' for target all", () => {
    const block = makeBlock({
      id: "b5",
      action: "program.enroll",
      target: "all",
      span: { start: 0, end: 5_000 },
    });
    const rows = buildScriptRows([block], { vcnCount: 30, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ t: 0, label: "Enroll", detail: "All 30 VCNs" });
  });

  it("sorts rows by time; equal times keep block order and put start before end", () => {
    const blockA = makeBlock({ id: "a", action: "control.setpoint", span: { start: 5_000, end: 5_000 }, params: { kw: 1 } });
    const blockB = makeBlock({ id: "b", action: "control.envelope", span: { start: 1_000, end: 5_000 }, params: { max_kw: 1 } });
    const rows = buildScriptRows([blockA, blockB], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    // blockB start(1000) sorts first (earliest time); at the t=5000 tie,
    // blockA's rows (listed first in `blocks`) precede blockB's end row.
    expect(rows.map((r) => `${r.blockId}:${r.t}`)).toEqual(["b:1000", "a:5000", "a:5000", "b:5000"]);
    // Among blockA's two rows (same t=5000), start precedes end.
    const aRows = rows.filter((r) => r.blockId === "a");
    expect(aRows[0].label).toBe("Setpoint starts");
    expect(aRows[1].label).toBe("Setpoint ends");
  });

  it("appends 'Scenario ends' at scenarioEndMs with blockId null; omits it for 0 or null", () => {
    const withEnd = buildScriptRows([], { vcnCount: 1, scenarioEndMs: 600_000, erroredBlockIds: new Set() });
    expect(withEnd).toHaveLength(1);
    expect(withEnd[0]).toMatchObject({ t: 600_000, label: "Scenario ends", blockId: null, color: "var(--text-4)" });

    const zeroEnd = buildScriptRows([], { vcnCount: 1, scenarioEndMs: 0, erroredBlockIds: new Set() });
    expect(zeroEnd).toHaveLength(0);

    const nullEnd = buildScriptRows([], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(nullEnd).toHaveLength(0);
  });

  it("marks all rows for a block in erroredBlockIds as hasError", () => {
    const block = makeBlock({ id: "e1", action: "control.setpoint", span: { start: 0, end: 1_000 }, params: { kw: 1 } });
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set(["e1"]) });
    expect(rows.every((r) => r.hasError)).toBe(true);
  });

  it("a zero-length span still yields start then end at the same time", () => {
    const block = makeBlock({ id: "z1", action: "control.envelope", span: { start: 2_000, end: 2_000 }, params: { max_kw: 5 } });
    const rows = buildScriptRows([block], { vcnCount: 1, scenarioEndMs: null, erroredBlockIds: new Set() });
    expect(rows).toHaveLength(2);
    expect(rows[0].label).toBe("Envelope starts");
    expect(rows[1].label).toBe("Envelope ends");
    expect(rows[0].t).toBe(2_000);
    expect(rows[1].t).toBe(2_000);
  });
});

describe("ScriptPanel", () => {
  function renderPanel(overrides: Partial<React.ComponentProps<typeof ScriptPanel>> = {}) {
    const onHoverTime = vi.fn();
    const onPin = vi.fn();
    const props: React.ComponentProps<typeof ScriptPanel> = {
      blocks: [],
      vcnCount: 1,
      scenarioEndMs: null,
      validationErrors: [],
      selectedBlockId: null,
      onHoverTime,
      onPin,
      ...overrides,
    };
    render(<ScriptPanel {...props} />);
    return { onHoverTime, onPin };
  }

  it("renders the header and no rows with zero blocks", () => {
    renderPanel();
    expect(screen.getByText("Script")).toBeInTheDocument();
    expect(screen.getByText("Every event in order")).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("renders one row per buildScriptRows entry with timestamp, swatch, label, detail", () => {
    const block = makeBlock({
      id: "r1",
      action: "control.session.start",
      target: "vcn_3",
      rowId: "vcn_3",
      span: { start: 10_000, end: 100_000 },
      blockKind: "duration",
      label: "vcn_3 session",
    });
    renderPanel({ blocks: [block] });
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(screen.getByText("vcn_3 arrives")).toBeInTheDocument();
    expect(screen.getByText("Departs at t+1:40")).toBeInTheDocument();
    expect(screen.getByText("vcn_3 departs")).toBeInTheDocument();
  });

  it("gives a row button an accessible name containing timestamp, label and detail", () => {
    const block = makeBlock({
      id: "r2",
      action: "control.session.start",
      target: "vcn_3",
      rowId: "vcn_3",
      span: { start: 10_000, end: 100_000 },
      blockKind: "duration",
      label: "vcn_3 session",
    });
    renderPanel({ blocks: [block] });
    expect(
      screen.getByRole("button", { name: /t\+0:10.*vcn_3 arrives.*Departs at t\+1:40/ }),
    ).toBeInTheDocument();
  });

  it("clicking a row pins its time and blockId", () => {
    const block = makeBlock({
      id: "r3",
      action: "control.setpoint",
      span: { start: 5_000, end: 8_000 },
      params: { kw: 10 },
    });
    const { onPin } = renderPanel({ blocks: [block] });
    const buttons = screen.getAllByRole("button");
    buttons[0].click();
    expect(onPin).toHaveBeenCalledWith(5_000, "r3");
  });

  it("clicking the 'Scenario ends' row pins with blockId null", () => {
    const { onPin } = renderPanel({ scenarioEndMs: 42_000 });
    const button = screen.getByRole("button", { name: /Scenario ends/ });
    button.click();
    expect(onPin).toHaveBeenCalledWith(42_000, null);
  });

  it("marks a row's label fail-tinted only when validationErrors has an 'error' severity entry for its block", () => {
    const block = makeBlock({
      id: "ve1",
      action: "control.setpoint",
      span: { start: 0, end: 1_000 },
      params: { kw: 1 },
    });
    const errorEntry: ValidationError = { blockId: "ve1", message: "bad kw", severity: "error" };
    const warnEntry: ValidationError = { blockId: "ve1", message: "heads up", severity: "warning" };
    // A warning-only block must NOT be fail-tinted.
    renderPanel({ blocks: [block], validationErrors: [warnEntry] });
    expect(screen.getByText("Setpoint starts")).not.toHaveClass("text-status-fail-text");
    cleanup();
    // An error-severity entry fail-tints both of the block's rows.
    renderPanel({ blocks: [block], validationErrors: [errorEntry] });
    expect(screen.getByText("Setpoint starts")).toHaveClass("text-status-fail-text");
    expect(screen.getByText("Setpoint ends")).toHaveClass("text-status-fail-text");
  });
});

describe("ScriptPanel hover / focus / pin behavior (Task 2)", () => {
  function renderPanel(overrides: Partial<React.ComponentProps<typeof ScriptPanel>> = {}) {
    const onHoverTime = vi.fn();
    const onPin = vi.fn();
    const blockA = makeBlock({ id: "a", action: "control.setpoint", span: { start: 1_000, end: 2_000 }, params: { kw: 1 } });
    const blockB = makeBlock({ id: "b", action: "control.setpoint", span: { start: 3_000, end: 4_000 }, params: { kw: 2 } });
    const props: React.ComponentProps<typeof ScriptPanel> = {
      blocks: [blockA, blockB],
      vcnCount: 1,
      scenarioEndMs: null,
      validationErrors: [],
      selectedBlockId: null,
      onHoverTime,
      onPin,
      ...overrides,
    };
    render(<ScriptPanel {...props} />);
    const buttons = screen.getAllByRole("button");
    // Rows in order: a:start(1000), a:end(2000), b:start(3000), b:end(4000)
    return { onHoverTime, onPin, rowA: buttons[0], rowA2: buttons[1], rowB: buttons[2] };
  }

  it("mouseenter calls onHoverTime(row.t); mouseleave calls onHoverTime(null)", () => {
    const { onHoverTime, rowA } = renderPanel();
    fireEvent.mouseEnter(rowA);
    expect(onHoverTime).toHaveBeenCalledWith(1_000);
    fireEvent.mouseLeave(rowA);
    expect(onHoverTime).toHaveBeenLastCalledWith(null);
  });

  it("focus calls onHoverTime(row.t); blur calls onHoverTime(null)", () => {
    const { onHoverTime, rowA } = renderPanel();
    fireEvent.focus(rowA);
    expect(onHoverTime).toHaveBeenCalledWith(1_000);
    fireEvent.blur(rowA);
    expect(onHoverTime).toHaveBeenLastCalledWith(null);
  });

  it("clicking (or Enter on) a row calls onPin(row.t, row.blockId) once", () => {
    const { onPin, rowA } = renderPanel();
    rowA.click();
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(onPin).toHaveBeenCalledWith(1_000, "a");
  });

  it("the row whose blockId equals selectedBlockId has the bg-surface-3 class; others do not", () => {
    // Token-boundary check: every row's static chrome includes
    // "hover:bg-surface-3", which itself contains the substring
    // "bg-surface-3" — only the exact unprefixed class token marks selection.
    const hasSelectedClass = (el: HTMLElement) => el.className.split(/\s+/).includes("bg-surface-3");
    const { rowA, rowB } = renderPanel({ selectedBlockId: "a" });
    expect(hasSelectedClass(rowA)).toBe(true);
    expect(hasSelectedClass(rowB)).toBe(false);
  });

  it("never calls a handler with a state object", () => {
    const { onHoverTime, onPin, rowA } = renderPanel();
    fireEvent.mouseEnter(rowA);
    fireEvent.mouseLeave(rowA);
    rowA.click();
    for (const call of onHoverTime.mock.calls) {
      expect(typeof call[0] === "number" || call[0] === null).toBe(true);
    }
    for (const call of onPin.mock.calls) {
      expect(typeof call[0]).toBe("number");
      expect(typeof call[1] === "string" || call[1] === null).toBe(true);
    }
  });

  it("focus row A then mouseenter row A emits onHoverTime once with A's time (dedupe)", () => {
    const { onHoverTime, rowA } = renderPanel();
    fireEvent.focus(rowA);
    fireEvent.mouseEnter(rowA);
    expect(onHoverTime).toHaveBeenCalledTimes(1);
    expect(onHoverTime).toHaveBeenCalledWith(1_000);
  });

  it("mouseleave A then blur A emits onHoverTime(null) once in total (dedupe)", () => {
    const { onHoverTime, rowA } = renderPanel();
    fireEvent.focus(rowA);
    fireEvent.mouseEnter(rowA);
    onHoverTime.mockClear();
    fireEvent.mouseLeave(rowA);
    fireEvent.blur(rowA);
    expect(onHoverTime).toHaveBeenCalledTimes(1);
    expect(onHoverTime).toHaveBeenCalledWith(null);
  });

  it("mouseenter A then mouseenter B emits two calls (A then B)", () => {
    const { onHoverTime, rowA, rowB } = renderPanel();
    fireEvent.mouseEnter(rowA);
    fireEvent.mouseEnter(rowB);
    expect(onHoverTime).toHaveBeenCalledTimes(2);
    expect(onHoverTime).toHaveBeenNthCalledWith(1, 1_000);
    expect(onHoverTime).toHaveBeenNthCalledWith(2, 3_000);
  });

  it("click A twice calls onPin twice (pins are not deduped)", () => {
    const { onPin, rowA } = renderPanel();
    rowA.click();
    rowA.click();
    expect(onPin).toHaveBeenCalledTimes(2);
  });

  it("pin-then-leave: click A then mouseleave A calls onPin once and onHoverTime(null) once, in that order", () => {
    const { onPin, onHoverTime, rowA } = renderPanel();
    const calls: string[] = [];
    onPin.mockImplementation(() => calls.push("pin"));
    onHoverTime.mockImplementation((t: number | null) => calls.push(t === null ? "hover-null" : "hover"));
    rowA.click();
    fireEvent.mouseLeave(rowA);
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(onHoverTime).toHaveBeenCalledTimes(1);
    expect(onHoverTime).toHaveBeenCalledWith(null);
    expect(calls).toEqual(["pin", "hover-null"]);
  });
});
