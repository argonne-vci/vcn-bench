// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * builder-summary — Plan 51-09 Task 2. Pure, no DOM; runs in the default
 * node environment.
 */
import { describe, it, expect } from "vitest";
import { summarizeBuilderKpis } from "./builder-summary";
import type { BuilderState, ScenarioBlock } from "./scenarioBuilder";
import { SITE_LIMIT_ACTION } from "./siteLimitConstants";

const BASE_STATE: BuilderState = {
  name: "Test",
  description: "",
  vcnCount: 1,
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
  nominalVoltageV: null,
  cbidPrefix: "VCN-BENCH",
  cbidOverrides: {},
};

function block(overrides: Partial<ScenarioBlock>): ScenarioBlock {
  return {
    id: overrides.id ?? "b1",
    action: overrides.action ?? "control.session.start",
    target: overrides.target ?? "vcn_0",
    rowId: overrides.rowId ?? "vcn_0",
    span: overrides.span ?? { start: 0, end: 1000 },
    params: overrides.params ?? {},
    label: overrides.label ?? "block",
    ...overrides,
  };
}

describe("summarizeBuilderKpis", () => {
  it("derives vcnCount, length-from-blocks and peak when durationMs is null", () => {
    const state: BuilderState = {
      ...BASE_STATE,
      vcnCount: 30,
      durationMs: null,
      blocks: [block({ span: { start: 0, end: 602_000 } })],
    };
    const result = summarizeBuilderKpis(state, [{ t: 0, kw: 330 }, { t: 1000, kw: 100 }]);
    expect(result).toEqual({
      vcnCount: 30,
      lengthS: 602,
      peakKw: 330,
      siteLimit: { kind: "none" },
      envelope: null,
    });
  });

  it("durationMs wins over the latest block end", () => {
    const state: BuilderState = {
      ...BASE_STATE,
      durationMs: 900_000,
      blocks: [block({ span: { start: 0, end: 602_000 } })],
    };
    const result = summarizeBuilderKpis(state, []);
    expect(result.lengthS).toBe(900);
  });

  it("lengthS is null with no duration and no blocks", () => {
    const result = summarizeBuilderKpis(BASE_STATE, []);
    expect(result.lengthS).toBeNull();
  });

  it("peakKw is null with empty buckets", () => {
    const result = summarizeBuilderKpis(BASE_STATE, []);
    expect(result.peakKw).toBeNull();
  });

  it("two site-limit blocks report the lowest step and a step count", () => {
    const state: BuilderState = {
      ...BASE_STATE,
      blocks: [
        block({ id: "sl1", action: SITE_LIMIT_ACTION, params: { kw: 165 } }),
        block({ id: "sl2", action: SITE_LIMIT_ACTION, params: { kw: 120 } }),
      ],
    };
    const result = summarizeBuilderKpis(state, []);
    expect(result.siteLimit).toEqual({ kind: "schedule", minKw: 120, steps: 2 });
  });

  it("no site-limit blocks but a fixed siteCapKw reports a fixed limit", () => {
    const state: BuilderState = { ...BASE_STATE, siteCapKw: 200 };
    const result = summarizeBuilderKpis(state, []);
    expect(result.siteLimit).toEqual({ kind: "fixed", kw: 200 });
  });

  it("neither site-limit blocks nor siteCapKw reports none", () => {
    const result = summarizeBuilderKpis(BASE_STATE, []);
    expect(result.siteLimit).toEqual({ kind: "none" });
  });

  it("SB2/SB102: a control.envelope block reports its max_kw cap and time window", () => {
    const state: BuilderState = {
      ...BASE_STATE,
      blocks: [
        block({
          id: "env1",
          action: "control.envelope",
          span: { start: 180_000, end: 360_000 },
          params: { max_kw: 165, min_kw: 0 },
        }),
      ],
    };
    const result = summarizeBuilderKpis(state, []);
    expect(result.envelope).toEqual({ limitKw: 165, startMs: 180_000, endMs: 360_000 });
  });

  it("no control.envelope block reports null", () => {
    const result = summarizeBuilderKpis(BASE_STATE, []);
    expect(result.envelope).toBeNull();
  });

  it("a control.envelope block missing max_kw reports null rather than NaN", () => {
    const state: BuilderState = {
      ...BASE_STATE,
      blocks: [block({ id: "env1", action: "control.envelope", params: { min_kw: 0 } })],
    };
    const result = summarizeBuilderKpis(state, []);
    expect(result.envelope).toBeNull();
  });
});
