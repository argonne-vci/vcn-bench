// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * TimelineToolbar — verifies error-count plumbing surfaces inline,
 * Save/Run are disabled when errors exist, and enabled when clean.
 * Covers UAT #39 (validation errors surface inline).
 *
 * Plan 15-07 (FLEET-01 / FLEET-02): also covers the Fleet / CSMS Injection
 * mode toggle, its onModeChange wiring, and the inline warning shown when
 * leaving CSMS Injection mode with injection blocks still present.
 */
import React, { useState } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TimelineToolbar, BuilderHeaderActions } from "./TimelineToolbar.js";
import type { BuilderMode } from "../../../lib/builderMode.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";

void React;

afterEach(cleanup);

function makeProps(overrides: Partial<Parameters<typeof TimelineToolbar>[0]> = {}) {
  return {
    onAddBlock: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    canUndo: false,
    canRedo: false,
    onImportYaml: vi.fn(),
    onExportYaml: vi.fn(),
    onImportLoadProfile: vi.fn(),
    blocks: [],
    mode: "fleet" as BuilderMode,
    onModeChange: vi.fn(),
    hasInjectionBlocks: false,
    ...overrides,
  };
}

function makeHeaderActionsProps(
  overrides: Partial<Parameters<typeof BuilderHeaderActions>[0]> = {},
) {
  return {
    errorCount: 0,
    errors: [] as ValidationError[],
    warnings: [] as string[],
    showTargetBlockId: null,
    onShowOnTimeline: vi.fn(),
    onSave: vi.fn(),
    onRun: vi.fn(),
    isSaving: false,
    ...overrides,
  };
}

describe("TimelineToolbar no longer renders Save/Run/badges", () => {
  it("does not render a Save, Run, error or warning badge", () => {
    render(<TimelineToolbar {...makeProps()} />);
    expect(screen.queryByRole("button", { name: /^save/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^run/i })).toBeNull();
    expect(screen.queryByText(/^\d+ errors?$/)).toBeNull();
    expect(screen.queryByText(/^\d+ warnings?$/)).toBeNull();
  });
});

describe("BuilderHeaderActions", () => {
  it("hides the error badge when errorCount is 0", () => {
    render(<BuilderHeaderActions {...makeHeaderActionsProps({ errorCount: 0 })} />);
    expect(screen.queryByText(/^\d+ errors?$/)).toBeNull();
  });

  it("shows error badge with count when validation errors exist", () => {
    render(<BuilderHeaderActions {...makeHeaderActionsProps({ errorCount: 3 })} />);
    expect(screen.getByText("3 errors")).toBeTruthy();
  });

  it("uses singular form when exactly one error", () => {
    render(<BuilderHeaderActions {...makeHeaderActionsProps({ errorCount: 1 })} />);
    expect(screen.getByText("1 error")).toBeTruthy();
  });

  it("disables Save and Run when errors exist", () => {
    render(<BuilderHeaderActions {...makeHeaderActionsProps({ errorCount: 2 })} />);
    const save = screen.getByRole("button", { name: /save/i });
    const run = screen.getByRole("button", { name: /run/i });
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(run.hasAttribute("disabled")).toBe(true);
  });

  it("enables Save and Run when no errors", () => {
    render(<BuilderHeaderActions {...makeHeaderActionsProps({ errorCount: 0 })} />);
    const save = screen.getByRole("button", { name: /save/i });
    const run = screen.getByRole("button", { name: /run/i });
    expect(save.hasAttribute("disabled")).toBe(false);
    expect(run.hasAttribute("disabled")).toBe(false);
  });

  it('renders "Saving…" disabled in place of "Save Scenario" while isSaving is true', () => {
    render(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({ errorCount: 0, isSaving: true })}
      />,
    );
    const saving = screen.getByRole("button", { name: /saving/i });
    expect(saving.textContent).toBe("Saving…");
    expect(saving.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Save Scenario" })).toBeNull();
  });

  it("warnings with no errors render a warning badge, no error button, and Save/Run enabled", () => {
    render(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({ errorCount: 0, warnings: ["a warning"] })}
      />,
    );
    expect(screen.getByText("1 warning")).toBeTruthy();
    expect(screen.queryByText(/^\d+ errors?$/)).toBeNull();
    const save = screen.getByRole("button", { name: /save/i });
    const run = screen.getByRole("button", { name: /run/i });
    expect(save.hasAttribute("disabled")).toBe(false);
    expect(run.hasAttribute("disabled")).toBe(false);
  });

  it('clicking the error button opens "Fix before running" with every error message; Close hides it', async () => {
    const user = userEvent.setup();
    const errors: ValidationError[] = [
      { blockId: "block-1", message: "First error", severity: "error" },
      { blockId: "block-2", message: "Second error", severity: "error" },
    ];
    render(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({ errorCount: 2, errors })}
      />,
    );
    const trigger = screen.getByRole("button", { name: "2 errors" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Fix before running")).toBeTruthy();
    expect(screen.getByText("First error")).toBeTruthy();
    expect(screen.getByText("Second error")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Fix before running")).toBeNull();
  });

  it('Escape hides the open "Fix before running" panel', async () => {
    const user = userEvent.setup();
    render(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({
          errorCount: 1,
          errors: [{ blockId: "block-1", message: "An error", severity: "error" }],
        })}
      />,
    );
    await user.click(screen.getByRole("button", { name: "1 error" }));
    expect(screen.getByText("Fix before running")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("Fix before running")).toBeNull();
  });

  it('"Show on timeline" renders only when showTargetBlockId is set, and calls onShowOnTimeline then hides the panel', async () => {
    const user = userEvent.setup();
    const onShowOnTimeline = vi.fn();
    const { rerender } = render(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({
          errorCount: 1,
          errors: [{ blockId: "properties", message: "Scenario-level error", severity: "error" }],
          showTargetBlockId: null,
          onShowOnTimeline,
        })}
      />,
    );
    await user.click(screen.getByRole("button", { name: "1 error" }));
    expect(screen.queryByRole("button", { name: /show on timeline/i })).toBeNull();

    rerender(
      <BuilderHeaderActions
        {...makeHeaderActionsProps({
          errorCount: 1,
          errors: [{ blockId: "block-1", message: "A block error", severity: "error" }],
          showTargetBlockId: "block-1",
          onShowOnTimeline,
        })}
      />,
    );
    const showButton = screen.getByRole("button", { name: /show on timeline/i });
    await user.click(showButton);
    expect(onShowOnTimeline).toHaveBeenCalledWith("block-1");
    expect(screen.queryByText("Fix before running")).toBeNull();
  });
});

