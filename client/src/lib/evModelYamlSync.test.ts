// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for evModelYamlSync.ts
 *
 * Tests for syncEvModelConfigToYaml (D-03, D-04, D-05) and resolvePerVcnModel.
 * Pure function suite — no jsdom needed.
 */

import { describe, it, expect } from "vitest";
import {
  syncEvModelConfigToYaml,
  resolvePerVcnModel,
} from "./evModelYamlSync.js";
import {
  type EvModelConfig,
  randomizeModels,
} from "./evModels.js";
import { parse as yamlParse } from "yaml";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeCfg(overrides: Partial<EvModelConfig> = {}): EvModelConfig {
  return { default: "Chevy_Bolt_2017", overrides: {}, seed: null, pool: null, ...overrides };
}

const GENERATOR_YAML_STAGGERED = `
name: test
version: "1.0.0"
vcn_cohort:
  count: 4
generators:
  - type: staggered_enroll_then_session
    session_duration_ms: 600000
    enroll_window_ms: [0, 1000]
    ev_model: random
`.trim();

const GENERATOR_YAML_CHARGE_PROFILE = `
name: test
version: "1.0.0"
vcn_cohort:
  count: 4
generators:
  - type: ev_charge_profile
    session_duration_ms: 600000
    sample_interval_ms: 60000
    ev_model: random
`.trim();

const GENERATOR_YAML_MIXED = `
name: test
version: "1.0.0"
vcn_cohort:
  count: 4
generators:
  - type: program_enroll_all
    at_ms: 0
  - type: staggered_control_sessions
    start_window_ms: [0, 1000]
    stop_window_ms: [600000, 600000]
  - type: ev_charge_profile
    session_duration_ms: 600000
    sample_interval_ms: 60000
    ev_model: random
  - type: staggered_enroll_then_session
    session_duration_ms: 600000
    enroll_window_ms: [0, 1000]
    ev_model: random
  - type: program_unenroll_all
    at_ms: 600000
  - type: setpoint_sequence
    setpoints:
      - at_ms: 0
        setpoint_kw: 7.68
  - type: staggered_enroll_all
    enroll_window_ms: [0, 1000]
`.trim();

const NON_GENERATOR_YAML = `
name: test
version: "1.0.0"
vcn_cohort:
  count: 4
timeline:
  - offset_ms: 0
    action: program.enroll
    target: all
`.trim();

// ─── describe('syncEvModelConfigToYaml') ─────────────────────────────────────

