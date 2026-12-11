// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Integration tests for scenario validation — verifies validation errors
 * are correctly derived from builder state and presented in UI context.
 *
 * Covers: overlapping sessions, setpoint after stop, missing params,
 * envelope missing params, range checks with EV model config.
 */
import { describe, it, expect } from "vitest";
import { validateBuilderState } from "../../lib/scenarioValidation.js";
import type { BuilderState, ScenarioBlock } from "../../lib/scenarioBuilder.js";

function makeBlock(overrides: Partial<ScenarioBlock> & { id: string; action: string }): ScenarioBlock {
  return {
    target: "all",
    rowId: "all",
    span: { start: 0, end: 5000 },
    params: {},
    label: overrides.action,
    ...overrides,
  };
}

function makeState(blocks: ScenarioBlock[]): BuilderState {
  return {
    name: "Test",
    description: "",
    vcnCount: 1,
    startTime: 0,
    mode: "fleet",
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

describe("validateBuilderState", () => {
  it("returns no errors for valid state", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", span: { start: 0, end: 5000 } }),
      makeBlock({ id: "2", action: "control.setpoint", span: { start: 5000, end: 10000 }, params: { kw: 22 } }),
      makeBlock({ id: "3", action: "control.session.stop", span: { start: 60000, end: 65000 } }),
    ]);
    expect(validateBuilderState(state)).toEqual([]);
  });

  it("returns no errors for empty state", () => {
    expect(validateBuilderState(makeState([]))).toEqual([]);
  });

  it("detects overlapping session.start blocks", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", span: { start: 0, end: 10000 } }),
      makeBlock({ id: "2", action: "control.session.start", span: { start: 5000, end: 15000 } }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors).toHaveLength(1);
    expect(errors[0].blockId).toBe("2");
    expect(errors[0].message).toContain("Overlapping session.start");
    expect(errors[0].severity).toBe("error");
  });

  it("detects setpoint after session.stop", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", span: { start: 0, end: 5000 } }),
      makeBlock({ id: "2", action: "control.session.stop", span: { start: 10000, end: 15000 } }),
      makeBlock({ id: "3", action: "control.setpoint", span: { start: 20000, end: 25000 }, params: { kw: 10 } }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors).toHaveLength(1);
    expect(errors[0].blockId).toBe("3");
    expect(errors[0].message).toContain("after session.stop");
  });

  it("detects envelope after session.stop", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.stop", span: { start: 0, end: 5000 } }),
      makeBlock({ id: "2", action: "control.envelope", span: { start: 10000, end: 15000 }, params: { max_kw: 50, min_kw: 0 } }),
    ]);
    const errors = validateBuilderState(state);
    const afterStopErrors = errors.filter((e) => e.message.includes("after session.stop"));
    expect(afterStopErrors).toHaveLength(1);
  });

  it("detects missing kw param on setpoint", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.setpoint", params: {} }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.message.includes('missing required "kw"'))).toBe(true);
  });

  it("accepts setpoint_kw as alternative to kw", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.setpoint", params: { setpoint_kw: 20 } }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("missing required")).length).toBe(0);
  });

  it("detects missing max_kw/min_kw on envelope", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.envelope", params: {} }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.message.includes("max_kw"))).toBe(true);
  });

  it("detects envelope with only max_kw (missing min_kw)", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.envelope", params: { max_kw: 50 } }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.message.includes("min_kw"))).toBe(true);
  });

  it("validates setpoint against EV model max power", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.setpoint", target: "all", params: { kw: 100 } }),
    ]);
    const errors = validateBuilderState(state, { all: { maxPowerKw: 50 } });
    expect(errors.some((e) => e.message.includes("exceeds model maxPowerKw"))).toBe(true);
  });

  it("no range error when setpoint within EV model limit", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.setpoint", target: "all", params: { kw: 30 } }),
    ]);
    const errors = validateBuilderState(state, { all: { maxPowerKw: 50 } });
    expect(errors.filter((e) => e.message.includes("exceeds")).length).toBe(0);
  });

  it("warns when global session.start coexists with per-VCN session.start blocks", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", target: "all", rowId: "all" }),
      makeBlock({ id: "2", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 2000, end: 60000 }, blockKind: "duration" }),
      makeBlock({ id: "3", action: "control.session.start", target: "vcn_1", rowId: "vcn_1", span: { start: 3000, end: 60000 }, blockKind: "duration" }),
    ]);
    const errors = validateBuilderState(state);
    const warn = errors.filter((e) => e.message.includes("Global") && e.severity === "warning");
    expect(warn).toHaveLength(1);
    expect(warn[0].blockId).toBe("1");
  });

  it("no warning when only global session.start (no per-VCN blocks)", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", target: "all", rowId: "all" }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("Global")).length).toBe(0);
  });

  it("no warning when only per-VCN session.start blocks (no global)", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 2000, end: 60000 }, blockKind: "duration" }),
    ]);
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("Global")).length).toBe(0);
  });

  it("multiple errors on same state", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", span: { start: 0, end: 10000 } }),
      makeBlock({ id: "2", action: "control.session.start", span: { start: 5000, end: 15000 } }),
      makeBlock({ id: "3", action: "control.setpoint", span: { start: 20000, end: 25000 }, params: {} }), // missing kw
      makeBlock({ id: "4", action: "control.envelope", span: { start: 30000, end: 35000 }, params: {} }), // missing max_kw/min_kw
    ]);
    const errors = validateBuilderState(state);
    // At least 3 errors: overlapping sessions, missing kw, missing envelope params
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  // ─── COPY-01: Site Limit (Plan 47-07) ───────────────────────────────────

  it("invalid site limit yields the 'Site limit' error message", () => {
    const state = { ...makeState([]), siteCapKw: -5 };
    const errors = validateBuilderState(state);
    expect(
      errors.some(
        (e) =>
          e.message === "Site limit must be a positive number (kW), or leave blank to skip",
      ),
    ).toBe(true);
  });

  it("valid site limit yields no site-limit error", () => {
    const state = { ...makeState([]), siteCapKw: 50 };
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("Site limit")).length).toBe(0);
  });

  it("blank (null) site limit yields no site-limit error", () => {
    const state = { ...makeState([]), siteCapKw: null };
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("Site limit")).length).toBe(0);
  });

  it("different rows are validated independently", () => {
    const state = makeState([
      makeBlock({ id: "1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 10000 } }),
      makeBlock({ id: "2", action: "control.session.start", target: "vcn_1", rowId: "vcn_1", span: { start: 0, end: 10000 } }),
    ]);
    // No overlap error — different rows
    const errors = validateBuilderState(state);
    expect(errors.filter((e) => e.message.includes("Overlapping")).length).toBe(0);
  });
});