// ─── Plan 15-07: Fleet / CSMS Injection mode toggle ──────────────────────────

describe("TimelineToolbar mode toggle (FLEET-01 / FLEET-02)", () => {
  it("Test 1: renders a Fleet / CSMS Injection segmented control reflecting state.mode='fleet'", () => {
    render(<TimelineToolbar {...makeProps({ mode: "fleet" })} />);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i });
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i });
    expect(fleetItem).toBeTruthy();
    expect(csmsItem).toBeTruthy();
    // Active option marked aria-checked / data-state=on
    expect(fleetItem.getAttribute("aria-checked")).toBe("true");
    expect(csmsItem.getAttribute("aria-checked")).toBe("false");
  });

  it("Test 1b: reflects state.mode='csms-injection' on the segmented control", () => {
    render(<TimelineToolbar {...makeProps({ mode: "csms-injection" })} />);
    expect(
      screen.getByRole("radio", { name: /csms injection/i }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen.getByRole("radio", { name: /fleet/i }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("Test 2: clicking the inactive option calls onModeChange with the new mode", async () => {
    const onModeChange = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "fleet", onModeChange })}
      />,
    );
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    expect(onModeChange).toHaveBeenCalledWith("csms-injection");
  });

  it("Test 2b: clicking back from csms-injection → fleet fires onModeChange('fleet')", async () => {
    const onModeChange = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", onModeChange })}
      />,
    );
    await user.click(screen.getByRole("radio", { name: /^fleet$/i }));
    expect(onModeChange).toHaveBeenCalledWith("fleet");
  });

  it("Test 3 (history integration): in a stateful wrapper, clicking the toggle pushes onto the undo stack — undo restores prior mode", async () => {
    // Mirror the wiring in pages/scenarios/builder.tsx: useBuilderHistory
    // owns the state, the toolbar dispatches mode changes through setState.
    const { useBuilderHistory } = await import("../../../hooks/useBuilderHistory.js");

    function Harness() {
      const initial = {
        name: "h",
        description: "",
        vcnCount: 1,
        startTime: 0,
        mode: "fleet" as BuilderMode,
        blocks: [],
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
      const { state, setState, undo, canUndo } = useBuilderHistory(initial);
      return (
        <>
          <TimelineToolbar
            {...makeProps({
              mode: state.mode,
              onModeChange: (m: BuilderMode) =>
                setState((prev) => ({ ...prev, mode: m })),
              hasInjectionBlocks: false,
            })}
          />
          <div data-testid="current-mode">{state.mode}</div>
          <button
            type="button"
            data-testid="harness-undo"
            disabled={!canUndo}
            onClick={undo}
          >
            harness-undo
          </button>
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByTestId("current-mode").textContent).toBe("fleet");
    await user.click(screen.getByRole("radio", { name: /csms injection/i }));
    expect(screen.getByTestId("current-mode").textContent).toBe("csms-injection");

    // Press the harness undo button (mirrors Cmd+Z on the real toolbar)
    fireEvent.click(screen.getByTestId("harness-undo"));
    expect(screen.getByTestId("current-mode").textContent).toBe("fleet");
  });

  it("Test 4 (FLEET-07): when mode='csms-injection' AND hasInjectionBlocks, renders an inline amber warning explaining Fleet hides injection blocks", () => {
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", hasInjectionBlocks: true })}
      />,
    );
    expect(
      screen.getByText(
        /Switching to Fleet mode hides CSMS Injection blocks/i,
      ),
    ).toBeTruthy();
  });

  it("Test 4b: warning is NOT rendered when there are no injection blocks (nothing to lose)", () => {
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", hasInjectionBlocks: false })}
      />,
    );
    expect(
      screen.queryByText(/Switching to Fleet mode hides/i),
    ).toBeNull();
  });

  it("Test 4c: warning is NOT rendered when current mode is already 'fleet'", () => {
    render(
      <TimelineToolbar
        {...makeProps({ mode: "fleet", hasInjectionBlocks: true })}
      />,
    );
    expect(
      screen.queryByText(/Switching to Fleet mode hides/i),
    ).toBeNull();
  });
});