describe("syncEvModelConfigToYaml", () => {
  it("writes cfg.default into ev_model on staggered_enroll_then_session block", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017" });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(block.ev_model).toBe("Chevy_Bolt_2017");
    expect(output).not.toContain("ev_model: random");
  });

  it("writes cfg.default into ev_model on ev_charge_profile block", () => {
    const cfg = makeCfg({ default: "Volkswagen_ID4_2023" });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_CHARGE_PROFILE, cfg, 4);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "ev_charge_profile"
    );
    expect(block.ev_model).toBe("Volkswagen_ID4_2023");
  });

  it("emits ev_model_overrides map when overrides differ from default (manual assignment case)", () => {
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      overrides: { "1": "Volkswagen_ID4_2023" },
    });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(block.ev_model_overrides).toBeDefined();
    expect(block.ev_model_overrides.vcn_1).toBe("Volkswagen_ID4_2023");
  });

  it("omits ev_model_overrides when all VCNs resolve to default", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017" });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(block.ev_model_overrides).toBeUndefined();
    expect(output).not.toContain("ev_model_overrides");
  });

  it("resolves seed+pool randomization to concrete model names — token 'random' never appears in output", () => {
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      seed: 42,
      pool: ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"],
    });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    expect(output).not.toContain("'random'");
    expect(output).not.toContain(": random");
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(block.ev_model).toBe("Chevy_Bolt_2017");
    // All override values must be in the pool
    if (block.ev_model_overrides) {
      for (const val of Object.values(block.ev_model_overrides)) {
        expect(["Chevy_Bolt_2017", "Volkswagen_ID4_2023"]).toContain(val);
      }
    }
  });

  it("randomization output matches randomizeModels(vcnCount, pool, seed) overrides exactly", () => {
    const pool = ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"];
    const seed = 42;
    const vcnCount = 4;
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      seed,
      pool,
    });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, vcnCount);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );

    const { overrides: expectedOverrides } = randomizeModels(vcnCount, pool, seed);
    // For each VCN index, the resolved model should match randomizeModels
    for (let i = 0; i < vcnCount; i++) {
      const expected = expectedOverrides[String(i)];
      const actual = (block.ev_model_overrides && block.ev_model_overrides[`vcn_${i}`])
        ? block.ev_model_overrides[`vcn_${i}`]
        : block.ev_model;
      expect(actual).toBe(expected);
    }
  });

  it("manual override beats randomization for the same vcn_index", () => {
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      seed: 42,
      pool: ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"],
      overrides: { "0": "Honda_Prologue_2024" },
    });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    const parsed = yamlParse(output);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    // vcn_0 must be Honda_Prologue_2024 regardless of randomize result
    const vcn0 = (block.ev_model_overrides && block.ev_model_overrides["vcn_0"])
      ? block.ev_model_overrides["vcn_0"]
      : block.ev_model;
    expect(vcn0).toBe("Honda_Prologue_2024");
  });

  it("leaves unsupported generator types untouched", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017" });
    const output = syncEvModelConfigToYaml(GENERATOR_YAML_MIXED, cfg, 4);
    const parsed = yamlParse(output);

    // These types should NOT have ev_model added
    const unsupported = parsed.generators.filter(
      (g: any) =>
        !["staggered_enroll_then_session", "ev_charge_profile"].includes(g.type)
    );
    for (const block of unsupported) {
      expect(block.ev_model).toBeUndefined();
    }

    // Supported types should be updated
    const staggered = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(staggered.ev_model).toBe("Chevy_Bolt_2017");
    const chargeProfile = parsed.generators.find(
      (g: any) => g.type === "ev_charge_profile"
    );
    expect(chargeProfile.ev_model).toBe("Chevy_Bolt_2017");
  });

  it("returns input unchanged when YAML has no generators key", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017" });
    const output = syncEvModelConfigToYaml(NON_GENERATOR_YAML, cfg, 4);
    const parsed = yamlParse(output);
    expect(parsed.generators).toBeUndefined();
    // Must not throw and must preserve the timeline
    expect(parsed.timeline).toBeDefined();
  });

  it("returns input unchanged when YAML parses to null / non-object", () => {
    const cfg = makeCfg();
    expect(() => syncEvModelConfigToYaml("", cfg, 4)).not.toThrow();
    expect(() => syncEvModelConfigToYaml("null", cfg, 4)).not.toThrow();
    expect(() => syncEvModelConfigToYaml("42", cfg, 4)).not.toThrow();
  });

  it("output is deterministic — two calls with identical inputs return identical strings", () => {
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      seed: 99,
      pool: ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"],
    });
    const out1 = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    const out2 = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    expect(out1).toBe(out2);
  });

  it("empty pool with non-null seed falls through to cfg.default without throwing", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017", seed: 42, pool: [] });
    let output: string;
    expect(() => {
      output = syncEvModelConfigToYaml(GENERATOR_YAML_STAGGERED, cfg, 4);
    }).not.toThrow();
    const parsed = yamlParse(output!);
    const block = parsed.generators.find(
      (g: any) => g.type === "staggered_enroll_then_session"
    );
    expect(block.ev_model).toBe("Chevy_Bolt_2017");
    expect(block.ev_model_overrides).toBeUndefined();
  });
});

// ─── describe('resolvePerVcnModel') ──────────────────────────────────────────

describe("resolvePerVcnModel", () => {
  it("returns cfg.default when no overrides and no seed/pool", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017" });
    expect(resolvePerVcnModel(cfg, 0, 4)).toBe("Chevy_Bolt_2017");
    expect(resolvePerVcnModel(cfg, 3, 4)).toBe("Chevy_Bolt_2017");
  });

  it("returns manual override when present in cfg.overrides", () => {
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      overrides: { "2": "Volkswagen_ID4_2023" },
    });
    expect(resolvePerVcnModel(cfg, 2, 4)).toBe("Volkswagen_ID4_2023");
    expect(resolvePerVcnModel(cfg, 0, 4)).toBe("Chevy_Bolt_2017"); // fallback
  });

  it("returns randomized model when seed+pool set and no manual override", () => {
    const pool = ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"];
    const seed = 42;
    const cfg = makeCfg({ default: "Chevy_Bolt_2017", seed, pool });
    // Should match randomizeModels output
    const { overrides } = randomizeModels(4, pool, seed);
    for (let i = 0; i < 4; i++) {
      expect(resolvePerVcnModel(cfg, i, 4)).toBe(overrides[String(i)]);
    }
  });

  it("manual override beats randomization for same vcn_index", () => {
    const pool = ["Chevy_Bolt_2017", "Volkswagen_ID4_2023"];
    const seed = 42;
    const cfg = makeCfg({
      default: "Chevy_Bolt_2017",
      seed,
      pool,
      overrides: { "1": "Honda_Prologue_2024" },
    });
    expect(resolvePerVcnModel(cfg, 1, 4)).toBe("Honda_Prologue_2024");
  });

  it("empty pool falls through to cfg.default", () => {
    const cfg = makeCfg({ default: "Chevy_Bolt_2017", seed: 42, pool: [] });
    expect(resolvePerVcnModel(cfg, 0, 4)).toBe("Chevy_Bolt_2017");
  });
});
