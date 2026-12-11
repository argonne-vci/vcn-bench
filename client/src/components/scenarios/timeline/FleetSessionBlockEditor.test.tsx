// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * FleetSessionBlockEditor — Radix Popover editor for fleet-mode session blocks.
 *
 * Plan 15-08 / FLEET-04: Provides editable arrival_ms, departure_ms, vcn_id,
 * arrival_soc_pct, target_soc_pct fields and emits a ScenarioBlock with
 * action='control.session.start', target=vcn_id, and an explicit
 * span=[arrival_ms, departure_ms]. The duration_ms must round-trip through
 * YAML so fleet sessions don't get clamped to MARKER_WIDTH_MS on reload
 * (see FLEET-03 in scenarioBuilder.ts).
 *
 * Tests cover the five behaviors named in the plan:
 *   1. Five labeled inputs
 *   2. Valid submit → onCommit with correctly shaped ScenarioBlock template
 *   3. departure_ms ≤ arrival_ms → inline error + Save disabled
 *   4. SOC fields optional → omitted from params
 *   5. Editing existing block → pre-populated fields
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FleetSessionBlockEditor } from "./FleetSessionBlockEditor.js";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";

void React;

afterEach(cleanup);

function renderEditor(overrides: Partial<React.ComponentProps<typeof FleetSessionBlockEditor>> = {}) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  render(
    <FleetSessionBlockEditor
      open
      vcnCount={4}
      onCommit={onCommit}
      onCancel={onCancel}
      {...overrides}
    />,
  );
  return { onCommit, onCancel };
}