// ─── Plan 51-03 / review round 2: mode radiogroup keyboard contract + PD-51-17 touch targets ──

/** Mirrors real controlled usage: TimelineToolbar's `mode` prop is state-owned. */
function Controlled({ initialMode }: { initialMode: BuilderMode }) {
  const [mode, setMode] = useState<BuilderMode>(initialMode);
  return <TimelineToolbar {...makeProps({ mode, onModeChange: setMode })} />;
}

describe("TimelineToolbar mode radiogroup keyboard contract (review round 2, 51-REVIEWS.md MEDIUM)", () => {
  it("PD-51-17: each mode radio has the min-w-11 touch-target extension classes", () => {
    render(<TimelineToolbar {...makeProps({ mode: "fleet" })} />);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i });
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i });
    expect(fleetItem.className).toContain("min-w-11");
    expect(fleetItem.className).toContain("before:absolute");
    expect(csmsItem.className).toContain("min-w-11");
  });

  it("ArrowRight on Fleet selects and focuses CSMS injection; the keydown is defaultPrevented", () => {
    render(<Controlled initialMode="fleet" />);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i }) as HTMLButtonElement;
    fleetItem.focus();
    const notCanceled = fireEvent.keyDown(fleetItem, { key: "ArrowRight" });
    expect(notCanceled).toBe(false);
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i });
    expect(csmsItem.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(csmsItem);
  });

  it("ArrowLeft on CSMS injection selects and focuses Fleet", () => {
    render(<Controlled initialMode="csms-injection" />);
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i }) as HTMLButtonElement;
    csmsItem.focus();
    const notCanceled = fireEvent.keyDown(csmsItem, { key: "ArrowLeft" });
    expect(notCanceled).toBe(false);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i });
    expect(fleetItem.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(fleetItem);
  });

  it("ArrowUp and ArrowDown also toggle between the two options", () => {
    render(<Controlled initialMode="fleet" />);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i }) as HTMLButtonElement;
    fleetItem.focus();
    fireEvent.keyDown(fleetItem, { key: "ArrowDown" });
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i }) as HTMLButtonElement;
    expect(csmsItem.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(csmsItem, { key: "ArrowUp" });
    expect(screen.getByRole("radio", { name: /fleet/i }).getAttribute("aria-checked")).toBe("true");
  });

  it("Home on CSMS injection selects and focuses Fleet; End on Fleet selects and focuses CSMS injection", () => {
    render(<Controlled initialMode="csms-injection" />);
    const csmsItem = screen.getByRole("radio", { name: /csms injection/i }) as HTMLButtonElement;
    csmsItem.focus();
    const notCanceled = fireEvent.keyDown(csmsItem, { key: "Home" });
    expect(notCanceled).toBe(false);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i });
    expect(fleetItem.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(fleetItem);

    fireEvent.keyDown(fleetItem, { key: "End" });
    const csmsAfter = screen.getByRole("radio", { name: /csms injection/i });
    expect(csmsAfter.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(csmsAfter);
  });

  it("Home on the already-checked Fleet does not call onModeChange and keeps focus there", () => {
    const onModeChange = vi.fn();
    render(<TimelineToolbar {...makeProps({ mode: "fleet", onModeChange })} />);
    const fleetItem = screen.getByRole("radio", { name: /fleet/i }) as HTMLButtonElement;
    fleetItem.focus();
    fireEvent.keyDown(fleetItem, { key: "Home" });
    expect(onModeChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(fleetItem);
  });

  it("an external mode change (triggered with focus outside the radiogroup) does not steal focus into the group", () => {
    function ExternalControl() {
      const [mode, setMode] = useState<BuilderMode>("fleet");
      return (
        <>
          <button
            type="button"
            data-testid="outside"
            onClick={() => setMode("csms-injection")}
          >
            outside
          </button>
          <TimelineToolbar {...makeProps({ mode, onModeChange: setMode })} />
        </>
      );
    }
    render(<ExternalControl />);
    const outside = screen.getByTestId("outside");
    outside.focus();
    fireEvent.click(outside);
    // Mode changed via an external control, but focus must stay where it was —
    // the radiogroup must never steal focus on a change that didn't originate there.
    expect(document.activeElement).toBe(outside);
    expect(
      screen.getByRole("radio", { name: /csms injection/i }).getAttribute("aria-checked"),
    ).toBe("true");
  });
});

