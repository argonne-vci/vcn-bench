// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * builderMode — unit tests for the pure mode-detection module.
 *
 * Plan 15-07 (FLEET-01 / FLEET-02 / FLEET-08): the builder reframes around
 * Fleet vs CSMS Injection modes. detectBuilderMode is the pure function the
 * YAML importer calls when a scenario lacks the new `builder_mode` key, so a
 * v1.1-era setpoint-only scenario opens in 'csms-injection' automatically.
 */
import { describe, it, expect } from "vitest";
import {
  detectBuilderMode,
  DEFAULT_BUILDER_MODE,
  type BuilderMode,
} from "./builderMode.js";
import type { ScenarioBlock } from "./scenarioBuilder.js";

function makeBlock(action: string, overrides: Partial<ScenarioBlock> = {}): ScenarioBlock {
  return {
    id: `id-${action}`,
    action,
    target: "all",
    rowId: "all",
    span: { start: 0, end: 5000 },
    params: {},
    label: action,
    ...overrides,
  };
}

describe("detectBuilderMode", () => {
  it("Test 1: returns 'fleet' for an empty timeline (fleet is the default)", () => {
    const mode: BuilderMode = detectBuilderMode([]);
    expect(mode).toBe("fleet");
  });

  it("Test 2: returns 'fleet' when the timeline only contains session.start/session.stop (no setpoint/envelope)", () => {
    const blocks: ScenarioBlock[] = [
      makeBlock("control.session.start"),
      makeBlock("control.session.stop", { span: { start: 60_000, end: 62_000 } }),
    ];
    expect(detectBuilderMode(blocks)).toBe("fleet");
  });

  it("Test 3: returns 'csms-injection' when at least one control.setpoint block is present", () => {
    const blocks: ScenarioBlock[] = [
      makeBlock("control.session.start"),
      makeBlock("control.setpoint", { span: { start: 5_000, end: 30_000 }, params: { kw: 22 } }),
      makeBlock("control.session.stop", { span: { start: 60_000, end: 62_000 } }),
    ];
    expect(detectBuilderMode(blocks)).toBe("csms-injection");
  });

  it("Test 4: returns 'csms-injection' when a control.envelope block is present", () => {
    const blocks: ScenarioBlock[] = [
      makeBlock("control.envelope", { params: { max_kw: 50, min_kw: 0 } }),
    ];
    expect(detectBuilderMode(blocks)).toBe("csms-injection");
  });

  it("Test 5: DEFAULT_BUILDER_MODE constant is 'fleet'", () => {
    expect(DEFAULT_BUILDER_MODE).toBe("fleet");
  });
});
