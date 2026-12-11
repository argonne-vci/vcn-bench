// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Inspector — Plan 51-04 (D-03). Selection-driven side panel that replaces
 * the anchored BlockPopover/duration-editor popovers for the edit-existing-
 * block flow. Reads the selected block and writes back only through the
 * existing onBlockUpdate/onBlockResize/onDurationBlockEdit/onBlockDelete
 * callbacks (no parallel state path).
 *
 * Task 1 covers the shell + site-limit branch (matrix row 1). Later tasks
 * (51-04 Task 2, Task 3) extend this file with the fleet-session branch and
 * the coalesced-field branches for every other block kind.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Inspector } from "./Inspector.js";
import type { InspectorProps } from "./Inspector.js";
import { SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID } from "../../../lib/siteLimitConstants.js";
import { updateBlock, resizeBlock } from "../../../lib/scenarioBuilder.js";
import type { ScenarioBlock, BuilderState } from "../../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import { useBuilderHistory } from "../../../hooks/useBuilderHistory.js";

void React;

afterEach(cleanup);

function baseProps(overrides: Partial<InspectorProps> = {}): InspectorProps {
  return {
    block: null,
    validationErrors: [],
    onBlockUpdate: vi.fn(),
    onBlockResize: vi.fn(),
    onEndCoalesce: vi.fn(),
    onDurationBlockEdit: vi.fn(),
    onBlockDelete: vi.fn(),
    onClose: vi.fn(),
    vcnCount: 4,
    ...overrides,
  };
}

const siteLimitBlock: ScenarioBlock = {
  id: "blk-sl-1",
  action: SITE_LIMIT_ACTION,
  target: SITE_LIMIT_ROW_ID,
  rowId: SITE_LIMIT_ROW_ID,
  span: { start: 60_000, end: 600_000 },
  params: { kw: 20 },
  label: "20 kW",
  blockKind: "duration",
};

const fleetSessionBlock: ScenarioBlock = {
  id: "blk-fs-1",
  action: "control.session.start",
  target: "vcn_1",
  rowId: "vcn_1",
  span: { start: 0, end: 3_600_000 },
  params: { arrival_soc_pct: 20, target_soc_pct: 80 },
  label: "vcn_1",
  blockKind: "duration",
};

