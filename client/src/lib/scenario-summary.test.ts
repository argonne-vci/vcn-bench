// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * scenario-summary.test.ts — Phase 50 Plan 02 Task 1 (SCEN-01 / SCENDET-03 / D-03).
 *
 * Tests summarizeScenario / readDeclaredCsmsUrl — the single per-scenario
 * derived-numbers helper shared by template cards, My-scenarios rows, and
 * Scenario Detail. Exercises:
 *   Test 1 — happy path: 3 VCNs, sessions spanning 0-180s, no explicit duration
 *   Test 2 — lengthS prefers durationMs when set
 *   Test 3 — limitSteps from control.site_limit (site_limit_schedule) blocks
 *   Test 4 — limitSteps from model.site_cap_kw when no schedule
 *   Test 5 — limitSteps [] when neither is present
 *   Test 6 — declaredCsmsUrl from adapter.options.csms_url
 *   Test 7 — declaredCsmsUrl null when no adapter block (not the builder default)
 *   Test 8 — unparseable YAML -> null
 *   Test 9 — peakKw null when there are no sessions
 */
import { describe, it, expect } from "vitest";
import { summarizeScenario, readDeclaredCsmsUrl } from "./scenario-summary.js";
import { makeDefaultEvModelConfig, type ModelEntry } from "./evModels.js";

const modelsMap = new Map<string, ModelEntry>([
  [
    "Chevy_Bolt_2017",
    {
      name: "Chevy_Bolt_2017",
      displayName: "Chevy Bolt 2017",
      capacityKwh: 60,
      maxChargeA: 32,
      maxPowerKw: 7.7,
      rampRateUpAPerS: 5,
      rampRateDownAPerS: 5,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.5,
      latencyDownS: 0.5,
    },
  ],
]);

const cfg = makeDefaultEvModelConfig();

function baseYaml(extra = ""): string {
  return `
name: Test Scenario
version: "1.0"
vcn_cohort:
  count: 3
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
    duration_ms: 180000
  - offset_ms: 0
    action: control.session.start
    target: vcn_1
    duration_ms: 120000
  - offset_ms: 0
    action: control.session.start
    target: vcn_2
    duration_ms: 60000
${extra}
`;
}

describe("summarizeScenario", () => {
  it("Test 1: 3 VCNs, sessions spanning 0-180s -> vcnCount 3, lengthS 180, non-empty buckets, peakKw > 0", () => {
    const summary = summarizeScenario(baseYaml(), cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.vcnCount).toBe(3);
    expect(summary!.lengthS).toBe(180);
    expect(summary!.buckets.length).toBeGreaterThan(0);
    expect(summary!.peakKw).not.toBeNull();
    expect(summary!.peakKw!).toBeGreaterThan(0);
    const maxBucketKw = summary!.buckets.reduce((m, b) => Math.max(m, b.kw), 0);
    expect(summary!.peakKw).toBe(maxBucketKw);
  });

  it("Test 2: lengthS prefers an explicit time.duration_ms over the max departure", () => {
    const yaml = baseYaml("time:\n  duration_ms: 300000\n");
    const summary = summarizeScenario(yaml, cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.lengthS).toBe(300);
  });

  it("Test 3: limitSteps from control.site_limit (site_limit_schedule) blocks at 0s/100kW and 60s/50kW", () => {
    const yaml = baseYaml("site_limit_schedule:\n  - offset_s: 0\n    kw: 100\n  - offset_s: 60\n    kw: 50\n");
    const summary = summarizeScenario(yaml, cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.limitSteps).toEqual([
      { offsetS: 0, kw: 100 },
      { offsetS: 60, kw: 50 },
    ]);
  });

  it("Test 4: limitSteps [{offsetS:0,kw:75}] when only model.site_cap_kw is set", () => {
    const yaml = baseYaml("model:\n  site_cap_kw: 75\n");
    const summary = summarizeScenario(yaml, cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.limitSteps).toEqual([{ offsetS: 0, kw: 75 }]);
  });

  it("Test 5: limitSteps [] when neither a schedule nor a static site cap is present", () => {
    const summary = summarizeScenario(baseYaml(), cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.limitSteps).toEqual([]);
  });

  it("Test 6: declaredCsmsUrl reads adapter.options.csms_url", () => {
    const yaml = baseYaml("adapter:\n  type: ocpp16j\n  options:\n    csms_url: ws://10.0.0.5:9000/ocpp\n");
    const summary = summarizeScenario(yaml, cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.declaredCsmsUrl).toBe("ws://10.0.0.5:9000/ocpp");
  });

  it("Test 7: declaredCsmsUrl is null when the YAML has no adapter block (NOT the builder's ws://localhost:9000 default)", () => {
    const summary = summarizeScenario(baseYaml(), cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.declaredCsmsUrl).toBeNull();
  });

  it("Test 8: unparseable YAML returns null", () => {
    const summary = summarizeScenario("{ this is: not: valid: yaml: [", cfg, modelsMap);
    expect(summary).toBeNull();
  });

  it("Test 9: peakKw is null when the scenario has no sessions", () => {
    const yaml = `
name: Empty Scenario
version: "1.0"
vcn_cohort:
  count: 2
timeline: []
`;
    const summary = summarizeScenario(yaml, cfg, modelsMap);
    expect(summary).not.toBeNull();
    expect(summary!.vcnCount).toBe(2);
    expect(summary!.peakKw).toBeNull();
    expect(summary!.buckets).toEqual([]);
  });
});

describe("readDeclaredCsmsUrl", () => {
  it("Test 1: returns the declared csms_url string", () => {
    const yaml = "adapter:\n  options:\n    csms_url: ws://example.test:9000\n";
    expect(readDeclaredCsmsUrl(yaml)).toBe("ws://example.test:9000");
  });

  it("Test 2: returns null when there is no adapter block", () => {
    expect(readDeclaredCsmsUrl("name: No Adapter\n")).toBeNull();
  });

  it("Test 3: returns null when csms_url is not a non-empty string", () => {
    expect(readDeclaredCsmsUrl("adapter:\n  options:\n    csms_url: 5\n")).toBeNull();
    expect(readDeclaredCsmsUrl("adapter:\n  options:\n    csms_url: ''\n")).toBeNull();
  });

  it("Test 4: returns null on unparseable YAML", () => {
    expect(readDeclaredCsmsUrl("{ not: valid: [")).toBeNull();
  });
});