// ─── Smart CSMS Injection placement ──────────────────────────────────────────

describe("TimelineToolbar CSMS Injection smart placement", () => {
  function makeDurationBlock(id: string, target: string, start: number, end: number) {
    return {
      id,
      action: "control.session.start",
      target,
      rowId: target,
      span: { start, end },
      params: {},
      label: target,
      blockKind: "duration" as const,
    };
  }

  const FLEET_BLOCKS = [
    makeDurationBlock("b1", "vcn_0", 60_000, 3_660_000),   // 1 min → 61 min
    makeDurationBlock("b2", "vcn_1", 120_000, 4_320_000),  // 2 min → 72 min
  ];
  // Fleet window: start=60_000, end=4_320_000

  it("Session: Start marker placed at fleet start, Stop marker placed at fleet end", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", blocks: FLEET_BLOCKS, onAddBlock })}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^session$/i }));
    expect(onAddBlock).toHaveBeenCalledTimes(2);
    const [start, stop] = onAddBlock.mock.calls.map((c) => c[0]);
    expect(start.action).toBe("control.session.start");
    expect(start.span.start).toBe(60_000);
    expect(stop.action).toBe("control.session.stop");
    expect(stop.span.start).toBe(4_320_000);
  });

  it("Enroll: Enroll marker placed at fleet start, Unenroll at fleet end", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", blocks: FLEET_BLOCKS, onAddBlock })}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^enroll$/i }));
    expect(onAddBlock).toHaveBeenCalledTimes(2);
    const [enroll, unenroll] = onAddBlock.mock.calls.map((c) => c[0]);
    expect(enroll.action).toBe("program.enroll");
    expect(enroll.span.start).toBe(60_000);
    expect(unenroll.action).toBe("program.unenroll");
    expect(unenroll.span.start).toBe(4_320_000);
  });

  it("Setpoint: spans full fleet window (start to end)", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", blocks: FLEET_BLOCKS, onAddBlock })}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^setpoint$/i }));
    expect(onAddBlock).toHaveBeenCalledTimes(1);
    const [sp] = onAddBlock.mock.calls.map((c) => c[0]);
    expect(sp.action).toBe("control.setpoint");
    expect(sp.span.start).toBe(60_000);
    expect(sp.span.end).toBe(60_000 + (4_320_000 - 60_000)); // full fleet span
  });

  it("Setpoint: minimum width 5 min when fleet span is very narrow", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    const narrowBlocks = [makeDurationBlock("b1", "vcn_0", 0, 1_000)];
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", blocks: narrowBlocks, onAddBlock })}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^setpoint$/i }));
    const [sp] = onAddBlock.mock.calls.map((c) => c[0]);
    expect(sp.span.end - sp.span.start).toBeGreaterThanOrEqual(5 * 60_000);
  });

  it("Falls back to end-of-blocks when no duration blocks exist", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", blocks: [], onAddBlock })}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^session$/i }));
    // No fleet window → traditional end-of-blocks logic (offset 0 for empty)
    const [start] = onAddBlock.mock.calls.map((c) => c[0]);
    expect(start.span.start).toBe(0);
  });
});

