// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { parseEvents, computeScorecardSync, streamScore , resolveSiteCapKw, malformedLinesWarning } from './score.js';
import { percentile } from './types.js';
import type { SiteLimitSchedule } from '../shared/schema.js';

describe('parseEvents', () => {
  it('correctly parses a multi-line JSONL file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-test-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    const eventsPath = join(telDir, 'events.jsonl');

    const event1 = { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} };
    const event2 = { event_type: 'vcn.state_transition', vcn_id: 'vcn_001', ts: { logical_s: 1 }, payload: { from: 'idle', to: 'connected' } };
    const event3 = { event_type: 'runtime.run_completed', ts: { logical_s: 60 }, payload: { vcn_count: 1 } };

    writeFileSync(eventsPath, [event1, event2, event3].map(e => JSON.stringify(e)).join('\n') + '\n');

    const events = parseEvents(eventsPath);

    expect(events).toHaveLength(3);
    expect(events[0].event_type).toBe('runtime.run_started');
    expect(events[1].event_type).toBe('vcn.state_transition');
    expect(events[1].vcn_id).toBe('vcn_001');
    expect(events[2].event_type).toBe('runtime.run_completed');
    expect((events[2].payload as { vcn_count: number }).vcn_count).toBe(1);

    rmSync(dir, { recursive: true, force: true });
  });

  // F082 — a truncated or interleaved events.jsonl used to score as a clean run.
  it('counts malformed lines into the stats out-param', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-test-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    const eventsPath = join(telDir, 'events.jsonl');

    const good = JSON.stringify({ event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} });
    // Two bad lines: one mid-file, one unterminated at EOF (the truncation case).
    writeFileSync(eventsPath, `${good}\n{"event_type": "broke\n\n${good}\n{"truncated":`);

    const stats = { malformedLines: 0 };
    const events = parseEvents(eventsPath, stats);

    expect(events).toHaveLength(2);
    expect(stats.malformedLines).toBe(2);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe('computeScorecard', () => {
  it('returns all categories as n/a and overall n/a when events file is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-test-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(join(telDir, 'events.jsonl'), '');

    const result = computeScorecardSync('run-test-01', dir, {});

    expect(result.run_id).toBe('run-test-01');
    expect(result.schema_version).toBe('2.0');
    expect(result.overall).toBe('n/a');
    expect(result.categories.reliability.status).toBe('n/a');
    expect(result.categories.responsiveness.status).toBe('n/a');
    expect(result.categories.fleet_performance.status).toBe('n/a');
    expect(result.categories.energy.status).toBe('n/a');
    expect(result.categories.interoperability.status).toBe('n/a');
    expect(result.categories.platform_health.status).toBe('n/a');
    expect(result.critical_failures).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.summary['n/a']).toBe(6);
    expect(result.summary.total).toBe(6);

    rmSync(dir, { recursive: true, force: true });
  });

  // F082 — both scoring paths must surface discarded telemetry as a warning.
  it('warns about malformed telemetry lines on both the sync and streaming paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-test-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    const eventsPath = join(telDir, 'events.jsonl');

    const good = JSON.stringify({ event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} });
    writeFileSync(eventsPath, `${good}\n{"event_type": "broke\n${good}\n`);

    const sync = computeScorecardSync('run-f082-sync', dir, {});
    const streamed = await streamScore(eventsPath, 'run-f082-stream', dir, {});

    const expected = malformedLinesWarning(1);
    expect(sync.warnings).toContain(expected);
    expect(streamed.warnings).toContain(expected);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe('percentile', () => {
  it('returns correct p50, p95, and max for a known sorted array', () => {
    // 20 elements: 1..20
    const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];

    // p50: ceil(20 * 50 / 100) - 1 = ceil(10) - 1 = 9 → arr[9] = 10
    expect(percentile(arr, 50)).toBe(10);

    // p95: ceil(20 * 95 / 100) - 1 = ceil(19) - 1 = 18 → arr[18] = 19
    expect(percentile(arr, 95)).toBe(19);

    // p100 (max): ceil(20 * 100 / 100) - 1 = ceil(20) - 1 = 19 → arr[19] = 20
    expect(percentile(arr, 100)).toBe(20);
  });

  it('handles single-element array', () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 95)).toBe(42);
  });

  // F047 — this used to assert `toBe(0)`, pinning the defect in place. A p95 of
  // 0 ms from no data is indistinguishable from a genuinely excellent run, so on
  // a compliance artifact it reads as a fabricated PASS. See metrics/types.test.ts.
  it('throws on an empty array instead of returning a fabricated 0', () => {
    expect(() => percentile([], 50)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Phase 27 — baseline metric wiring
// Tests the 4 pure helpers + resolveBaselineInput orchestrator wired into
// both computeScorecardSync (sync path) and streamScore (streaming path).
// ---------------------------------------------------------------------------

/** Create a temp run directory with a telemetry/events.jsonl file. */
function makeRunDir(events: object[], scenarioYaml?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p27-'));
  const telDir = join(dir, 'telemetry');
  mkdirSync(telDir, { recursive: true });
  writeFileSync(join(telDir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  if (scenarioYaml !== undefined) {
    writeFileSync(join(dir, 'scenario.yaml'), scenarioYaml);
  }
  return dir;
}

/** Minimal session energy accumulator event (so energy category returns non-n/a). */
function mkEnergyAcc(vcnId: string, deliveredKwh: number, meteredKwh: number): object {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: 3600 },
    payload: { delivered_kwh: deliveredKwh, metered_kwh: meteredKwh },
  };
}

/** SetChargingProfile received event for SCP coverage tracking. */
function mkScp(vcnId: string): object {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: 100 },
    payload: { action: 'SetChargingProfile' },
  };
}

/**
 * Minimal scenario object with a fleet-mode timeline
 * using control.session.start / control.session.stop pairs (staggered_control_sessions shape).
 */
function fleetScenarioWithControlSessions(vcnCount: number): object {
  const timeline: object[] = [];
  for (let i = 0; i < vcnCount; i++) {
    timeline.push({ action: 'control.session.start', target: `vcn_${i}`, offset_ms: 0 });
    timeline.push({ action: 'control.session.stop', target: `vcn_${i}`, offset_ms: 3_600_000 });
  }
  return {
    vcn_cohort: { count: vcnCount },
    generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
    timeline,
  };
}

/** Scenario YAML string for the fleet scenario (written as scenario.yaml). */
function fleetScenarioYaml(vcnCount: number): string {
  const timelineItems = [];
  for (let i = 0; i < vcnCount; i++) {
    timelineItems.push(`  - action: control.session.start\n    target: vcn_${i}\n    offset_ms: 0`);
    timelineItems.push(`  - action: control.session.stop\n    target: vcn_${i}\n    offset_ms: 3600000`);
  }
  return [
    `vcn_cohort:\n  count: ${vcnCount}`,
    `generators:\n  - ev_model: Chevy_Bolt_2017\n    evse_type: L2-240-32`,
    `timeline:\n${timelineItems.join('\n')}`,
  ].join('\n');
}

describe('Phase 27 — baseline metric wiring', () => {

  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // resolveBaselineInput — integration tests
  // =========================================================================

  describe('resolveBaselineInput — integration', () => {

    it('Test 1: fleet-mode sync path — categories.energy has the 3 new fields', () => {
      // vcnCount=2, vcn_0 and vcn_1 each get a session.
      // vcn_0 gets an SCP → scp_coverage_pct = 1/2 × 100 = 50.
      const scenario = fleetScenarioWithControlSessions(2);
      const events = [
        mkEnergyAcc('vcn_0', 10.0, 10.0),
        mkEnergyAcc('vcn_1', 10.0, 10.0),
        mkScp('vcn_0'),
      ];
      const outDir = makeRunDir(events, fleetScenarioYaml(2));
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t1', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // energy_baseline_kwh: sessions × maxPowerKw × bucketMs/3_600_000 summed across buckets
      // Chevy Bolt 2017 on L2-240-32: min(31.937, 32) × 240 / 1000 = ~7.665 kW
      // Session: arrival=0, departure=3_600_000ms (1 hour). bucketMs=1000 (default).
      // With 2 VCNs at ~7.665 kW for 1 hour: baseline ≈ 2 × 7.665 = 15.33 kWh
      expect(typeof energy['energy_baseline_kwh']).toBe('number');
      expect((energy['energy_baseline_kwh'] as number)).toBeGreaterThan(0);

      // curtailment_effectiveness_pct: (baseline - actual) / baseline * 100
      expect('curtailment_effectiveness_pct' in energy).toBe(true);

      // scp_coverage_pct: 1 VCN got SCP out of vcnCount=2 → 50%
      expect(energy['scp_coverage_pct']).toBe(50);
    });

    it('Test 2: fallback when scenario.yaml missing — 3 fields still present (no throw)', () => {
      // outDir has NO scenario.yaml → resolveBaselineInput falls back to passed scenario object
      const scenario = fleetScenarioWithControlSessions(2);
      const events = [
        mkEnergyAcc('vcn_0', 10.0, 10.0),
        mkScp('vcn_0'),
      ];
      const outDir = makeRunDir(events); // no scenarioYaml arg → no file written
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t2', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Should not throw; 3 new fields should be present (either number or null)
      expect('energy_baseline_kwh' in energy).toBe(true);
      expect('curtailment_effectiveness_pct' in energy).toBe(true);
      expect('scp_coverage_pct' in energy).toBe(true);
    });

    it('Test 3: fleet mode detection with action key (control.session.start)', () => {
      // Timeline uses action: 'control.session.start' (canonical from staggered_control_sessions)
      const scenario = {
        vcn_cohort: { count: 1 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 1_800_000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 5.0, 5.0)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t3', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Fleet mode was detected → energy_baseline_kwh should be a positive number
      expect(typeof energy['energy_baseline_kwh']).toBe('number');
      expect((energy['energy_baseline_kwh'] as number)).toBeGreaterThan(0);
    });

    it('Test 4: fleet mode detection with type key (control.session.start)', () => {
      // Older format: timeline uses type key instead of action key (Pitfall 2)
      const scenario = {
        vcn_cohort: { count: 1 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { type: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { type: 'control.session.stop', target: 'vcn_0', offset_ms: 1_800_000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 5.0, 5.0)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t4', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Fleet mode still detected via type key
      expect(typeof energy['energy_baseline_kwh']).toBe('number');
      expect((energy['energy_baseline_kwh'] as number)).toBeGreaterThan(0);
    });

    it('Test 4b: fleet mode detection with program.enroll_then_session (REVIEWS HIGH item 6)', () => {
      // staggered_enroll_then_session generator shape: single event per VCN with params.session_duration_ms
      // Grounded in scenario/generator.js:262-273 (PROGRAM_ENROLL_THEN_SESSION)
      const sessionDurationMs = 300_000; // 5 minutes
      const scenario = {
        vcn_cohort: { count: 1 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          {
            action: 'program.enroll_then_session',
            target: 'vcn_0',
            offset_ms: 0,
            params: { session_duration_ms: sessionDurationMs },
          },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 5.0, 5.0)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t4b', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Fleet mode detected from program.enroll_then_session
      // Session = { vcnIndex: 0, arrival_ms: 0, departure_ms: 300_000 }
      // Bolt on L2-240-32: ~7.665 kW for 5 min (5/60 hours) = ~0.638 kWh
      expect(typeof energy['energy_baseline_kwh']).toBe('number');
      expect((energy['energy_baseline_kwh'] as number)).toBeGreaterThan(0);
      // Also confirm scp_coverage_pct is 0 (no SCP sent) — vcnCount=1
      expect(energy['scp_coverage_pct']).toBe(0);
    });

    it('Test 5: CSMS Injection fallback — no fleet events → sessions=[]', () => {
      // Scenario has NO control.session.start AND NO program.enroll_then_session
      // → resolveBaselineInput returns sessions=[] → streaming path derives from state_transitions
      const scenario = {
        vcn_cohort: { count: 2 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { type: 'session.setpoint', offset_ms: 0, data: { limit_kw: 10 } },
        ],
      };
      const events = [
        mkEnergyAcc('vcn_0', 5.0, 5.0),
        mkScp('vcn_0'),
      ];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      // No throw; the 3 new fields are present (energy_baseline_kwh may be null since
      // no sessions in sync path — CSMS Injection mode, no state_transition events)
      const result = computeScorecardSync('run-p27-t5', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;
      expect('energy_baseline_kwh' in energy).toBe(true);
      expect('curtailment_effectiveness_pct' in energy).toBe(true);
      expect('scp_coverage_pct' in energy).toBe(true);
    });

    it('Test 6: max power resolution from ev_model_overrides', () => {
      // ev_model_overrides: { vcn_0: 'Chevy_Bolt_2017' }, evse_type: 'L2-240-32'
      // Expected: min(31.937, 32) × 240 / 1000 ≈ 7.665 kW
      const scenario = {
        vcn_cohort: { count: 2 },
        generators: [
          {
            ev_model: 'Chevy_Bolt_2017',
            evse_type: 'L2-240-32',
            ev_model_overrides: { vcn_0: 'Chevy_Bolt_2017' },
          },
        ],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 3_600_000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 5.0, 5.0)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t6', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // 1 VCN session at ~7.665 kW for 1 hour = ~7.665 kWh
      const baseline = energy['energy_baseline_kwh'] as number;
      expect(typeof baseline).toBe('number');
      expect(baseline).toBeGreaterThan(7);    // at least 7 kWh (Bolt on L2-240-32 for 1h)
      expect(baseline).toBeLessThan(8);       // not more than 8 kW × 1h
    });

    it('Test 7: missing registry entry falls back to DEFAULT_FALLBACK_KW (50)', () => {
      // Unknown model 'Made_Up_Car_9000' → resolveMaxPowerKw returns 50 kW
      const scenario = {
        vcn_cohort: { count: 1 },
        generators: [{ ev_model: 'Made_Up_Car_9000', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 3_600_000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 5.0, 5.0)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t7', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Fallback: 50 kW for 1 hour = 50 kWh
      const baseline = energy['energy_baseline_kwh'] as number;
      expect(typeof baseline).toBe('number');
      expect(baseline).toBeCloseTo(50, 1);
    });

    it('Test 8: bucketMs from model.sample_interval_ms (REVIEWS HIGH item 5)', () => {
      // model.sample_interval_ms = 5000 → bucketMs = 5000 (model beats time)
      const scenario = {
        vcn_cohort: { count: 1 },
        model: { sample_interval_ms: 5000 },
        time: { sample_interval_ms: 7000 }, // should be ignored when model is present
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 5000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 0.01, 0.01)];
      const outDir = makeRunDir(events, [
        `vcn_cohort:\n  count: 1`,
        `model:\n  sample_interval_ms: 5000`,
        `time:\n  sample_interval_ms: 7000`,
        `generators:\n  - ev_model: Chevy_Bolt_2017\n    evse_type: L2-240-32`,
        `timeline:\n  - action: control.session.start\n    target: vcn_0\n    offset_ms: 0`,
        `  - action: control.session.stop\n    target: vcn_0\n    offset_ms: 5000`,
      ].join('\n'));
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t8', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;

      // Regardless of bucketMs, result should be a finite number
      expect(typeof energy['energy_baseline_kwh']).toBe('number');
      expect(Number.isFinite(energy['energy_baseline_kwh'] as number)).toBe(true);
    });

    it('Test 8 (time fallback): bucketMs from time.sample_interval_ms when model absent', () => {
      const scenario = {
        vcn_cohort: { count: 1 },
        time: { sample_interval_ms: 7000 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 7000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 0.01, 0.01)];
      const outDir = makeRunDir(events);
      tmpDirs.push(outDir);

      const result = computeScorecardSync('run-p27-t8-time', outDir, scenario);
      const energy = result.categories.energy as Record<string, unknown>;
      expect(Number.isFinite(energy['energy_baseline_kwh'] as number)).toBe(true);
    });

    it('Test 8b: bucketMs precedence — model wins over time (REVIEWS HIGH item 5)', () => {
      // BOTH model.sample_interval_ms and time.sample_interval_ms present → model wins
      // (mirrors bridge.ts:449-451 pattern exactly)
      const scenarioWithBoth = {
        vcn_cohort: { count: 1 },
        model: { sample_interval_ms: 5000 },
        time: { sample_interval_ms: 7000 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 10000 },
        ],
      };
      const scenarioWithModel = {
        vcn_cohort: { count: 1 },
        model: { sample_interval_ms: 5000 },
        generators: [{ ev_model: 'Chevy_Bolt_2017', evse_type: 'L2-240-32' }],
        timeline: [
          { action: 'control.session.start', target: 'vcn_0', offset_ms: 0 },
          { action: 'control.session.stop', target: 'vcn_0', offset_ms: 10000 },
        ],
      };
      const events = [mkEnergyAcc('vcn_0', 0.01, 0.01)];
      const outDirBoth = makeRunDir(events);
      const outDirModel = makeRunDir(events);
      tmpDirs.push(outDirBoth, outDirModel);

      const resultBoth = computeScorecardSync('run-p27-t8b-both', outDirBoth, scenarioWithBoth);
      const resultModel = computeScorecardSync('run-p27-t8b-model', outDirModel, scenarioWithModel);

      const baselineBoth = (resultBoth.categories.energy as Record<string, unknown>)['energy_baseline_kwh'];
      const baselineModel = (resultModel.categories.energy as Record<string, unknown>)['energy_baseline_kwh'];

      // When both model and time are present, model.sample_interval_ms=5000 should win.
      // The two results should be identical (same bucketMs=5000 selected in both).
      expect(baselineBoth).toBe(baselineModel);
    });

  }); // resolveBaselineInput — integration

  // =========================================================================
  // score.ts dual-path parity (REVIEWS MEDIUM item — score-level parity)
  // =========================================================================

  describe('score.ts dual-path parity', () => {

    it('Test 9: computeScorecardSync and streamScore return identical energy_baseline_kwh, curtailment_effectiveness_pct, scp_coverage_pct', async () => {
      const scenario = fleetScenarioWithControlSessions(2);
      const events = [
        mkEnergyAcc('vcn_0', 8.0, 8.0),
        mkEnergyAcc('vcn_1', 8.0, 8.0),
        mkScp('vcn_0'),
      ];
      const outDir = makeRunDir(events, fleetScenarioYaml(2));
      tmpDirs.push(outDir);

      const eventsPath = join(outDir, 'telemetry', 'events.jsonl');

      // Sync path
      const syncResult = computeScorecardSync('run-p27-t9-sync', outDir, scenario);
      const syncEnergy = syncResult.categories.energy as Record<string, unknown>;

      // Streaming path
      const streamResult = await streamScore(eventsPath, 'run-p27-t9-stream', outDir, scenario);
      const streamEnergy = streamResult.categories.energy as Record<string, unknown>;

      // D-08 parity: both paths call resolveBaselineInput(scenarioWithMetrics, outDir)
      // with the same inputs → MUST return the same BaselineInput → same output
      expect(streamEnergy['energy_baseline_kwh']).toBe(syncEnergy['energy_baseline_kwh']);
      expect(streamEnergy['curtailment_effectiveness_pct']).toBe(syncEnergy['curtailment_effectiveness_pct']);
      expect(streamEnergy['scp_coverage_pct']).toBe(syncEnergy['scp_coverage_pct']);
    });

  }); // score.ts dual-path parity

  // =========================================================================
  // score.ts reproducibility (REVIEWS MEDIUM item 10 + ROADMAP success criterion #2)
  // =========================================================================

  describe('score.ts reproducibility', () => {

    it('Test 10: re-scoring the same fixture twice yields bit-identical energy fields', () => {
      const scenario = fleetScenarioWithControlSessions(2);
      const events = [
        mkEnergyAcc('vcn_0', 8.0, 8.0),
        mkEnergyAcc('vcn_1', 8.0, 8.0),
        mkScp('vcn_0'),
        mkScp('vcn_1'),
      ];
      const outDir = makeRunDir(events, fleetScenarioYaml(2));
      tmpDirs.push(outDir);

      const result1 = computeScorecardSync('run-p27-t10-a', outDir, scenario);
      const result2 = computeScorecardSync('run-p27-t10-b', outDir, scenario);

      const energy1 = result1.categories.energy as Record<string, unknown>;
      const energy2 = result2.categories.energy as Record<string, unknown>;

      // Strict === (not toBeCloseTo) — bit-identical (REVIEWS MEDIUM item 10)
      expect(energy2['energy_baseline_kwh']).toBe(energy1['energy_baseline_kwh']);
      expect(energy2['curtailment_effectiveness_pct']).toBe(energy1['curtailment_effectiveness_pct']);
      expect(energy2['scp_coverage_pct']).toBe(energy1['scp_coverage_pct']);

      // Bonus: byte-identical JSON serialization of the entire energy object
      expect(JSON.stringify(energy2)).toBe(JSON.stringify(energy1));
    });

  }); // score.ts reproducibility

}); // Phase 27 — baseline metric wiring

// ---------------------------------------------------------------------------
// Phase 29 Plan 01 — count fields in assembleScorecard() metrics[].details
// ---------------------------------------------------------------------------

describe('assembleScorecard metrics[].details count fields (Phase 29-01)', () => {

  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeDir(events: object[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p29-01-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(join(telDir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return dir;
  }

  it('Test 1: event_reliability_pct details carries commands_confirmed and commands_sent', () => {
    // 50 commands sent, 47 confirmed (vcn_0 gets confirmed, remaining don't)
    const events: object[] = [];
    for (let i = 0; i < 50; i++) {
      events.push({
        event_type: 'dispatch.command_sent',
        vcn_id: `vcn_${i}`,
        ts: { logical_s: 10.0 },
        payload: { command_id: `cmd-${i}` },
      });
    }
    for (let i = 0; i < 47; i++) {
      events.push({
        event_type: 'control.setpoint_received',
        vcn_id: `vcn_${i}`,
        ts: { logical_s: 11.0 },
        payload: { setpoint_kw: 5.0 },
      });
    }

    const dir = makeDir(events);
    tmpDirs.push(dir);
    const result = computeScorecardSync('run-p29-t1', dir, {});
    const metric = result.metrics.find((m) => m.name === 'event_reliability_pct');
    expect(metric).toBeDefined();
    expect(metric!.details['commands_confirmed']).toBe(47);
    expect(metric!.details['commands_sent']).toBe(50);
  });

  it('Test 2: device_response_time_p95_s details carries scp_received_count', () => {
    // 137 SCP events (need power_confirmed to score device_response_time)
    const events: object[] = [];
    for (let i = 0; i < 137; i++) {
      events.push({
        event_type: 'adapter.msg_received',
        vcn_id: `vcn_${i % 10}`,
        ts: { logical_s: 12.0 + i },
        payload: { action: 'SetChargingProfile' },
      });
      events.push({
        event_type: 'dispatch.power_confirmed',
        vcn_id: `vcn_${i % 10}`,
        ts: { logical_s: 13.0 + i },
        payload: { command_id: `cmd-${i}`, actual_kw: 3.0, target_kw: 4.0, response_time_s: 1.0 },
      });
    }

    const dir = makeDir(events);
    tmpDirs.push(dir);
    const result = computeScorecardSync('run-p29-t2', dir, {});
    const metric = result.metrics.find((m) => m.name === 'device_response_time_p95_s');
    expect(metric).toBeDefined();
    expect(metric!.details['scp_received_count']).toBe(137);
  });

  it('Test 3: curtailment_response_time_p95_s details carries curtailment_commands_confirmed and total', () => {
    // 10 curtailment commands, 8 confirmed
    const events: object[] = [];
    for (let i = 0; i < 10; i++) {
      events.push({
        event_type: 'dispatch.command_sent',
        vcn_id: 'vcn_0',
        ts: { logical_s: 10.0 + i },
        payload: { command_id: `cmd-${i}`, is_curtailment: true, target_kw: 4.0 },
      });
    }
    for (let i = 0; i < 8; i++) {
      events.push({
        event_type: 'dispatch.power_confirmed',
        vcn_id: 'vcn_0',
        ts: { logical_s: 11.0 + i },
        payload: { command_id: `cmd-${i}`, response_time_s: 1.0 },
      });
    }

    const dir = makeDir(events);
    tmpDirs.push(dir);
    const result = computeScorecardSync('run-p29-t3', dir, {});
    const metric = result.metrics.find((m) => m.name === 'curtailment_response_time_p95_s');
    expect(metric).toBeDefined();
    expect(metric!.details['curtailment_commands_confirmed']).toBe(8);
    expect(metric!.details['curtailment_commands_total']).toBe(10);
  });

  it('Test 4: metrics without count fields still emit base {value, threshold, status, category} shape (regression guard)', () => {
    // runtimeMetrics drives platform_health entries
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 1, 1],
      rssBytes: [120 * 1024 * 1024],
      vcnSuccessCount: 1,
      vcnTotalCount: 1,
    };
    const dir = makeDir([{ event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} }]);
    tmpDirs.push(dir);
    const result = computeScorecardSync('run-p29-t4', dir, {}, runtimeMetrics);

    // uptime_pct (reliability) — no count fields should appear on it since no snapshots
    // platform_health metrics — base shape preserved
    for (const m of result.metrics) {
      expect(m.details).toHaveProperty('value');
      expect(m.details).toHaveProperty('threshold');
      expect(m.details).toHaveProperty('status');
      expect(m.details).toHaveProperty('category');
    }
  });

  it('Test 5: when count fields are undefined on category result, conditional spread produces no key in details', () => {
    // No commands → commands_confirmed undefined on reliability result
    const dir = makeDir([
      { event_type: 'fleet.availability_snapshot', ts: { logical_s: 30 }, payload: { availability_rate: 1.0 } },
    ]);
    tmpDirs.push(dir);
    const result = computeScorecardSync('run-p29-t5', dir, {});
    const metric = result.metrics.find((m) => m.name === 'uptime_pct');
    expect(metric).toBeDefined();
    // commands_confirmed key must not appear (undefined value -> no key via &&-spread pattern)
    expect(Object.keys(metric!.details).includes('commands_confirmed')).toBe(false);
    expect(Object.keys(metric!.details).includes('commands_sent')).toBe(false);
  });

});

// ---------------------------------------------------------------------------
// Phase 28 Plan 05 — SCORE-04 gap closure
// Asserts the new per-metric emission shape from assembleScorecard()
// ---------------------------------------------------------------------------

describe('assembleScorecard metrics[] shape (SCORE-04 gap closure)', () => {
  // CATEGORY_METRIC_KEYS: copied from scorecard-categories.tsx line 331.
  // Server-side tests must NOT import from client code — hard-code the mapping here.
  // SYNC CONTRACT: must stay in lockstep with CATEGORY_METRIC_MAP in
  // client/src/components/run/scorecard-categories.tsx.
  const CATEGORY_METRIC_KEYS: Record<string, string[]> = {
    reliability: ['uptime_pct', 'event_reliability_pct', 'session_start_success_rate'],
    responsiveness: ['curtailment_response_time_p95_s', 'curtailment_response_time_p50_s', 'raise_response_time_p95_s', 'raise_response_time_p50_s', 'device_response_time_p95_s'],
    fleet_performance: ['fleet_cap_compliance_pct', 'site_cap_compliance_pct', 'bid_fulfillment_pct', 'sustained_delivery_pct', 'rebound_severity_pct', 'fleet_availability_pct'], // CR-02: site_cap_compliance_pct added
    energy: ['meter_accuracy_pct', 'session_energy_throughput_kwh', 'energy_baseline_kwh', 'curtailment_effectiveness_pct', 'scp_coverage_pct'],
    interoperability: ['data_exchange_success_rate', 'schema_compliance_rate', 'protocol_conformance_pct'],
    platform_health: ['safety_envelope_violations', 'vcn_success_rate', 'scheduler_tick_drift_p99_ms', 'event_loop_lag_p99_ms', 'rss_peak_mb'],
  };

  it('Test A — emits one metrics[] entry per individual metric key present on each category result, not one entry per category', () => {
    // Score platform_health via runtimeMetrics (provides 5 individual metric entries) and
    // interoperability via adapter.msg events (provides 3 entries: data_exchange_success_rate,
    // schema_compliance_rate, protocol_conformance_pct). Total > 6.
    // Note: rssBytes must be an array of byte values (platform_health.ts converts bytes → MB).
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 1, 1],
      eventLoopLagMs: [5, 4, 6],
      rssBytes: [120 * 1024 * 1024], // 120 MB in bytes — platform_health converts to MB
      vcnSuccessCount: 1,
      vcnTotalCount: 1,
    };

    // Add adapter.msg_sent (CALL) + adapter.msg_received to score interoperability.
    // Also include a BootNotification received for schema compliance.
    const msgId = 'msg-001';
    const interopEvents = [
      {
        event_type: 'adapter.msg_sent',
        vcn_id: 'vcn_0',
        ts: { logical_s: 1 },
        payload: { unique_id: msgId, action: 'BootNotification', message_type: 'CALL' },
      },
      {
        event_type: 'adapter.msg_received',
        vcn_id: 'vcn_0',
        ts: { logical_s: 2 },
        payload: { unique_id: msgId, action: 'BootNotification', status: 'Accepted', currentTime: '2026-01-01T00:00:02Z', interval: 60 },
      },
    ];

    // Build a minimal run dir
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p28-05-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(
      join(telDir, 'events.jsonl'),
      [
        { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
        ...interopEvents,
        // A dispatch under the cap, so safety_envelope_violations is genuinely
        // MEASURED. Before F022 this test passed without it: the metric was
        // emitted as a false-clean 0 even with no cap in play, and that phantom
        // entry was what pushed metrics.length over 6. Now an unmeasured metric
        // is omitted, so the fixture has to actually measure it.
        { event_type: 'dispatch.command_sent', vcn_id: 'vcn_0', ts: { logical_s: 3 }, payload: { target_kw: 50 } },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
    );

    // Cap comes from the scenario, not an argument — this also exercises
    // resolveSiteCapKw's fallback through the full sync path (F022).
    const result = computeScorecardSync('run-p28-05-A', dir, { model: { site_cap_kw: 100 } }, runtimeMetrics);

    // The old behavior: metrics.length === 6 (one per category name).
    // The new behavior: metrics.length > 6 (one per individual metric key present).
    // platform_health: up to 5 entries + interoperability: up to 3 entries = up to 8 total.
    expect(result.metrics.length).toBeGreaterThan(6);

    // No category-name entries (e.g. 'reliability') should appear in metrics[].
    expect(result.metrics.find((m) => m.name === 'reliability')).toBeUndefined();
    expect(result.metrics.find((m) => m.name === 'responsiveness')).toBeUndefined();
    expect(result.metrics.find((m) => m.name === 'fleet_performance')).toBeUndefined();
    expect(result.metrics.find((m) => m.name === 'energy')).toBeUndefined();
    expect(result.metrics.find((m) => m.name === 'interoperability')).toBeUndefined();
    expect(result.metrics.find((m) => m.name === 'platform_health')).toBeUndefined();

    // platform_health was scored via runtimeMetrics — individual keys should appear.
    const phEntries = result.metrics.filter((m) =>
      CATEGORY_METRIC_KEYS.platform_health.includes(m.name)
    );
    expect(phEntries.length).toBeGreaterThan(0);

    rmSync(dir, { recursive: true, force: true });
  });

  it('Test B — every emitted metrics[] entry has non-empty details with keys {value, threshold, status, category}', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 1, 1],
      eventLoopLagMs: [5, 4, 6],
      rssBytes: [120 * 1024 * 1024], // 120 MB in bytes
      vcnSuccessCount: 1,
      vcnTotalCount: 1,
    };

    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p28-05-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(join(telDir, 'events.jsonl'), JSON.stringify({ event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} }) + '\n');

    const result = computeScorecardSync('run-p28-05-B', dir, {}, runtimeMetrics);

    // Every metrics[] entry must have non-empty details
    for (const m of result.metrics) {
      expect(Object.keys(m.details).length).toBeGreaterThan(0);
      expect(m.details).toHaveProperty('value');
      expect(m.details).toHaveProperty('threshold');
      expect(m.details).toHaveProperty('status');
      expect(m.details).toHaveProperty('category');
    }

    // For every metric entry, details.status must mirror the metric's own status field
    for (const m of result.metrics) {
      expect(m.details['status']).toBe(m.status);
    }

    // details.category must equal the category name the metric belongs to
    // Build a reverse lookup: metric key → category name
    const keyToCategory: Record<string, string> = {};
    for (const [cat, keys] of Object.entries(CATEGORY_METRIC_KEYS)) {
      for (const k of keys) {
        keyToCategory[k] = cat;
      }
    }
    for (const m of result.metrics) {
      const expectedCategory = keyToCategory[m.name];
      if (expectedCategory !== undefined) {
        expect(m.details['category']).toBe(expectedCategory);
      }
    }

    rmSync(dir, { recursive: true, force: true });
  });

  it('Test C — baseline missing-telemetry case still emits metrics:[]', () => {
    // When the events file does not exist, missingTelemetryScorecard is returned.
    // That path must always return metrics: [] — unchanged from before.
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p28-05-'));
    // Do NOT create telemetry/events.jsonl — file is missing

    const result = computeScorecardSync('run-p28-05-C', dir, {});

    expect(result.metrics).toEqual([]);

    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Phase 31-02: siteLimitSchedule pass-through in score.ts (dual-path parity)
// Tests that both streamScore and computeScorecardSync accept and pass through
// siteLimitSchedule to the accumulator (REVIEWS MED #8, D-06, dual-path parity).
// ---------------------------------------------------------------------------

describe('Phase 31-02 — siteLimitSchedule dual-path parity in score.ts', () => {

  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeCapDir(events: object[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'vcn-bench-score-p31-02-'));
    const telDir = join(dir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(
      join(telDir, 'events.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
    return dir;
  }

  function powerOutputEvent(vcnId: string, logicalS: number, powerKw: number): object {
    return {
      event_type: 'model.power_output',
      vcn_id: vcnId,
      ts: { logical_s: logicalS },
      payload: { power_kw: powerKw },
    };
  }

  // Test T1: computeScorecardSync accepts siteLimitSchedule as 7th parameter
  // and uses it for per-bucket cap compliance.
  // 40kW fleet at elapsed 400s with schedule [0→100, 300→30] → cap is 30kW → violation.
  it('T1: computeScorecardSync passes siteLimitSchedule through to accumulator (sync path)', () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];
    // Fleet at t=400.5s: 2 VCNs × 20kW = 40kW > 30kW * 1.05 = 31.5kW → violation
    const events = [
      powerOutputEvent('vcn_1', 400.5, 20),
      powerOutputEvent('vcn_2', 400.5, 20),
    ];
    const dir = makeCapDir(events);
    tmpDirs.push(dir);

    // Without schedule (flat cap 100kW) → 40kW is compliant
    const resultNoSchedule = computeScorecardSync('r-no-sched', dir, {}, undefined, undefined, 100);
    const complianceNoSchedule = (resultNoSchedule.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];
    expect(complianceNoSchedule).toBe(100);  // 40kW <= 100kW*1.05 → compliant

    // With schedule (cap 30kW at t=400s) → 40kW is a violation
    const resultWithSchedule = computeScorecardSync('r-with-sched', dir, {}, undefined, undefined, 100, schedule);
    const complianceWithSchedule = (resultWithSchedule.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];
    expect(complianceWithSchedule).toBeDefined();
    expect(complianceWithSchedule).toBeLessThan(100);  // 40kW > 31.5kW → violation
  });

  // Test T2: streamScore accepts siteLimitSchedule as 7th parameter
  it('T2: streamScore passes siteLimitSchedule through to accumulator (streaming path)', async () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];
    const events = [
      powerOutputEvent('vcn_1', 400.5, 20),
      powerOutputEvent('vcn_2', 400.5, 20),
    ];
    const dir = makeCapDir(events);
    tmpDirs.push(dir);
    const eventsPath = join(dir, 'telemetry', 'events.jsonl');

    const resultWithSchedule = await streamScore(eventsPath, 'r-stream-sched', dir, {}, undefined, 100, schedule);
    const complianceWithSchedule = (resultWithSchedule.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];
    expect(complianceWithSchedule).toBeDefined();
    expect(complianceWithSchedule).toBeLessThan(100);
  });

  // Test T3: dual-path parity — both paths return the same fleet_cap_compliance_pct
  it('T3: dual-path parity — computeScorecardSync and streamScore return identical fleet_cap_compliance_pct with schedule', async () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];
    const events = [
      powerOutputEvent('vcn_1', 400.5, 20),
      powerOutputEvent('vcn_2', 400.5, 20),
      powerOutputEvent('vcn_1', 700.5, 20),
      powerOutputEvent('vcn_2', 700.5, 20),
    ];
    const dir = makeCapDir(events);
    tmpDirs.push(dir);
    const eventsPath = join(dir, 'telemetry', 'events.jsonl');

    const syncResult = computeScorecardSync('r-parity-sync', dir, {}, undefined, undefined, 100, schedule);
    const streamResult = await streamScore(eventsPath, 'r-parity-stream', dir, {}, undefined, 100, schedule);

    const syncCap = (syncResult.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];
    const streamCap = (streamResult.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];

    // Both paths must return the same fleet_cap_compliance_pct (dual-path parity)
    expect(streamCap).toBe(syncCap);
  });

  // Test T4: scenario with site_limit_schedule field extracted without 'as any' (REVIEWS MED #8)
  // computeScorecard self-extracts site_limit_schedule from the scenario object.
  it('T4: scenario.site_limit_schedule extracted by computeScorecardSync without as any cast', () => {
    // Pass the schedule directly on the scenario object (simulates what computeScorecard does)
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 30 },
    ];
    const scenarioWithSchedule = {
      site_limit_schedule: schedule,
    };
    const events = [
      powerOutputEvent('vcn_1', 0.5, 50),  // 50kW > 30kW*1.05=31.5kW → violation
    ];
    const dir = makeCapDir(events);
    tmpDirs.push(dir);

    // computeScorecardSync with scenario that has site_limit_schedule built in
    // and siteLimitSchedule parameter passed through (simulates computeScorecard's extraction)
    const result = computeScorecardSync('r-no-as-any', dir, scenarioWithSchedule, undefined, undefined, undefined, schedule);
    const compliance = (result.categories.fleet_performance as Record<string, unknown>)['fleet_cap_compliance_pct'];
    expect(compliance).toBeDefined();
    expect(compliance).toBeLessThan(100);  // 50kW > 31.5kW → violation
  });
});

// ---------------------------------------------------------------------------
// F022 — site cap resolution shared by both entry points
// ---------------------------------------------------------------------------

/**
 * The CLI and the HTTP bridge supplied siteCapKw differently, so the same
 * scenario scored differently depending on how it was launched. Measured before
 * the fix: a CLI-scored run omitted `fleet_cap_compliance_pct` and
 * `site_cap_kw_threshold` entirely, omitted `vcn_success_rate` / `vcns_failed` /
 * `vcns_total`, and reported `safety_envelope_violations: 0` with a PASS for a
 * check that never ran — flipping platform_health PASS→FAIL once measured.
 *
 * resolveSiteCapKw is the single place both paths now agree on.
 */
describe('resolveSiteCapKw (F022)', () => {
  it('prefers an explicit argument over the scenario — the bridge per-run override still wins', () => {
    expect(resolveSiteCapKw({ model: { site_cap_kw: 100 } }, 250)).toBe(250);
  });

  it('falls back to model.site_cap_kw when no argument is given — this is the CLI path', () => {
    expect(resolveSiteCapKw({ model: { site_cap_kw: 100 } })).toBe(100);
  });

  it('returns undefined when the scenario has no cap, so the metric is omitted not faked', () => {
    expect(resolveSiteCapKw({ model: {} })).toBeUndefined();
    expect(resolveSiteCapKw({})).toBeUndefined();
    expect(resolveSiteCapKw(null)).toBeUndefined();
    expect(resolveSiteCapKw(undefined)).toBeUndefined();
  });

  it('ignores a non-positive or non-numeric cap rather than scoring against it', () => {
    expect(resolveSiteCapKw({ model: { site_cap_kw: 0 } })).toBeUndefined();
    expect(resolveSiteCapKw({ model: { site_cap_kw: -5 } })).toBeUndefined();
    expect(resolveSiteCapKw({ model: { site_cap_kw: '100' } })).toBeUndefined();
  });

  it('respects an explicit 0 — an operator asking for a zero cap is not "unset"', () => {
    // Full curtailment is a real setting; kw: 0 is valid for the Opti-VGI
    // sidecar. `??` (not `||`) is what makes this work.
    expect(resolveSiteCapKw({ model: { site_cap_kw: 100 } }, 0)).toBe(0);
  });
});
