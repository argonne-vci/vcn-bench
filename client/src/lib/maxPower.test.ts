// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for computeMaxPowerKwPerVcn — pure function that derives per-VCN
 * max kW from an EvModelConfig + a /api/models lookup map.
 *
 * Covers WARNING-2 (HARD-06 / HARD-07): the disaggregation panel ceiling must
 * reflect real EV physics, not a 50 kW placeholder.
 */
import { describe, it, expect } from "vitest";
import type { ModelEntry, EvModelConfig } from "./evModels.js";
import { computeMaxPowerKwPerVcn, DEFAULT_MAX_POWER_KW } from "./maxPower.js";

function mkModel(_name: string, maxPowerKw: number): ModelEntry {
  return { maxPowerKw } as ModelEntry;
}

const TESLA_KW = 250;
const BOLT_KW = 7.7;
const RIVIAN_KW = 11.5;

const modelsMap = new Map<string, ModelEntry>([
  ["Tesla_Cybertruck_2024", mkModel("Tesla_Cybertruck_2024", TESLA_KW)],
  ["Chevy_Bolt_2017", mkModel("Chevy_Bolt_2017", BOLT_KW)],
  ["Rivian_R1T_2022", mkModel("Rivian_R1T_2022", RIVIAN_KW)],
]);

describe("DEFAULT_MAX_POWER_KW", () => {
  it("is 50", () => {
    expect(DEFAULT_MAX_POWER_KW).toBe(50);
  });
});

describe("computeMaxPowerKwPerVcn", () => {
  it("returns DEFAULT_MAX_POWER_KW for every VCN when evModelConfig is null", () => {
    expect(computeMaxPowerKwPerVcn(null, 5, new Map())).toEqual([50, 50, 50, 50, 50]);
  });

  it("returns DEFAULT_MAX_POWER_KW for every VCN when evModelConfig is undefined (defensive)", () => {
    expect(computeMaxPowerKwPerVcn(undefined, 3, modelsMap)).toEqual([50, 50, 50]);
  });

  it("uses the default model maxPowerKw for every VCN when no overrides", () => {
    const cfg: EvModelConfig = {
      default: "Tesla_Cybertruck_2024",
      overrides: {},
      seed: null,
      pool: null,
    };
    expect(computeMaxPowerKwPerVcn(cfg, 4, modelsMap)).toEqual([
      TESLA_KW,
      TESLA_KW,
      TESLA_KW,
      TESLA_KW,
    ]);
  });

  it("uses per-VCN overrides where present and falls back to default elsewhere", () => {
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: { "1": "Rivian_R1T_2022" },
      seed: null,
      pool: null,
    };
    expect(computeMaxPowerKwPerVcn(cfg, 3, modelsMap)).toEqual([
      BOLT_KW,
      RIVIAN_KW,
      BOLT_KW,
    ]);
  });

  it("falls back to DEFAULT_MAX_POWER_KW when override model is unknown (does not throw)", () => {
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: { "0": "Made_Up_Model_2099" },
      seed: null,
      pool: null,
    };
    expect(() => computeMaxPowerKwPerVcn(cfg, 2, modelsMap)).not.toThrow();
    expect(computeMaxPowerKwPerVcn(cfg, 2, modelsMap)).toEqual([
      DEFAULT_MAX_POWER_KW,
      BOLT_KW,
    ]);
  });

  it("returns an empty array when vcnCount is 0", () => {
    expect(computeMaxPowerKwPerVcn(null, 0, new Map())).toEqual([]);
    const cfg: EvModelConfig = {
      default: "Tesla_Cybertruck_2024",
      overrides: {},
      seed: null,
      pool: null,
    };
    expect(computeMaxPowerKwPerVcn(cfg, 0, modelsMap)).toEqual([]);
  });

  it("also falls back when the default model is unknown to the modelsMap", () => {
    const cfg: EvModelConfig = {
      default: "Mystery_Brand_2026",
      overrides: {},
      seed: null,
      pool: null,
    };
    expect(computeMaxPowerKwPerVcn(cfg, 2, modelsMap)).toEqual([
      DEFAULT_MAX_POWER_KW,
      DEFAULT_MAX_POWER_KW,
    ]);
  });
});