// ─── Plan 15-08: Fleet palette swap (FLEET-04) ───────────────────────────────

describe("TimelineToolbar fleet palette (Plan 15-08 / FLEET-04)", () => {
  it("Test A: fleet mode shows '+ Charging session' palette button (legacy palette hidden)", () => {
    render(<TimelineToolbar {...makeProps({ mode: "fleet" })} />);
    expect(
      screen.getByRole("button", { name: /charging session/i }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /site limit/i })).toBeTruthy();
    // Legacy palette buttons are hidden in fleet mode.
    expect(screen.queryByRole("button", { name: /^session$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^setpoint$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^enroll$/i })).toBeNull();
  });

  it("Test B: csms-injection mode shows legacy palette and hides '+ Charging session'", () => {
    render(<TimelineToolbar {...makeProps({ mode: "csms-injection" })} />);
    expect(screen.getByRole("button", { name: /^session$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^setpoint$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^enroll$/i })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /charging session/i }),
    ).toBeNull();
  });

  it("Test C: clicking '+ Charging session' opens the FleetSessionBlockEditor popover; saving fires onAddBlock with a control.session.start template", async () => {
    const onAddBlock = vi.fn();
    const user = userEvent.setup();
    render(
      <TimelineToolbar
        {...makeProps({ mode: "fleet", onAddBlock })}
      />,
    );

    // Click the palette button to open the popover.
    await user.click(
      screen.getByRole("button", { name: /charging session/i }),
    );

    // Wait for the FleetSessionBlockEditor popover to render. Both the
    // toolbar palette button and the popover heading contain the text
    // "Add Charging Session" — wait for at least one match.
    await screen.findAllByText(/Add Charging Session/i);
    // Plan 51-09: the toolbar no longer renders its own Save button (moved to
    // BuilderHeaderActions), so the popover's own Save is the only one.
    const popoverSave = await screen.findByRole("button", { name: /^save$/i });
    await user.click(popoverSave);

    expect(onAddBlock).toHaveBeenCalledTimes(1);
    const tpl = onAddBlock.mock.calls[0][0];
    expect(tpl.action).toBe("control.session.start");
    expect(tpl.target).toBe("vcn_0");
    expect(tpl.rowId).toBe("vcn_0");
    expect(tpl.span).toEqual({ start: 0, end: 3_600_000 });
    expect(tpl.blockKind).toBe("duration");
  });
});

// ─── Plan 51-03 Task 2: text Undo/Redo, Script toggle, relabelled tools ──────

