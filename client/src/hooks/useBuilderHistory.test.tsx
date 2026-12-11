// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for useBuilderHistory — undo/redo state management hook.
 * Covers: state transitions, undo/redo chains, history depth limit.
 */
import { describe, it, expect } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useBuilderHistory } from "./useBuilderHistory.js";
import type { BuilderState } from "../lib/scenarioBuilder.js";

function makeState(name: string, blockCount = 0): BuilderState {
  return {
    name,
    description: "",
    vcnCount: 1,
    startTime: 0,
    mode: "fleet",
    blocks: Array.from({ length: blockCount }, (_, i) => ({
      id: `block-${i}`,
      action: "control.setpoint",
      target: "all",
      rowId: "all",
      span: { start: i * 5000, end: i * 5000 + 5000 },
      params: { kw: 10 },
      label: `Setpoint ${i}`,
    })),
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: 240,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
  };
}

describe("useBuilderHistory", () => {
  it("initializes with given state", () => {
    const initial = makeState("init");
    const { result } = renderHook(() => useBuilderHistory(initial));
    expect(result.current.state.name).toBe("init");
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
  });

  it("setState pushes to undo stack", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));

    act(() => result.current.setState(makeState("v2")));
    expect(result.current.state.name).toBe("v2");
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
  });

  it("undo restores previous state", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));

    act(() => result.current.setState(makeState("v2")));
    act(() => result.current.undo());

    expect(result.current.state.name).toBe("v1");
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
  });

  it("redo restores undone state", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));

    act(() => result.current.setState(makeState("v2")));
    act(() => result.current.undo());
    act(() => result.current.redo());

    expect(result.current.state.name).toBe("v2");
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
  });

  it("setState after undo clears redo stack", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));

    act(() => result.current.setState(makeState("v2")));
    act(() => result.current.setState(makeState("v3")));
    act(() => result.current.undo()); // back to v2
    act(() => result.current.setState(makeState("v4"))); // fork

    expect(result.current.state.name).toBe("v4");
    expect(result.current.canRedo).toBe(false);
    // Can still undo to v2
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("v2");
  });

  it("multi-step undo/redo chain", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));

    act(() => result.current.setState(makeState("v2")));
    act(() => result.current.setState(makeState("v3")));
    act(() => result.current.setState(makeState("v4")));

    // Undo 3 times back to v1
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("v3");
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("v2");
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("v1");
    expect(result.current.canUndo).toBe(false);

    // Redo 2 times to v3
    act(() => result.current.redo());
    expect(result.current.state.name).toBe("v2");
    act(() => result.current.redo());
    expect(result.current.state.name).toBe("v3");
    expect(result.current.canRedo).toBe(true);
  });

  it("undo on empty past is no-op", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("v1");
  });

  it("redo on empty future is no-op", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v1")));
    act(() => result.current.redo());
    expect(result.current.state.name).toBe("v1");
  });

  it("respects max history depth of 20", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("v0")));

    // Push 25 states (exceeding the 20 limit)
    for (let i = 1; i <= 25; i++) {
      act(() => result.current.setState(makeState(`v${i}`)));
    }

    expect(result.current.state.name).toBe("v25");

    // Undo should work for at most 20 steps
    let undoCount = 0;
    while (result.current.canUndo) {
      act(() => result.current.undo());
      undoCount++;
    }
    expect(undoCount).toBe(20);
  });
});

// ─── F024: coalesced history runs ────────────────────────────────────────────

