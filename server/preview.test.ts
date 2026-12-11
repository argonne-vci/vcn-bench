// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import YAML from "yaml";
import { runPreview, VOLTAGE_V, resolvePreviewVoltage } from "./preview.js";
import { MemStorage } from "./storage.js";
import { seedTemplates, TEMPLATES } from "./seed-templates.js";
// @ts-expect-error - JS module without .d.ts
import { validateScenario } from "../scenario/validator.js";

// Minimal scenario helpers
function makeScenario(vcnCount: number, timeline: object[]) {
  return {
    vcn_cohort: { count: vcnCount },
    timeline,
  };
}

describe("runPreview", () => {
  it("returns points array with power ramping to ~10kW for 1 VCN, 1 setpoint at 10kW for 30s", () => {
    const scenario = makeScenario(1, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "control.setpoint", at_ms: 2000, target: "all", params: { setpoint_kw: 10 } },
      { type: "session.stop", at_ms: 30000, target: "all" },
    ]);

    const points = runPreview(scenario, {});

    // Should have points
    expect(points.length).toBeGreaterThan(0);

    // Power value partway through should be near 10kW (after ramp-up)
    // Find the point closest to t=15000ms (mid-session, well past ramp-up)
    const midPoint = points.reduce((best, p) =>
      Math.abs(p.t - 15000) < Math.abs(best.t - 15000) ? p : best,
    );
    expect(midPoint.kw).toBeGreaterThan(5);

    // Points should have t and kw fields
    expect(points[0]).toHaveProperty("t");
    expect(points[0]).toHaveProperty("kw");

    // t should be in milliseconds and increasing
    expect(points[0].t).toBeGreaterThanOrEqual(0);
    if (points.length > 1) {
      expect(points[1].t).toBeGreaterThan(points[0].t);
    }
  });

  it("returns aggregate (sum) power for 2 VCNs", () => {
    const scenario = makeScenario(2, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "control.setpoint", at_ms: 0, target: "all", params: { setpoint_kw: 10 } },
      { type: "session.stop", at_ms: 30000, target: "all" },
    ]);

    const scenario1 = makeScenario(1, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "control.setpoint", at_ms: 0, target: "all", params: { setpoint_kw: 10 } },
      { type: "session.stop", at_ms: 30000, target: "all" },
    ]);

    const points2 = runPreview(scenario, {});
    const points1 = runPreview(scenario1, {});

    // 2 VCNs should produce roughly twice the peak power of 1 VCN
    const peakPower2 = Math.max(...points2.map((p) => p.kw));
    const peakPower1 = Math.max(...points1.map((p) => p.kw));

    expect(peakPower2).toBeGreaterThan(peakPower1 * 1.5);
  });

  it("caps output at 500 points max", () => {
    // 300s scenario with fine resolution would produce many points; cap at 500
    const scenario = makeScenario(1, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "control.setpoint", at_ms: 0, target: "all", params: { setpoint_kw: 10 } },
      { type: "session.stop", at_ms: 300000, target: "all" },
    ]);

    const points = runPreview(scenario, {});
    expect(points.length).toBeLessThanOrEqual(500);
  });

  it("returns empty points array for empty timeline", () => {
    const scenario = makeScenario(1, []);
    const points = runPreview(scenario, {});
    expect(points).toEqual([]);
  });

  it("throws error when vcnCount > 20", () => {
    const scenario = makeScenario(21, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "session.stop", at_ms: 30000, target: "all" },
    ]);

    expect(() => runPreview(scenario, {})).toThrow(/20/);
  });

  it("throws error when total duration exceeds 24h cap", () => {
    const overCapMs = 24 * 3600 * 1000 + 1000; // 24h + 1s
    const scenario = makeScenario(1, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "session.stop", at_ms: overCapMs, target: "all" },
    ]);

    expect(() => runPreview(scenario, {})).toThrow(/duration/);
  });

  it("returns bounded point count for multi-hour scenarios", () => {
    const scenario = makeScenario(1, [
      { type: "session.start", at_ms: 0, target: "all" },
      { type: "control.setpoint", at_ms: 1000, target: "all", params: { kw: 7 } },
      { type: "session.stop", at_ms: 3 * 3600 * 1000, target: "all" }, // 3h
    ]);
    const points = runPreview(scenario, {});
    expect(points.length).toBeGreaterThan(50);
    expect(points.length).toBeLessThanOrEqual(500);
  });

  it("falls back to 240 V NA split-phase, matching bridge.ts (CR-04)", () => {
    // Project policy: "Voltage default is 240 V split-phase NA, not 230 V EU —
    // A→kW conversions must default to 240 V; treat 230 V literals as regressions.
    // Worked example: 16 A → 3.84 kW (was 3.68 at 230 V)."
    // This assertion fails if VOLTAGE_V reverts to 230.
    expect(VOLTAGE_V).toBe(240); // CR-04: must match bridge.ts voltage_v: 240
  });
});