describe("Inspector — shell", () => {
  it("renders an aside labelled Inspector", () => {
    render(<Inspector {...baseProps()} />);
    expect(screen.getByRole("complementary", { name: /inspector/i })).toBeTruthy();
  });

  it("nothing selected renders empty state", () => {
    render(<Inspector {...baseProps({ block: null })} />);
    expect(screen.getByText("Nothing selected.")).toBeTruthy();
  });

  it("Close inspector button calls onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Inspector {...baseProps({ block: siteLimitBlock, onClose })} />);
    await user.click(screen.getByRole("button", { name: /close inspector/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape calls onClose (SB48)", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Inspector {...baseProps({ block: siteLimitBlock, onClose })} />);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape does nothing when no block is selected", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Inspector {...baseProps({ block: null, onClose })} />);
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Inspector — site-limit block (matrix row 1)", () => {
  it("shows kind 'Site limit' and the block label as title", () => {
    render(<Inspector {...baseProps({ block: siteLimitBlock })} />);
    expect(screen.getByText("Site limit")).toBeTruthy();
    expect(screen.getByText("20 kW")).toBeTruthy();
  });

  it("shows read-only Starts/Ends as formatScenarioClock values", () => {
    render(<Inspector {...baseProps({ block: siteLimitBlock })} />);
    expect(screen.getByText("Starts")).toBeTruthy();
    expect(screen.getByText("1:00")).toBeTruthy();
    expect(screen.getByText("Ends")).toBeTruthy();
    expect(screen.getByText("10:00")).toBeTruthy();
  });

  it("Save calls onDurationBlockEdit(block.id, template) once with the edited kW", async () => {
    const user = userEvent.setup();
    const onDurationBlockEdit = vi.fn();
    render(<Inspector {...baseProps({ block: siteLimitBlock, onDurationBlockEdit })} />);
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "35");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onDurationBlockEdit).toHaveBeenCalledTimes(1);
    expect(onDurationBlockEdit.mock.calls[0][0]).toBe("blk-sl-1");
    expect(onDurationBlockEdit.mock.calls[0][1].params).toEqual({ kw: 35 });
  });

  it("Delete calls onBlockDelete(block.id)", async () => {
    const user = userEvent.setup();
    const onBlockDelete = vi.fn();
    render(<Inspector {...baseProps({ block: siteLimitBlock, onBlockDelete })} />);
    await user.click(screen.getByRole("button", { name: /delete/i }));
    expect(onBlockDelete).toHaveBeenCalledWith("blk-sl-1");
  });

  it("Cancel calls onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Inspector {...baseProps({ block: siteLimitBlock, onClose })} />);
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Inspector — fleet-session block (matrix row 2, Plan 51-04 Task 2)", () => {
  it("shows kind 'Charging session' and the block label as title, with the inline editor fields", () => {
    render(<Inspector {...baseProps({ block: fleetSessionBlock })} />);
    expect(screen.getByText("Charging session")).toBeTruthy();
    expect(screen.getByText("vcn_1")).toBeTruthy();
    expect(screen.getByLabelText(/arrival.*\(min\)/i)).toBeTruthy();
    expect(screen.getByLabelText(/departure.*\(min\)/i)).toBeTruthy();
  });

  it("editing Departure then Save calls onDurationBlockEdit(block.id, template) once with span.end updated", async () => {
    const user = userEvent.setup();
    const onDurationBlockEdit = vi.fn();
    render(
      <Inspector {...baseProps({ block: fleetSessionBlock, onDurationBlockEdit })} />,
    );
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    await user.clear(departure);
    await user.type(departure, "120");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onDurationBlockEdit).toHaveBeenCalledTimes(1);
    expect(onDurationBlockEdit.mock.calls[0][0]).toBe("blk-fs-1");
    expect(onDurationBlockEdit.mock.calls[0][1].span).toEqual({
      start: 0,
      end: 7_200_000,
    });
  });

  it("Delete calls onBlockDelete(block.id)", async () => {
    const user = userEvent.setup();
    const onBlockDelete = vi.fn();
    render(<Inspector {...baseProps({ block: fleetSessionBlock, onBlockDelete })} />);
    await user.click(screen.getByRole("button", { name: /delete/i }));
    expect(onBlockDelete).toHaveBeenCalledWith("blk-fs-1");
  });

  it("seed + vcnModel props pass through to the inline editor (SOC auto-suggest)", () => {
    render(
      <Inspector
        {...baseProps({
          block: { ...fleetSessionBlock, params: {} },
          seed: 42,
          vcnModel: { capacityKwh: 60, maxPowerKw: 7.7 },
        })}
      />,
    );
    const arrSoc = screen.getByLabelText(/arrival soc/i) as HTMLInputElement;
    // seeded suggestion fills a non-empty value rather than leaving it blank
    expect(arrSoc.value).not.toBe("");
  });
});

// ─── Plan 51-04 Task 3: coalesced fields for rows 3-7 ────────────────────────

const setpointBlock: ScenarioBlock = {
  id: "blk-sp-1",
  action: "control.setpoint",
  target: "all",
  rowId: "all",
  span: { start: 10_000, end: 20_000 },
  params: { kw: 25 },
  label: "Setpoint 25kW",
};

const setpointTemplateShape: ScenarioBlock = {
  // Toolbar-authored setpoint templates have no blockKind at all — row 3 must
  // still match this exact shape, not fall through to the generic row 7.
  id: "blk-sp-template",
  action: "control.setpoint",
  target: "vcn_2",
  rowId: "vcn_2",
  span: { start: 0, end: 5_000 },
  params: { kw: 10 },
  label: "Setpoint vcn_2",
};

const envelopeBlock: ScenarioBlock = {
  id: "blk-env-1",
  action: "control.envelope",
  target: "all",
  rowId: "all",
  span: { start: 0, end: 30_000 },
  params: { max_kw: 50, min_kw: 5 },
  label: "Envelope 50/5kW",
};

const sessionStartMarker: ScenarioBlock = {
  id: "blk-marker-1",
  action: "control.session.start",
  target: "all",
  rowId: "all",
  span: { start: 0, end: 1_000 },
  params: {},
  label: "Start (all)",
  blockKind: "marker",
};

const enrollMarker: ScenarioBlock = {
  id: "blk-enroll-1",
  action: "program.enroll",
  target: "all",
  rowId: "all",
  span: { start: 5_000, end: 6_000 },
  params: {},
  label: "Enroll (all)",
  blockKind: "marker",
};

const genericBlock: ScenarioBlock = {
  id: "blk-generic-1",
  action: "legacy.custom_action",
  target: "vcn_3",
  rowId: "vcn_3",
  span: { start: 1_000, end: 4_000 },
  params: { foo: "bar", count: 3 },
  label: "Custom",
};

describe("Inspector — Setpoint (matrix row 3)", () => {
  it("shows kind Setpoint, RO Target/Time offset, editable kW and Duration (s)", () => {
    render(<Inspector {...baseProps({ block: setpointBlock })} />);
    expect(screen.getByText("Setpoint")).toBeTruthy();
    expect(screen.getByText("Target")).toBeTruthy();
    expect(screen.getByText("All 4 VCNs")).toBeTruthy();
    expect(screen.getByText("Time offset")).toBeTruthy();
    expect(screen.getByLabelText("kW")).toBeTruthy();
    expect(screen.getByLabelText("Duration (s)")).toBeTruthy();
  });

  it("matches the toolbar's no-blockKind setpoint template shape too", () => {
    render(<Inspector {...baseProps({ block: setpointTemplateShape })} />);
    expect(screen.getByText("Setpoint")).toBeTruthy();
  });

  it("typing '123' into kW calls onBlockUpdate three times, each with the coalesceKey; blur calls onEndCoalesce once", async () => {
    const user = userEvent.setup();
    const onBlockUpdate = vi.fn();
    const onEndCoalesce = vi.fn();
    render(
      <Inspector
        {...baseProps({ block: setpointBlock, onBlockUpdate, onEndCoalesce })}
      />,
    );
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "123");
    await user.tab();
    const kwCalls = onBlockUpdate.mock.calls.filter((c) => "kw" in (c[1] as object));
    expect(kwCalls.length).toBe(3);
    for (const call of kwCalls) {
      expect(call[2]).toEqual({ coalesceKey: "inspector:blk-sp-1:kw" });
    }
    expect(onEndCoalesce).toHaveBeenCalledTimes(1);
  });

  it("clearing kW commits zero times, marks invalid, shows 'Enter a number'; blur restores stored value and clears the message", async () => {
    const user = userEvent.setup();
    const onBlockUpdate = vi.fn();
    const onEndCoalesce = vi.fn();
    render(
      <Inspector
        {...baseProps({ block: setpointBlock, onBlockUpdate, onEndCoalesce })}
      />,
    );
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    expect(onBlockUpdate).not.toHaveBeenCalled();
    expect(kw.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/enter a number/i);
    await user.tab();
    expect(kw.value).toBe("25");
    expect(screen.queryByText(/enter a number/i)).toBeNull();
    expect(onEndCoalesce).toHaveBeenCalledTimes(1);
  });

  it("typing 'abc' or '-' shows 'Enter a number'", async () => {
    const user = userEvent.setup();
    render(<Inspector {...baseProps({ block: setpointBlock })} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "abc");
    expect(screen.getByText(/enter a number/i)).toBeTruthy();
    await user.clear(kw);
    await user.type(kw, "-");
    expect(screen.getByText(/enter a number/i)).toBeTruthy();
  });

  it("typing '-1' into kW (min 0) shows 'Must be at least 0' and commits nothing; '0' commits 0", async () => {
    const user = userEvent.setup();
    const onBlockUpdate = vi.fn();
    render(<Inspector {...baseProps({ block: setpointBlock, onBlockUpdate })} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "-1");
    expect(screen.getByText(/must be at least 0/i)).toBeTruthy();
    expect(onBlockUpdate).not.toHaveBeenCalled();

    onBlockUpdate.mockClear();
    await user.clear(kw);
    await user.type(kw, "0");
    expect(onBlockUpdate).toHaveBeenCalledWith(
      "blk-sp-1",
      { kw: 0 },
      { coalesceKey: "inspector:blk-sp-1:kw" },
    );
  });

  it("typing '1.' commits 1 and the input still shows '1.'; continuing to '1.5' commits 1.5", async () => {
    const user = userEvent.setup();
    const onBlockUpdate = vi.fn();
    render(<Inspector {...baseProps({ block: setpointBlock, onBlockUpdate })} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "1.");
    expect(kw.value).toBe("1.");
    expect(onBlockUpdate).toHaveBeenCalledWith(
      "blk-sp-1",
      { kw: 1 },
      { coalesceKey: "inspector:blk-sp-1:kw" },
    );
    await user.type(kw, "5");
    expect(kw.value).toBe("1.5");
    expect(onBlockUpdate).toHaveBeenCalledWith(
      "blk-sp-1",
      { kw: 1.5 },
      { coalesceKey: "inspector:blk-sp-1:kw" },
    );
  });

  it("Duration (s): typing '0' (min 1) shows 'Must be at least 1' and calls onBlockResize zero times", async () => {
    const user = userEvent.setup();
    const onBlockResize = vi.fn();
    render(<Inspector {...baseProps({ block: setpointBlock, onBlockResize })} />);
    const duration = screen.getByLabelText("Duration (s)") as HTMLInputElement;
    await user.clear(duration);
    await user.type(duration, "0");
    expect(screen.getByText(/must be at least 1/i)).toBeTruthy();
    expect(onBlockResize).not.toHaveBeenCalled();
  });

  it("Duration (s) edits call onBlockResize with Math.round(typed value) * 1000 and the coalesceKey", async () => {
    const user = userEvent.setup();
    const onBlockResize = vi.fn();
    render(<Inspector {...baseProps({ block: setpointBlock, onBlockResize })} />);
    const duration = screen.getByLabelText("Duration (s)") as HTMLInputElement;
    await user.clear(duration);
    await user.type(duration, "7");
    expect(onBlockResize).toHaveBeenCalledWith(
      "blk-sp-1",
      { start: 10_000, end: 17_000 },
      { coalesceKey: "inspector:blk-sp-1:duration" },
    );
  });

  it("non-duration kinds show 'Delete block' calling onBlockDelete(block.id)", async () => {
    const user = userEvent.setup();
    const onBlockDelete = vi.fn();
    render(<Inspector {...baseProps({ block: setpointBlock, onBlockDelete })} />);
    await user.click(screen.getByRole("button", { name: /delete block/i }));
    expect(onBlockDelete).toHaveBeenCalledWith("blk-sp-1");
  });

  it("renders this block's own validation messages (error -> fail text, warning -> warn text) and not other blocks'", () => {
    const validationErrors: ValidationError[] = [
      { blockId: "blk-sp-1", message: "Setpoint error here", severity: "error" },
      { blockId: "blk-sp-1", message: "Setpoint warning here", severity: "warning" },
      { blockId: "blk-other", message: "Unrelated message", severity: "error" },
    ];
    render(<Inspector {...baseProps({ block: setpointBlock, validationErrors })} />);
    const errorMsg = screen.getByText("Setpoint error here");
    const warnMsg = screen.getByText("Setpoint warning here");
    expect(errorMsg.className).toContain("text-status-fail-text");
    expect(warnMsg.className).toContain("text-status-warn");
    expect(screen.queryByText("Unrelated message")).toBeNull();
  });
});