describe("useBuilderHistory — coalescing (F024)", () => {
  /**
   * The original defect, reproduced. Measured before the fix:
   *   UNDO STEPS AVAILABLE: 20 / BLOCKS AFTER FULL UNDO: 10
   * 10 block edits push 10 entries, a 20-char name pushes 20 more, the stack
   * caps at 20 and drops exactly the 10 block edits. Ctrl+Z then walks back
   * through name characters forever and never reaches a block change.
   */
  it("a long rename no longer evicts block edits from the stack", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("s", 0)));

    for (let i = 1; i <= 10; i++) {
      act(() => result.current.setState(makeState("s", i)));
    }
    const typed = "a-very-long-name-xyz"; // 20 chars
    for (let i = 1; i <= typed.length; i++) {
      act(() =>
        result.current.setState(makeState(typed.slice(0, i), 10), { coalesceKey: "name" }),
      );
    }

    // The whole rename is ONE entry, so the block edits survive.
    let undos = 0;
    while (result.current.canUndo) {
      act(() => result.current.undo());
      undos++;
    }
    expect(undos).toBe(11); // 10 block edits + 1 collapsed rename
    expect(result.current.state.blocks.length).toBe(0); // walked all the way back
  });

  it("collapses a run to one entry and restores the PRE-edit value", () => {
    // The audit recommended "replace the top of past". That overwrites the
    // pre-edit snapshot with a mid-edit one, so undo rewinds a single
    // character. Skipping the push is what makes this assertion hold.
    const { result } = renderHook(() => useBuilderHistory(makeState("original")));

    for (const v of ["o", "ne", "new"]) {
      act(() => result.current.setState(makeState(v), { coalesceKey: "name" }));
    }
    expect(result.current.state.name).toBe("new");

    act(() => result.current.undo());
    expect(result.current.state.name).toBe("original");
    expect(result.current.canUndo).toBe(false);
  });

  it("a different key starts a new entry", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("a")));
    act(() => result.current.setState(makeState("ab"), { coalesceKey: "name" }));
    act(() => result.current.setState(makeState("abc"), { coalesceKey: "name" }));
    act(() => result.current.setState(makeState("abcd"), { coalesceKey: "description" }));

    act(() => result.current.undo());
    expect(result.current.state.name).toBe("abc"); // back to the end of the name run
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("a");   // back to before it
  });

  it("an unkeyed update always pushes", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("a")));
    act(() => result.current.setState(makeState("ab"), { coalesceKey: "name" }));
    act(() => result.current.setState(makeState("abc")));
    act(() => result.current.setState(makeState("abcd")));

    let undos = 0;
    while (result.current.canUndo) { act(() => result.current.undo()); undos++; }
    expect(undos).toBe(3);
  });

  it("endCoalesce separates two visits to the same field", () => {
    // Without this, typing in a field, leaving, and returning later would
    // merge both visits into one undo step.
    const { result } = renderHook(() => useBuilderHistory(makeState("a")));
    act(() => result.current.setState(makeState("ab"), { coalesceKey: "name" }));
    act(() => result.current.endCoalesce());
    act(() => result.current.setState(makeState("abc"), { coalesceKey: "name" }));

    act(() => result.current.undo());
    expect(result.current.state.name).toBe("ab");
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("a");
  });

  it("undo mid-run does not let the next keystroke join the undone entry", () => {
    const { result } = renderHook(() => useBuilderHistory(makeState("a")));
    act(() => result.current.setState(makeState("ab"), { coalesceKey: "name" }));
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("a");

    act(() => result.current.setState(makeState("aX"), { coalesceKey: "name" }));
    // That push must have happened, or "a" becomes unreachable.
    expect(result.current.canUndo).toBe(true);
    act(() => result.current.undo());
    expect(result.current.state.name).toBe("a");
  });

  it("a 60-event drag gesture costs one history entry, not sixty", () => {
    // ScenarioTimeline's hand-rolled drag fires onStateChange on EVERY
    // mousemove. At 60 Hz a one-second drag would wipe the 20-deep stack three
    // times over — worse than the per-keystroke case F024 was filed for, and
    // not mentioned in the finding.
    const { result } = renderHook(() => useBuilderHistory(makeState("s", 3)));
    act(() => result.current.setState(makeState("edited", 3)));

    for (let i = 0; i < 60; i++) {
      act(() =>
        result.current.setState(makeState(`drag-${i}`, 3), { coalesceKey: "drag:b1:move" }),
      );
    }
    act(() => result.current.endCoalesce());

    let undos = 0;
    while (result.current.canUndo) { act(() => result.current.undo()); undos++; }
    expect(undos).toBe(2); // the edit + the whole gesture
    expect(result.current.state.name).toBe("s");
  });
});