// ---------------------------------------------------------------------------
// Voltage is a per-run property, not a constant
// ---------------------------------------------------------------------------

describe("preview honours the scenario's voltage", () => {
  /** A scenario that ramps one VCN and holds, at a given nominal voltage. */
  function scenarioAt(voltage: number | undefined) {
    return {
      ...(voltage === undefined ? {} : { model: { nominal_voltage_v: voltage } }),
      vcn_cohort: { count: 1 },
      timeline: [
        { type: "session.start", at_ms: 0, target: "all" },
        { type: "control.setpoint", at_ms: 1000, target: "all", params: { setpoint_kw: 50 } },
        { type: "session.stop", at_ms: 20000, target: "all" },
      ],
    };
  }

  /** Power partway through the ramp, where the voltage still shows. */
  function rampKw(scenario: object) {
    const pts = runPreview(scenario, {});
    return pts.reduce((b, p) => (Math.abs(p.t - 2000) < Math.abs(b.t - 2000) ? p : b)).kw;
  }

  it("resolvePreviewVoltage reads model.nominal_voltage_v", () => {
    expect(resolvePreviewVoltage({ model: { nominal_voltage_v: 208 } })).toBe(208);
    expect(resolvePreviewVoltage({ model: { nominal_voltage_v: 480 } })).toBe(480);
  });

  it("falls back on a missing, invalid or half-typed voltage rather than throwing", () => {
    // The bridge THROWS on these because a real run must not produce evidence at
    // a voltage nobody chose. A preview is a sketch drawn while the user types.
    expect(resolvePreviewVoltage({})).toBe(240);
    expect(resolvePreviewVoltage({ model: {} })).toBe(240);
    expect(resolvePreviewVoltage({ model: { nominal_voltage_v: 230 } })).toBe(240); // EU, rejected
    expect(resolvePreviewVoltage({ model: { nominal_voltage_v: 2 } })).toBe(240);   // mid-typing
    expect(resolvePreviewVoltage(null)).toBe(240);
  });

  it("the drawn curve actually changes with the dropdown", () => {
    // The regression: until 2026-09-15 the preview ignored the scenario and
    // always simulated at 240 V, so these three were identical and a user who
    // picked 480 V saw a 240 V curve next to their run.
    const at208 = rampKw(scenarioAt(208));
    const at240 = rampKw(scenarioAt(240));
    const at480 = rampKw(scenarioAt(480));

    expect(at208).toBeLessThan(at240);
    expect(at240).toBeLessThan(at480);
  });

  it("ramp power scales with voltage — 480 V ramps about twice as fast as 240 V", () => {
    // ramp_rate is amps/second, so kW/s is proportional to volts.
    const at240 = rampKw(scenarioAt(240));
    const at480 = rampKw(scenarioAt(480));
    expect(at480 / at240).toBeCloseTo(2, 1);
  });

  it("a scenario with no voltage draws the same curve as one declaring 240", () => {
    expect(rampKw(scenarioAt(undefined))).toBeCloseTo(rampKw(scenarioAt(240)), 6);
  });
});

describe("seedTemplates", () => {
  // Counts and names are derived from TEMPLATES, never restated. This suite owns
  // "seedTemplates writes what TEMPLATES holds, exactly once"; the CONTENT of
  // TEMPLATES is locked by server/seed-templates.test.ts. Restating the set in
  // three test files is what made the v1.6 cull touch five of them.
  it("creates one is_template row per TEMPLATES entry, with distinct names", async () => {
    const memStorage = new MemStorage();

    // Create a dummy org and user to satisfy FK requirements
    const org = await memStorage.createOrganization({ name: "Test Org" });
    const user = await memStorage.createUser({
      username: "testuser",
      password: "password",
      orgId: org.id,
    });

    await seedTemplates(memStorage, org.id, user.id);

    const result = await memStorage.listScenarios({ isTemplate: true });
    expect(result.total).toBe(TEMPLATES.length);

    const names = result.scenarios.map((s) => s.name);
    expect(new Set(names).size).toBe(TEMPLATES.length);
    expect(names.sort()).toEqual(TEMPLATES.map((t) => t.name).sort());

    // All should be templates
    for (const scenario of result.scenarios) {
      expect(scenario.isTemplate).toBe(true);
    }
  });

  it("is idempotent — calling twice does not create duplicates", async () => {
    const memStorage = new MemStorage();

    const org = await memStorage.createOrganization({ name: "Test Org" });
    const user = await memStorage.createUser({
      username: "testuser",
      password: "password",
      orgId: org.id,
    });

    await seedTemplates(memStorage, org.id, user.id);
    await seedTemplates(memStorage, org.id, user.id);

    const result = await memStorage.listScenarios({ isTemplate: true });
    expect(result.total).toBe(TEMPLATES.length);
  });

  it("every seeded template passes validateScenario (canonical schema)", async () => {
    const memStorage = new MemStorage();
    const org = await memStorage.createOrganization({ name: "Test Org" });
    const user = await memStorage.createUser({
      username: "testuser",
      password: "password",
      orgId: org.id,
    });

    await seedTemplates(memStorage, org.id, user.id);
    const result = await memStorage.listScenarios({ isTemplate: true });
    expect(result.scenarios.length).toBe(TEMPLATES.length);

    for (const scenario of result.scenarios) {
      const parsed = YAML.parse(scenario.yamlContent);
      const { valid, errors } = validateScenario(parsed);
      expect(
        valid,
        `template "${scenario.name}" failed validation: ${JSON.stringify(errors)}`,
      ).toBe(true);
      expect(errors).toEqual([]);
    }
  });
});