describe("FleetSessionBlockEditor", () => {
  it("Test 1: renders five labeled fields (arrival_min, departure_min, vcn_id, arrival_soc_pct, target_soc_pct)", () => {
    renderEditor();
    expect(screen.getByLabelText(/arrival.*\(min\)/i)).toBeTruthy();
    expect(screen.getByLabelText(/departure.*\(min\)/i)).toBeTruthy();
    expect(screen.getByLabelText(/vcn id/i)).toBeTruthy();
    expect(screen.getByLabelText(/arrival soc/i)).toBeTruthy();
    expect(screen.getByLabelText(/target soc/i)).toBeTruthy();
    // vcn_id defaults to "vcn_0" per the plan
    expect((screen.getByLabelText(/vcn id/i) as HTMLInputElement).value).toBe("vcn_0");
  });

  it("Test 2: submitting valid values emits a control.session.start ScenarioBlock with explicit span in ms", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor();

    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    const vcnId = screen.getByLabelText(/vcn id/i) as HTMLInputElement;
    const arrSoc = screen.getByLabelText(/arrival soc/i) as HTMLInputElement;
    const tgtSoc = screen.getByLabelText(/target soc/i) as HTMLInputElement;

    await user.clear(arrival);
    await user.type(arrival, "0");
    await user.clear(departure);
    await user.type(departure, "60");  // 60 min = 3 600 000 ms
    await user.clear(vcnId);
    await user.type(vcnId, "vcn_0");
    await user.clear(arrSoc);
    await user.type(arrSoc, "20");
    await user.clear(tgtSoc);
    await user.type(tgtSoc, "80");

    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    expect(emitted.action).toBe("control.session.start");
    expect(emitted.target).toBe("vcn_0");
    expect(emitted.rowId).toBe("vcn_0");
    expect(emitted.span).toEqual({ start: 0, end: 3_600_000 });
    expect(emitted.params).toEqual({ arrival_soc_pct: 20, target_soc_pct: 80 });
    expect(emitted.label).toBe("vcn_0");
    // FLEET-03 round trip — block must be tagged 'duration' so the timeline
    // styles it correctly until the next YAML round-trip recomputes via
    // computeSmartSpans.
    expect(emitted.blockKind).toBe("duration");
  });

  it("Test 3: departure ≤ arrival surfaces an inline error and disables Save", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor();

    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;

    await user.clear(arrival);
    await user.type(arrival, "30");
    await user.clear(departure);
    await user.type(departure, "10");

    const save = screen.getByRole("button", { name: /save/i });
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/departure.*after.*arrival/i)).toBeTruthy();

    // Equal values are also invalid (zero-length session is meaningless)
    await user.clear(departure);
    await user.type(departure, "30");
    expect(save.hasAttribute("disabled")).toBe(true);

    // Clicking Save while disabled MUST NOT call onCommit
    await user.click(save);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("Test 4: SOC fields are optional — params is empty (or omits absent SOC keys) when not filled", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor();

    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    await user.clear(arrival);
    await user.type(arrival, "0");
    await user.clear(departure);
    await user.type(departure, "30");  // 30 min = 1 800 000 ms

    await user.click(screen.getByRole("button", { name: /save/i }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    expect(emitted.params).toEqual({});
  });

  it("Test 6: with a vcnModel, submitting SOC values also emits target_energy_kwh", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor({
      vcnModel: { capacityKwh: 60, maxPowerKw: 7.7 },
    });

    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    const arrSoc = screen.getByLabelText(/arrival soc/i) as HTMLInputElement;
    const tgtSoc = screen.getByLabelText(/target soc/i) as HTMLInputElement;

    await user.clear(arrival);
    await user.type(arrival, "0");
    await user.clear(departure);
    await user.type(departure, "30");
    await user.clear(arrSoc);
    await user.type(arrSoc, "30");
    await user.clear(tgtSoc);
    await user.type(tgtSoc, "36");

    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    // (36 - 30) / 100 * 60 kWh / 0.9 efficiency = 4.0 kWh
    expect(emitted.params).toEqual({
      arrival_soc_pct: 30,
      target_soc_pct: 36,
      target_energy_kwh: 4,
    });
  });

  it("Test 7 (Plan 51-04): variant=\"inline\" renders the same six fields with fsb-inline- ids, no popover", () => {
    renderEditor({ variant: "inline" });
    const vcnId = screen.getByLabelText(/vcn id/i) as HTMLInputElement;
    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    const arrSoc = screen.getByLabelText(/arrival soc/i) as HTMLInputElement;
    const tgtSoc = screen.getByLabelText(/target soc/i) as HTMLInputElement;
    const sampleInterval = screen.getByLabelText(/meter interval/i) as HTMLInputElement;
    expect(vcnId.id).toBe("fsb-inline-vcn-id");
    expect(arrival.id).toBe("fsb-inline-arrival");
    expect(departure.id).toBe("fsb-inline-departure");
    expect(arrSoc.id).toBe("fsb-inline-arrival-soc");
    expect(tgtSoc.id).toBe("fsb-inline-target-soc");
    expect(sampleInterval.id).toBe("fsb-inline-sample-interval");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Test 8 (Plan 51-04): variant=\"inline\" Save emits the same template shape as popover mode", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor({ variant: "inline" });

    const arrival = screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement;
    const departure = screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement;
    await user.clear(arrival);
    await user.type(arrival, "0");
    await user.clear(departure);
    await user.type(departure, "90"); // 90 min = 5_400_000 ms

    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    expect(emitted.action).toBe("control.session.start");
    expect(emitted.span).toEqual({ start: 0, end: 5_400_000 });
    expect(emitted.blockKind).toBe("duration");
  });

  it("Test 9 (Plan 51-04): popover and inline variants never use the same input ids", () => {
    renderEditor({ variant: "inline" });
    expect(document.getElementById("fsb-vcn-id")).toBeNull();
    expect(document.getElementById("fsb-inline-vcn-id")).not.toBeNull();
  });

  it("Test 10 (Plan 51-04): v3 tokens replace the legacy bg-green-600/text-destructive classes", () => {
    renderEditor({ onDelete: () => {} });
    const save = screen.getByRole("button", { name: /^save$/i });
    const del = screen.getByRole("button", { name: /delete/i });
    expect(save.className).not.toContain("bg-green-600");
    expect(save.className).toContain("bg-chalk");
    expect(del.className).toContain("text-status-fail-text");
    expect(del.className).not.toContain("text-destructive");
  });

  it("Test 5: editing an existing block pre-populates fields as minutes", () => {
    const existing: ScenarioBlock = {
      id: "blk-1",
      action: "control.session.start",
      target: "vcn_2",
      rowId: "vcn_2",
      span: { start: 600_000, end: 7_200_000 },  // 10 min, 120 min
      params: { arrival_soc_pct: 15, target_soc_pct: 95 },
      label: "Session vcn_2 (10–120min)",
      blockKind: "duration",
    };
    renderEditor({ block: existing });

    expect((screen.getByLabelText(/arrival.*\(min\)/i) as HTMLInputElement).value).toBe("10");
    expect((screen.getByLabelText(/departure.*\(min\)/i) as HTMLInputElement).value).toBe("120");
    expect((screen.getByLabelText(/vcn id/i) as HTMLInputElement).value).toBe("vcn_2");
    expect((screen.getByLabelText(/arrival soc/i) as HTMLInputElement).value).toBe("15");
    expect((screen.getByLabelText(/target soc/i) as HTMLInputElement).value).toBe("95");
  });
});
