// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * PropertiesPanel — Plan 29-03 / Task 2, restyled in Plan 51-06 / Task 2 as
 * the Fleet tab body (no collapse toggle; always renders).
 *
 * Tests:
 *   Test 1 — renders all 10 labeled fields in reference order
 *   Test 4 — typing into CSMS URL field calls onStateChange with updated csmsUrl
 *   Test 5 — errors prop renders error message below the relevant field
 *   F024 — coalesceKey / onEndCoalesce wiring survives the restyle
 *   Site Limit — label text, error placement, "From schedule" read-only state
 *   51-06 — visible help text per field, responsive grid columns, label
 *           association (getByLabelText) for every PROPERTIES_FIELDS entry,
 *           unique field ids
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PropertiesPanel, PROPERTIES_FIELDS } from "./PropertiesPanel.js";
import { SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID } from "@/lib/siteLimitConstants.js";
import type { BuilderState } from "@/lib/scenarioBuilder.js";
import type { ValidationError } from "@/lib/scenarioValidation.js";

const VALID_STATE: BuilderState = {
  name: "Test Scenario",
  description: "",
  vcnCount: 5,
  startTime: 0,
  mode: "fleet",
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

function setInnerWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

afterEach(() => {
  cleanup();
  setInnerWidth(1024);
});

describe("PropertiesPanel (Plan 51-06)", () => {
  it("Test 1: renders all 10 labeled fields in reference order, each with visible help text", () => {
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );

    expect(PROPERTIES_FIELDS).toHaveLength(10);

    // Every label must be present and resolve via getByLabelText to a control
    // whose id matches the field's declared id (review finding 51-06 HIGH).
    for (const field of PROPERTIES_FIELDS) {
      const control = screen.getByLabelText(field.label);
      expect(control.id).toBe(field.id);
    }

    // DOM order matches the reference order (labels, in document order).
    const labels = Array.from(document.querySelectorAll("label")).map((l) => l.textContent);
    expect(labels).toEqual(PROPERTIES_FIELDS.map((f) => f.label));

    // Every field has a visible help line below it — spot-check a few,
    // including ones moved out of a tooltip and ones using reference copy.
    expect(screen.getByText(/number of simulated chargers/i)).toBeTruthy();
    expect(screen.getByText(/the run stops here, even if sessions are still active/i)).toBeTruthy();
    expect(screen.getByText(/fix it to make arrival jitter repeatable/i)).toBeTruthy();
    expect(screen.getByText(/websocket endpoint each vcn connects to/i)).toBeTruthy();
    expect(screen.getByText(/skip the 5-second setchargingprofile waiter/i)).toBeTruthy();
  });

  it("51-06: all 10 field ids are unique", () => {
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    const ids = PROPERTIES_FIELDS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("51-06: Nominal voltage label resolves to the Select trigger (role=combobox)", () => {
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    const trigger = screen.getByLabelText("Nominal voltage");
    expect(trigger).toHaveAttribute("role", "combobox");
  });

  it("51-06: Skip SCP wait / Per-VCN idTag labels resolve to role=switch controls", () => {
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    expect(screen.getByLabelText("Skip SCP wait")).toHaveAttribute("role", "switch");
    expect(screen.getByLabelText("Per-VCN idTag")).toHaveAttribute("role", "switch");
  });

  it("51-06: switches show On/Off text beside them and still call onStateChange", async () => {
    const onStateChange = vi.fn();
    const user = userEvent.setup();
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={onStateChange} onEndCoalesce={vi.fn()} errors={[]} />,
    );

    expect(screen.getAllByText("Off")).toHaveLength(2);

    await user.click(screen.getByLabelText("Skip SCP wait"));
    expect(onStateChange).toHaveBeenCalledWith({ ...VALID_STATE, skipScpWait: true });
  });

  it("51-06: with a site-limit schedule present, Site Limit (kW) is a read-only 'From schedule' input", () => {
    const stateWithSchedule: BuilderState = {
      ...VALID_STATE,
      blocks: [
        {
          id: "b1",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 0, end: 60_000 },
          params: { kw: 20 },
          label: "20 kW",
          blockKind: "duration",
        },
      ],
    };
    render(
      <PropertiesPanel state={stateWithSchedule} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    const field = screen.getByLabelText("Site Limit (kW)") as HTMLInputElement;
    expect(field).toHaveAttribute("readonly");
    expect(field.value).toBe("From schedule");
  });

  it("51-06: responsive grid — 1200 -> 4 columns, 800 -> 2 columns, 500 -> 1 column", () => {
    setInnerWidth(1200);
    const { container, rerender } = render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    const grid = container.firstElementChild as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe("repeat(4,minmax(0,1fr))");

    setInnerWidth(800);
    rerender(<PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />);
    expect(grid.style.gridTemplateColumns).toBe("repeat(2,minmax(0,1fr))");

    setInnerWidth(500);
    rerender(<PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />);
    expect(grid.style.gridTemplateColumns).toBe("minmax(0,1fr)");
  });

  it("51-06: CSMS URL spans 2 columns on desktop/tablet but not on phone", () => {
    setInnerWidth(1200);
    const { rerender } = render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );
    const csmsField = screen.getByLabelText("CSMS URL");
    const csmsWrapperDesktop = csmsField.closest("div.flex") as HTMLElement;
    expect(csmsWrapperDesktop.style.gridColumn).toBe("span 2");

    setInnerWidth(500);
    rerender(<PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />);
    const csmsWrapperPhone = screen.getByLabelText("CSMS URL").closest("div.flex") as HTMLElement;
    expect(csmsWrapperPhone.style.gridColumn).toBe("");
  });

  it("Test 4: typing into CSMS URL field calls onStateChange with updated csmsUrl", async () => {
    const onStateChange = vi.fn();
    const user = userEvent.setup();

    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={onStateChange} onEndCoalesce={vi.fn()} errors={[]} />,
    );

    const csmsInput = screen.getByDisplayValue("ws://localhost:9000");
    await user.type(csmsInput, "X");

    expect(onStateChange).toHaveBeenCalled();
    const lastCall = onStateChange.mock.calls[onStateChange.mock.calls.length - 1][0];
    const lastState = typeof lastCall === "function" ? lastCall(VALID_STATE) : lastCall;
    expect(lastState.csmsUrl).toContain("X");
  });

  // ─── F024 wiring ───────────────────────────────────────────────────────────

  it("F024: every keystroke in CSMS URL carries a coalesceKey", async () => {
    const onStateChange = vi.fn();
    const user = userEvent.setup();
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={onStateChange} onEndCoalesce={vi.fn()} errors={[]} />,
    );

    await user.type(screen.getByDisplayValue("ws://localhost:9000"), "XYZ");

    expect(onStateChange.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [, opts] of onStateChange.mock.calls) {
      expect(opts).toEqual({ coalesceKey: "csmsUrl" });
    }
  });

  it("F024: blurring a coalescing field ends the run", async () => {
    const onEndCoalesce = vi.fn();
    const user = userEvent.setup();
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={onEndCoalesce} errors={[]} />,
    );

    const csms = screen.getByDisplayValue("ws://localhost:9000");
    await user.type(csms, "X");
    expect(onEndCoalesce).not.toHaveBeenCalled();
    await user.tab();
    expect(onEndCoalesce).toHaveBeenCalled();
  });

  it("Test 5: errors prop with blockId='properties' renders error message below relevant field", () => {
    const errors: ValidationError[] = [
      {
        blockId: "properties",
        message: "VCN count must be an integer between 1 and 2000",
        severity: "error",
      },
    ];

    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={errors} />,
    );

    expect(
      screen.getByText(/vcn count must be an integer between 1 and 2000/i),
    ).toBeTruthy();
  });

  // ─── COPY-01: Site Limit (Plan 47-07) ───────────────────────────────────

  it("Site Limit: field label reads 'Site Limit (kW)'", () => {
    render(
      <PropertiesPanel state={VALID_STATE} onStateChange={vi.fn()} onEndCoalesce={vi.fn()} errors={[]} />,
    );

    expect(screen.getByText("Site Limit (kW)")).toBeTruthy();
  });

  it("Site Limit: invalid value renders the error alert directly under the field", () => {
    const errors: ValidationError[] = [
      {
        blockId: "properties",
        message: "Site limit must be a positive number (kW), or leave blank to skip",
        severity: "error",
      },
    ];

    render(
      <PropertiesPanel
        state={{ ...VALID_STATE, siteCapKw: -5 }}
        onStateChange={vi.fn()}
        onEndCoalesce={vi.fn()}
        errors={errors}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(
      "Site limit must be a positive number (kW), or leave blank to skip",
    );
  });
});