describe("Inspector — Envelope (matrix row 4)", () => {
  it("shows kind Envelope with Max kW / Min kW editable fields", () => {
    render(<Inspector {...baseProps({ block: envelopeBlock })} />);
    expect(screen.getByText("Envelope")).toBeTruthy();
    expect(screen.getByLabelText("Max kW")).toBeTruthy();
    expect(screen.getByLabelText("Min kW")).toBeTruthy();
  });

  it("Max kW / Min kW edits use keys max_kw / min_kw", async () => {
    const user = userEvent.setup();
    const onBlockUpdate = vi.fn();
    render(<Inspector {...baseProps({ block: envelopeBlock, onBlockUpdate })} />);
    const maxKw = screen.getByLabelText("Max kW") as HTMLInputElement;
    await user.clear(maxKw);
    await user.type(maxKw, "60");
    expect(onBlockUpdate).toHaveBeenCalledWith(
      "blk-env-1",
      { max_kw: 60 },
      { coalesceKey: "inspector:blk-env-1:max_kw" },
    );

    const minKw = screen.getByLabelText("Min kW") as HTMLInputElement;
    await user.clear(minKw);
    await user.type(minKw, "2");
    expect(onBlockUpdate).toHaveBeenCalledWith(
      "blk-env-1",
      { min_kw: 2 },
      { coalesceKey: "inspector:blk-env-1:min_kw" },
    );
  });
});