describe("TimelineToolbar Undo/Redo as text buttons (Plan 51-03 Task 2)", () => {
  it("Undo and Redo render as text buttons with no svg icon inside", () => {
    render(<TimelineToolbar {...makeProps({ canUndo: true, canRedo: true })} />);
    const undo = screen.getByRole("button", { name: /undo \(ctrl\+z\)/i });
    const redo = screen.getByRole("button", { name: /redo \(ctrl\+shift\+z\)/i });
    expect(undo.textContent).toBe("Undo");
    expect(redo.textContent).toBe("Redo");
    expect(undo.querySelector("svg")).toBeNull();
    expect(redo.querySelector("svg")).toBeNull();
  });

  it("Undo and Redo are disabled when canUndo/canRedo are false", () => {
    render(<TimelineToolbar {...makeProps({ canUndo: false, canRedo: false })} />);
    expect(
      screen.getByRole("button", { name: /undo \(ctrl\+z\)/i }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: /redo \(ctrl\+shift\+z\)/i }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("Ctrl+Z calls onUndo and Ctrl+Shift+Z calls onRedo via the window keydown effect", () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    render(<TimelineToolbar {...makeProps({ canUndo: true, canRedo: true, onUndo, onRedo })} />);
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(onUndo).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    expect(onRedo).toHaveBeenCalledTimes(1);
  });
});

describe("TimelineToolbar Script toggle (D-02 entry point, Plan 51-03 Task 2)", () => {
  it("renders no Script button when onToggleScript is not supplied", () => {
    render(<TimelineToolbar {...makeProps()} />);
    expect(screen.queryByRole("button", { name: /^script$/i })).toBeNull();
  });

  it("renders a Script button with aria-pressed and an svg icon when onToggleScript is supplied; click fires onToggleScript", async () => {
    const onToggleScript = vi.fn();
    const user = userEvent.setup();
    render(<TimelineToolbar {...makeProps({ onToggleScript, scriptOpen: false })} />);
    const scriptBtn = screen.getByRole("button", { name: /^script$/i });
    expect(scriptBtn.getAttribute("aria-pressed")).toBe("false");
    expect(scriptBtn.querySelector("svg")).toBeTruthy();
    await user.click(scriptBtn);
    expect(onToggleScript).toHaveBeenCalledTimes(1);
  });

  it("reflects scriptOpen=true via aria-pressed", () => {
    render(<TimelineToolbar {...makeProps({ onToggleScript: vi.fn(), scriptOpen: true })} />);
    expect(
      screen.getByRole("button", { name: /^script$/i }).getAttribute("aria-pressed"),
    ).toBe("true");
  });
});

describe("TimelineToolbar tools cluster copy (Plan 51-03 Task 2)", () => {
  it("reads Import YAML / Export YAML / Injection limits from CSV / Fleet from load profile", () => {
    render(<TimelineToolbar {...makeProps()} />);
    expect(screen.getByRole("button", { name: /^import yaml$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^export yaml$/i })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^injection limits from csv$/i }),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: /^fleet from load profile$/i });
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/scenarios/fleet-from-profile");
    expect(link.querySelector("button")).toBeNull();
  });

  it("clicking Injection limits from CSV calls onImportLoadProfile", async () => {
    const onImportLoadProfile = vi.fn();
    const user = userEvent.setup();
    render(<TimelineToolbar {...makeProps({ onImportLoadProfile })} />);
    await user.click(
      screen.getByRole("button", { name: /^injection limits from csv$/i }),
    );
    expect(onImportLoadProfile).toHaveBeenCalledTimes(1);
  });

  it("exposes no control labelled zoom in / zoom out", () => {
    render(<TimelineToolbar {...makeProps()} />);
    expect(screen.queryByLabelText(/zoom in/i)).toBeNull();
    expect(screen.queryByLabelText(/zoom out/i)).toBeNull();
  });
});

describe("TimelineToolbar CSMS warning renders with injection blocks (Plan 51-03 Task 2 restyle)", () => {
  it("renders the warning sentence in csms-injection mode with injection blocks present", () => {
    render(
      <TimelineToolbar
        {...makeProps({ mode: "csms-injection", hasInjectionBlocks: true })}
      />,
    );
    expect(
      screen.getByText(/Switching to Fleet mode hides CSMS Injection blocks/i),
    ).toBeTruthy();
  });
});

// ─── F023 tombstone ──────────────────────────────────────────────────────────

describe("TimelineToolbar — no announced control may be a no-op (F023)", () => {
  /**
   * The Zoom in / Zoom out buttons were enabled, `aria-label`led, and wired to
   * `() => {}`. Deleted rather than implemented: `viewRange` is local state
   * inside ScenarioTimeline with only an outbound `onViewRangeChange`, so real
   * buttons need a state lift, and zoom already works by mouse wheel.
   *
   * This test is a tombstone. It fails if someone re-adds the buttons, which
   * is the mistake worth preventing — an aria-labelled control that does
   * nothing actively misleads a screen-reader user.
   */
  it("exposes no zoom buttons", () => {
    render(<TimelineToolbar {...makeProps()} />);
    expect(screen.queryByLabelText(/zoom in/i)).toBeNull();
    expect(screen.queryByLabelText(/zoom out/i)).toBeNull();
  });

  // A companion test asserting "every button has a real handler" was written
  // and DELETED as vacuous: React attaches handlers through its synthetic
  // event system, so `button.onclick` is always null in the DOM and
  // `typeof null !== "undefined"` is true unconditionally. It could not fail.
});