// ─── F028: characterization + bounds ─────────────────────────────────────────

/**
 * Golden fixture captured from the PRE-optimization `runPreview` (2026-09-08,
 * commit 3b829b6) and committed unchanged. The F028 fix hoists target
 * resolution out of the hot loop, which must not move a single kW. Nine cases
 * cover every branch of `resolveTargets` (all / numeric / array /
 * out-of-range / unknown string), sticky vs span-scoped setpoints, overlapping
 * spans, restart-after-partial-stop, the client `action`/`offset_ms` wire
 * format, unsorted input, and a 2-hour scenario that lands on a coarse
 * `deltaS`. Regenerate ONLY if the physics is deliberately changed.
 */
describe("runPreview — golden characterization (F028)", () => {
  const golden = JSON.parse(
    readFileSync(new URL("./__fixtures__/preview-golden.json", import.meta.url), "utf8"),
  ) as Record<string, { scenario: unknown; points: Array<{ t: number; kw: number }> }>;

  it("covers nine distinct scenario shapes", () => {
    expect(Object.keys(golden).length).toBe(9);
  });

  for (const [name, entry] of Object.entries(golden)) {
    it(`reproduces the recorded output for '${name}'`, () => {
      expect(runPreview(entry.scenario, {})).toEqual(entry.points);
    });
  }
});

describe("runPreview — timeline bounds (F028)", () => {
  /** n events all at at_ms 0, so the `at_ms > timeMs` break never trims a scan. */
  function worstCase(n: number) {
    const timeline: object[] = [{ type: "session.start", at_ms: 0, target: "all" }];
    for (let i = 1; i < n; i++) {
      timeline.push({ type: "control.setpoint", at_ms: 0, target: "all", params: { kw: 7 } });
    }
    timeline.push({ type: "session.stop", at_ms: 200_000, target: "all" });
    return makeScenario(20, timeline);
  }

  it("rejects a timeline past the event cap", () => {
    expect(() => runPreview(worstCase(2500), {})).toThrow(/at most 2000 timeline events/);
  });

  it("accepts a timeline at the cap", () => {
    expect(() => runPreview(worstCase(1998), {})).not.toThrow();
  });

  it("completes the worst permitted request in well under a second", () => {
    // Pre-fix this same shape took ~145 s at 2,000 events and ~16.8 s at 250,
    // blocking the event loop — the 2 s broadcast tick and any in-flight run
    // with it. resolveTargets allocated a fresh 20-element array per event,
    // per VCN, per step; buildTargetMask does that work once.
    //
    // Threshold must catch a return to O(steps x vcns x events) allocation, NOT
    // police machine jitter. It was 3 s against a ~0.46 s dev-laptop measurement.
    // Raised to 20 s on 2026-09-15: this test runs inside the full suite with
    // `pool: 'forks'`, so it competes for CPU with every other file, and under
    // that contention the same work measures ~3.4 s here — it had started
    // failing every full-suite run while passing in isolation. Confirmed
    // pre-existing by stashing an unrelated change and re-running: 3360 ms on
    // untouched code.
    //
    // 20 s keeps the guard meaningful. The regression this exists to catch took
    // ~145 s, so it still misses by 7x; a contended runner at 6x today's time
    // still passes. Tightening it back only buys flakes.
    const t0 = performance.now();
    runPreview(worstCase(1998), {});
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 200000);

  it("still previews an empty timeline as empty", () => {
    expect(runPreview(makeScenario(2, []), {})).toEqual([]);
  });
});