describe("Inspector — Session event (matrix row 5)", () => {
  it("shows kind 'Session event' with Target + At, no editable fields", () => {
    render(<Inspector {...baseProps({ block: sessionStartMarker })} />);
    expect(screen.getByText("Session event")).toBeTruthy();
    expect(screen.getByText("At")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("Delete block calls onBlockDelete", async () => {
    const user = userEvent.setup();
    const onBlockDelete = vi.fn();
    render(<Inspector {...baseProps({ block: sessionStartMarker, onBlockDelete })} />);
    await user.click(screen.getByRole("button", { name: /delete block/i }));
    expect(onBlockDelete).toHaveBeenCalledWith("blk-marker-1");
  });
});

describe("Inspector — Program event (matrix row 6)", () => {
  it("shows kind 'Program event' with Target + At", () => {
    render(<Inspector {...baseProps({ block: enrollMarker })} />);
    expect(screen.getByText("Program event")).toBeTruthy();
    expect(screen.getByText("At")).toBeTruthy();
  });
});

describe("Inspector — generic fallback (matrix row 7)", () => {
  it("shows kind 'Block' with Target, Action (mono), each params entry (mono), and a live Duration (s)", () => {
    render(<Inspector {...baseProps({ block: genericBlock })} />);
    expect(screen.getByText("Block")).toBeTruthy();
    expect(screen.getByText("Action")).toBeTruthy();
    expect(screen.getByText("legacy.custom_action")).toBeTruthy();
    expect(screen.getByText("foo")).toBeTruthy();
    expect(screen.getByText("bar")).toBeTruthy();
    expect(screen.getByText("count")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByLabelText("Duration (s)")).toBeTruthy();
  });
});

describe("Inspector — empty state", () => {
  it("block === null shows 'Nothing selected.' and no fields", () => {
    render(<Inspector {...baseProps({ block: null })} />);
    expect(screen.getByText("Nothing selected.")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

// ─── Stateful undo-safety tests (real useBuilderHistory wrapper) ────────────

function makeBuilderState(blocks: ScenarioBlock[]): BuilderState {
  return {
    name: "test",
    description: "",
    vcnCount: 1,
    startTime: 0,
    mode: "csms-injection",
    blocks,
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

function StatefulInspectorHarness({
  initialBlock,
  validationErrors = [],
}: {
  initialBlock: ScenarioBlock;
  validationErrors?: ValidationError[];
}) {
  const { state, setState, endCoalesce, undo } = useBuilderHistory(
    makeBuilderState([initialBlock]),
  );
  const block = state.blocks.find((b) => b.id === initialBlock.id) ?? null;
  return (
    <>
      <button type="button" data-testid="undo" onClick={undo}>
        undo
      </button>
      <Inspector
        block={block}
        validationErrors={validationErrors}
        onBlockUpdate={(blockId, params, opts) =>
          setState((prev) => updateBlock(prev, blockId, params), opts)
        }
        onBlockResize={(blockId, span, opts) =>
          setState((prev) => resizeBlock(prev, blockId, span), opts)
        }
        onEndCoalesce={endCoalesce}
        onDurationBlockEdit={() => {}}
        onBlockDelete={() => {}}
        onClose={() => {}}
        vcnCount={4}
      />
    </>
  );
}

describe("Inspector — undo safety with a real useBuilderHistory wrapper", () => {
  it("type '5' into kW (commits 5), clear (no commit), blur (shows 5), undo once restores the original value and shows it", async () => {
    const user = userEvent.setup();
    render(<StatefulInspectorHarness initialBlock={setpointBlock} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    expect(kw.value).toBe("25");

    await user.clear(kw);
    await user.type(kw, "5");
    expect(kw.value).toBe("5");

    await user.clear(kw);
    await user.tab();
    expect(kw.value).toBe("5");

    await user.click(screen.getByTestId("undo"));
    expect((screen.getByLabelText("kW") as HTMLInputElement).value).toBe("25");
  });

  it("typing three characters into kW then blurring then undo restores the original kW in ONE undo step", async () => {
    const user = userEvent.setup();
    render(<StatefulInspectorHarness initialBlock={setpointBlock} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "123");
    await user.tab();
    expect((screen.getByLabelText("kW") as HTMLInputElement).value).toBe("123");

    await user.click(screen.getByTestId("undo"));
    expect((screen.getByLabelText("kW") as HTMLInputElement).value).toBe("25");
  });

  it("an external value change (undo) updates a field that is not mid-edit", async () => {
    const user = userEvent.setup();
    render(<StatefulInspectorHarness initialBlock={setpointBlock} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "99");
    await user.tab();
    expect(kw.value).toBe("99");
    await user.click(screen.getByTestId("undo"));
    expect((screen.getByLabelText("kW") as HTMLInputElement).value).toBe("25");
  });

  it("while focused with an invalid draft and an unchanged value prop, the invalid draft stays", async () => {
    const user = userEvent.setup();
    render(<StatefulInspectorHarness initialBlock={setpointBlock} />);
    const kw = screen.getByLabelText("kW") as HTMLInputElement;
    await user.clear(kw);
    await user.type(kw, "abc");
    expect(kw.value).toBe("abc");
    // No commit happened, so the underlying value prop is unchanged — the
    // invalid draft must not be clobbered by its own unchanged echo.
    expect(kw.value).toBe("abc");
  });
});
