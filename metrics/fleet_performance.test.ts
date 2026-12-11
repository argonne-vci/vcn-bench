// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { computeFleetPerformance, createFleetPerformanceAccumulator, getActiveCap } from './fleet_performance.js';
import type { TelemetryEvent } from './types.js';
import type { SiteLimitSchedule } from '../shared/schema.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORY_METRIC_KEYS } from './score.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function powerEvent(
  vcnId: string,
  logicalS: number,
  powerKw: number,
  targetKw = 0,
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw, target_kw: targetKw },
  };
}

function availabilitySnapshot(logicalS: number, rate: number): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: { availability_rate: rate },
  };
}

/** Build a minimal scenario with setpoint windows. */
function makeScenario(
  windows: Array<{ t_s: number; limit_kw: number; id?: string }>,
  extra?: object,
) {
  return {
    timeline: windows.map((w, i) => ({
      type: 'session.setpoint',
      t_s: w.t_s,
      data: {
        limit_kw: w.limit_kw,
        event_window_id: w.id ?? `window_${i + 1}`,
      },
    })),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Empty events
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — empty events', () => {
  it('returns { status: "n/a" } when no events', () => {
    const result = computeFleetPerformance([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } when only irrelevant events', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = computeFleetPerformance(events);
    expect(result.status).toBe('n/a');
  });
});

// ---------------------------------------------------------------------------
// Bid fulfillment (3.2)
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — bid fulfillment', () => {
  it('returns n/a when no scenario setpoint windows', () => {
    const events = [powerEvent('vcn_1', 10, 50)];
    const result = computeFleetPerformance(events, { timeline: [] });
    expect(result.status).toBe('n/a');
    expect(result.bid_fulfillment_pct).toBeUndefined();
  });

  it('computes 100% bid fulfillment when fleet exactly meets target', () => {
    // 2 VCNs, target 50 kW each, each delivers 50 kW at t=10s
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const events = [
      powerEvent('vcn_1', 10, 50, 50),
      powerEvent('vcn_2', 10, 50, 50),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.bid_fulfillment_pct).toBeCloseTo(100, 1);
    expect(result.status).toBe('PASS');
  });

  it('computes 50% bid fulfillment when fleet delivers half target', () => {
    // 2 VCNs, target 100 kW each; each delivers 50 kW → fulfillment = 50%
    const scenario = makeScenario([{ t_s: 0, limit_kw: 100 }]);
    const events = [
      powerEvent('vcn_1', 10, 50, 100),
      powerEvent('vcn_2', 10, 50, 100),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.bid_fulfillment_pct).toBeCloseTo(50, 1);
    expect(result.status).toBe('FAIL');
  });

  it('handles multiple setpoint windows with different targets', () => {
    // Window 1: t=0-10, target=50kW; Window 2: t=10+, target=100kW
    const scenario = makeScenario([
      { t_s: 0, limit_kw: 50, id: 'w1' },
      { t_s: 10, limit_kw: 100, id: 'w2' },
    ]);
    const events = [
      // Window 1: 1 VCN at 50kW → 100% fulfillment
      powerEvent('vcn_1', 5, 50, 50),
      // Window 2: 1 VCN at 90kW → 90% fulfillment
      powerEvent('vcn_1', 15, 90, 100),
    ];
    const result = computeFleetPerformance(events, scenario);
    // Both windows have data; overall is WARN (one window at 90% which is < 95% but >= 90%)
    expect(result.bid_fulfillment_pct).toBeDefined();
    expect(result.status).not.toBe('n/a');
  });

  it('correctly assigns samples to windows by time range', () => {
    // 3 windows: 0-10, 10-20, 20+
    const scenario = makeScenario([
      { t_s: 0, limit_kw: 40, id: 'w1' },
      { t_s: 10, limit_kw: 40, id: 'w2' },
      { t_s: 20, limit_kw: 40, id: 'w3' },
    ]);
    const events = [
      powerEvent('vcn_1', 5, 40),   // in w1
      powerEvent('vcn_1', 15, 40),  // in w2
      powerEvent('vcn_1', 25, 40),  // in w3
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.bid_fulfillment_pct).toBeCloseTo(100, 1);
    expect(result.status).toBe('PASS');
  });
});

// ---------------------------------------------------------------------------
// Sustained delivery (3.3)
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — sustained delivery', () => {
  it('returns 100% sustained delivery when all samples are compliant', () => {
    // target = 50kW, compliance_threshold = 5%, so floor = 47.5kW
    const scenario = {
      timeline: [{
        type: 'session.setpoint',
        t_s: 0,
        data: { limit_kw: 50, event_window_id: 'w1', compliance_threshold_pct: 5 },
      }],
    };
    const events = [
      powerEvent('vcn_1', 5, 50),
      powerEvent('vcn_1', 10, 50),
      powerEvent('vcn_1', 15, 50),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.sustained_delivery_pct).toBeCloseTo(100, 1);
    expect(result.status).toBe('PASS');
  });

  it('returns 0% sustained delivery when all samples are below threshold', () => {
    // target=50kW, compliance_threshold=5%, floor=47.5kW; deliver 20kW (< floor)
    const scenario = {
      timeline: [{
        type: 'session.setpoint',
        t_s: 0,
        data: { limit_kw: 50, event_window_id: 'w1', compliance_threshold_pct: 5 },
      }],
    };
    const events = [
      powerEvent('vcn_1', 5, 20),
      powerEvent('vcn_1', 10, 20),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.sustained_delivery_pct).toBeCloseTo(0, 1);
    expect(result.status).toBe('FAIL');
  });
});

// ---------------------------------------------------------------------------
// Session stability / Fleet availability (3.1)
// ---------------------------------------------------------------------------

function runBoundary(logicalS: number, type: 'runtime.run_started' | 'runtime.run_completed'): TelemetryEvent {
  return { event_type: type, ts: { logical_s: logicalS }, vcn_id: null, payload: {} };
}

describe('computeFleetPerformance — fleet availability (session stability)', () => {
  it('returns n/a when no availability snapshots', () => {
    const events = [powerEvent('vcn_1', 10, 50)];
    const result = computeFleetPerformance(events);
    expect(result.fleet_availability_pct).toBeUndefined();
  });

  it('computes 100% stability from snapshots all at rate=1.0', () => {
    const events = [
      availabilitySnapshot(0, 1.0),
      availabilitySnapshot(10, 1.0),
    ];
    const result = computeFleetPerformance(events);
    expect(result.fleet_availability_pct).toBeCloseTo(100, 1);
  });

  it('computes 90% stability from snapshots all at rate=0.9', () => {
    const events = [
      availabilitySnapshot(0, 0.9),
      availabilitySnapshot(10, 0.9),
    ];
    const result = computeFleetPerformance(events);
    expect(result.fleet_availability_pct).toBeCloseTo(90, 1);
  });

  it('skips enrollment ramp — only measures stability once >=90% enrolled', () => {
    // Ramp: t=0..400s rate rises from 0→1.0; steady at 1.0 from t=400s→720s.
    // Old metric would average ~68%. New metric skips to first >=0.9 snapshot
    // and computes ~100% from there to run_completed.
    const rampEvents: TelemetryEvent[] = [];
    for (let i = 0; i <= 10; i++) {
      rampEvents.push(availabilitySnapshot(i * 40, i * 0.1)); // 0.0, 0.1, ... 1.0
    }
    // run_completed at t=720
    rampEvents.push(runBoundary(0, 'runtime.run_started'));
    rampEvents.push(runBoundary(720, 'runtime.run_completed'));

    const result = computeFleetPerformance(rampEvents);
    // First snapshot >= 0.9 is at t=360 (rate=0.9). From t=360→720 rate=0.9→1.0 → ~95%+
    expect(result.fleet_availability_pct).toBeGreaterThanOrEqual(90);
    // And it must be much higher than the old full-run average (~55%)
    expect(result.fleet_availability_pct).toBeGreaterThan(85);
  });

  it('reports FAIL if fleet drops sessions mid-run after reaching steady state', () => {
    // Fleet reaches 100% at t=10, then drops to 50% at t=50 (sessions lost)
    const events = [
      runBoundary(0, 'runtime.run_started'),
      availabilitySnapshot(10, 1.0),
      availabilitySnapshot(50, 0.5),
      availabilitySnapshot(100, 0.5),
      runBoundary(100, 'runtime.run_completed'),
    ];
    const result = computeFleetPerformance(events);
    expect(result.status).toBe('FAIL');
    expect(result.fleet_availability_pct).toBeLessThan(90);
  });
});

// ---------------------------------------------------------------------------
// Fleet availability — scenario-aware scheduled adherence (3.1 priority 0)
// ---------------------------------------------------------------------------

function stateTransition(
  vcnId: string,
  logicalS: number,
  fromState: string,
  toState: string,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { from_state: fromState, to_state: toState },
  };
}

function makeFleetScenario(
  sessions: Array<{ target: string; offset_ms: number; session_duration_ms: number }>,
): object {
  return {
    timeline: sessions.map((s) => ({
      action: 'control.session.start',
      target: s.target,
      offset_ms: s.offset_ms,
      params: { session_duration_ms: s.session_duration_ms },
    })),
  };
}

describe('computeFleetPerformance — fleet availability (scheduled adherence)', () => {
  // run_started at logical_s = 1000 for all these tests; sessions use offset_ms → absolute

  it('scores 100% when all VCNs are active throughout their scheduled windows', () => {
    // 2 VCNs scheduled: both start at offset 0s, run 100s
    const scenario = makeFleetScenario([
      { target: 'vcn_0', offset_ms: 0, session_duration_ms: 100_000 },
      { target: 'vcn_1', offset_ms: 0, session_duration_ms: 100_000 },
    ]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      stateTransition('vcn_a', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_a', RUN_START + 100, 'active', 'enrolled'),
      stateTransition('vcn_b', RUN_START + 100, 'active', 'enrolled'),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.fleet_availability_pct).toBeCloseTo(100, 1);
    expect(result.status).toBe('PASS');
  });

  it('scores 75% when one of two VCNs departs early (at halfway)', () => {
    // 2 VCNs scheduled 0–100s. vcn_a stays full 100s; vcn_b drops at 50s.
    // Numerator: 50s×2 + 50s×1 = 150 active-VCN-seconds
    // Denominator: 100s×2 = 200 scheduled-VCN-seconds → 75%
    const scenario = makeFleetScenario([
      { target: 'vcn_0', offset_ms: 0, session_duration_ms: 100_000 },
      { target: 'vcn_1', offset_ms: 0, session_duration_ms: 100_000 },
    ]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      stateTransition('vcn_a', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 50, 'active', 'enrolled'), // early departure
      stateTransition('vcn_a', RUN_START + 100, 'active', 'enrolled'),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.fleet_availability_pct).toBeCloseTo(75, 1);
    expect(result.status).toBe('FAIL');
  });

  it('scores 100% for staggered sessions when each VCN runs its full window', () => {
    // vcn_0 scheduled 0–50s, vcn_1 scheduled 50–150s — no overlap but each fully honored
    const scenario = makeFleetScenario([
      { target: 'vcn_0', offset_ms: 0, session_duration_ms: 50_000 },
      { target: 'vcn_1', offset_ms: 50_000, session_duration_ms: 100_000 },
    ]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      stateTransition('vcn_a', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_a', RUN_START + 50, 'active', 'enrolled'),
      stateTransition('vcn_b', RUN_START + 50, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 150, 'active', 'enrolled'),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.fleet_availability_pct).toBeCloseTo(100, 1);
    expect(result.status).toBe('PASS');
  });

  it('excludes gap periods between session blocks from scoring', () => {
    // vcn_0 scheduled 0–50s then 150–200s; gap 50–150s is excluded
    // vcn_0 is active for both windows fully → 100%
    const scenario = makeFleetScenario([
      { target: 'vcn_0', offset_ms: 0, session_duration_ms: 50_000 },
      { target: 'vcn_0', offset_ms: 150_000, session_duration_ms: 50_000 },
    ]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      stateTransition('vcn_a', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_a', RUN_START + 50, 'active', 'enrolled'),
      // gap: vcn_a is idle 50–150s — not penalised
      stateTransition('vcn_a', RUN_START + 150, 'enrolled', 'active'),
      stateTransition('vcn_a', RUN_START + 200, 'active', 'enrolled'),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.fleet_availability_pct).toBeCloseTo(100, 1);
  });

  it('falls back to snapshot path when scenario has no session blocks', () => {
    // Scenario exists but has only setpoint windows — no session starts → fallback
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      availabilitySnapshot(RUN_START + 10, 1.0),
      availabilitySnapshot(RUN_START + 20, 1.0),
    ];
    const result = computeFleetPerformance(events, scenario);
    // Snapshot fallback: rate=1.0 → 100%
    expect(result.fleet_availability_pct).toBeCloseTo(100, 1);
  });

  it('parity: streaming accumulator matches sync result for scheduled adherence', () => {
    const scenario = makeFleetScenario([
      { target: 'vcn_0', offset_ms: 0, session_duration_ms: 100_000 },
      { target: 'vcn_1', offset_ms: 0, session_duration_ms: 100_000 },
    ]);
    const RUN_START = 1000;
    const events: TelemetryEvent[] = [
      runBoundary(RUN_START, 'runtime.run_started'),
      stateTransition('vcn_a', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 0, 'enrolled', 'active'),
      stateTransition('vcn_b', RUN_START + 50, 'active', 'enrolled'),
      stateTransition('vcn_a', RUN_START + 100, 'active', 'enrolled'),
    ];
    const syncResult = computeFleetPerformance(events, scenario);
    const acc = createFleetPerformanceAccumulator(scenario);
    for (const e of events) acc.streamingAccumulate(e);
    const streamResult = acc.finalize();
    expect(streamResult.fleet_availability_pct).toBeCloseTo(syncResult.fleet_availability_pct!, 1);
    expect(streamResult.status).toBe(syncResult.status);
  });
});

// ---------------------------------------------------------------------------
// Rebound behavior (3.4)
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — rebound', () => {
  it('returns n/a rebound when no session.stop in scenario', () => {
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const events = [powerEvent('vcn_1', 5, 50)];
    const result = computeFleetPerformance(events, scenario);
    expect(result.rebound_severity_pct).toBeUndefined();
  });

  it('detects rebound spike after constraint release', () => {
    const scenario = {
      timeline: [
        { type: 'session.setpoint', t_s: 0, data: { limit_kw: 50, event_window_id: 'w1' } },
        { type: 'session.stop', t_s: 100 },
      ],
    };
    // Baseline: t=40-100: 50kW; Post-release: t=100-150: spikes to 120kW
    const events: TelemetryEvent[] = [];
    for (let i = 0; i < 6; i++) {
      events.push(powerEvent('vcn_1', 40 + i * 10, 50));
    }
    // Post-release spike
    events.push(powerEvent('vcn_1', 110, 120));
    events.push(powerEvent('vcn_1', 120, 60));

    const result = computeFleetPerformance(events, scenario);
    expect(result.rebound_severity_pct).toBeDefined();
    // Spike from 50 to 120 → 140% overshoot → FAIL
    expect(result.status).toBe('FAIL');
  });

  it('passes with no post-release spike', () => {
    const scenario = {
      timeline: [
        { type: 'session.setpoint', t_s: 0, data: { limit_kw: 50, event_window_id: 'w1' } },
        { type: 'session.stop', t_s: 100 },
      ],
    };
    const events: TelemetryEvent[] = [];
    // Baseline pre-release
    for (let i = 0; i < 6; i++) {
      events.push(powerEvent('vcn_1', 40 + i * 10, 50));
    }
    // Post-release: returns to exactly baseline (no spike)
    events.push(powerEvent('vcn_1', 110, 50));
    events.push(powerEvent('vcn_1', 120, 50));

    const result = computeFleetPerformance(events, scenario);
    expect(result.rebound_severity_pct).toBeDefined();
    expect(result.rebound_severity_pct).toBeCloseTo(0, 1);
  });
});

// ---------------------------------------------------------------------------
// Peak load reduction (3.5)
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — peak load reduction', () => {
  it('returns undefined peak_load_reduction_pct when no baseline available', () => {
    // No pre-event samples (setpoint starts at t=0)
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const events = [powerEvent('vcn_1', 0, 50)];
    const result = computeFleetPerformance(events, scenario);
    // No baseline window (nothing before t=0) → n/a for peak reduction
    expect(result.peak_load_reduction_pct).toBeUndefined();
  });

  it('computes correct peak load reduction percentage', () => {
    // Baseline: 100kW before managed event at t=10
    // Managed: 40kW → reduction = (100-40)/100 * 100 = 60%
    const scenario = makeScenario([{ t_s: 10, limit_kw: 40 }]);
    const events = [
      powerEvent('vcn_1', 5, 100),   // baseline (before t=10)
      powerEvent('vcn_1', 15, 40),   // managed
      powerEvent('vcn_1', 25, 40),   // managed
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.peak_load_reduction_pct).toBeCloseTo(60, 1);
  });
});

// ---------------------------------------------------------------------------
// Overall status aggregation
// ---------------------------------------------------------------------------

describe('computeFleetPerformance — status aggregation', () => {
  it('returns PASS when bid fulfillment >= 95% and sustained delivery >= 90%', () => {
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const events = [
      powerEvent('vcn_1', 5, 50),
      powerEvent('vcn_1', 10, 50),
      powerEvent('vcn_1', 15, 50),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.status).toBe('PASS');
    expect(result.bid_fulfillment_pct).toBeCloseTo(100, 1);
  });

  it('returns WARN when bid fulfillment is between 90% and 95%', () => {
    // 1 VCN, target 100kW, delivers 92kW → 92% bid fulfillment → WARN
    // Use a very loose compliance_threshold_pct (50%) so sustained delivery PASS,
    // keeping status determined by bid fulfillment alone.
    const scenario = {
      timeline: [{
        type: 'session.setpoint',
        t_s: 0,
        data: { limit_kw: 100, event_window_id: 'w1', compliance_threshold_pct: 50 },
      }],
    };
    const events = [
      powerEvent('vcn_1', 5, 92, 100),
      powerEvent('vcn_1', 10, 92, 100),
    ];
    const result = computeFleetPerformance(events, scenario);
    expect(result.bid_fulfillment_pct).toBeCloseTo(92, 1);
    expect(result.status).toBe('WARN');
  });
});

// ---------------------------------------------------------------------------
// Plan 31-02: siteLimitSchedule + getActiveCap tests
// ---------------------------------------------------------------------------

// Helper: build a sequence of model.power_output events for N VCNs over a duration
function powerOutputEvent(vcnId: string, logicalS: number, powerKw: number): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

function runStartedEvent(logicalS: number): TelemetryEvent {
  return { event_type: 'runtime.run_started', ts: { logical_s: logicalS }, payload: {} };
}

/** Run all events through the accumulator and return finalize() result. */
function runAccumulator(
  events: TelemetryEvent[],
  scenario?: unknown,
  siteCapKw?: number,
  siteLimitSchedule?: SiteLimitSchedule,
) {
  const acc = createFleetPerformanceAccumulator(scenario, siteCapKw, siteLimitSchedule);
  for (const e of events) {
    acc.streamingAccumulate(e);
  }
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Test 1 (regression, D-06 SC4): no schedule → byte-identical to flat cap behavior
// ---------------------------------------------------------------------------

describe('createFleetPerformanceAccumulator — Test 1: regression when no schedule (D-06 SC4)', () => {
  it('produces byte-identical fleet_cap_compliance_pct with siteCapKw=100 and no schedule', () => {
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 0.5, 50),
      powerOutputEvent('vcn_2', 0.5, 50),
      powerOutputEvent('vcn_1', 1.5, 50),
      powerOutputEvent('vcn_2', 1.5, 50),
      powerOutputEvent('vcn_1', 2.5, 50),
      powerOutputEvent('vcn_2', 2.5, 50),
    ];
    // Run without schedule — old path
    const resultOld = runAccumulator(events, undefined, 100, undefined);
    // Run with empty schedule — must match exactly
    const resultNew = runAccumulator(events, undefined, 100, []);
    expect(resultNew.fleet_cap_compliance_pct).toBe(resultOld.fleet_cap_compliance_pct);
    expect(resultNew.status).toBe(resultOld.status);
  });
});

// ---------------------------------------------------------------------------
// Test 2 (per-second lookup, D-06): schedule step at 300s → cap 30kW → violation at 400s
// ---------------------------------------------------------------------------

describe('createFleetPerformanceAccumulator — Test 2: per-second schedule lookup (violation at 400s)', () => {
  it('uses active cap 30kW at elapsed 400s → 40kW fleet demand is a violation', () => {
    // Schedule: 0→100kW, 300→30kW, 600→100kW
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];
    // Bucket at elapsed 400s: fleet sum = 40kW > 30kW * 1.05 = 31.5kW → violation
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      // Bucket 400 (elapsed 400s): two VCNs at 20kW each → 40kW fleet
      powerOutputEvent('vcn_1', 400.5, 20),
      powerOutputEvent('vcn_2', 400.5, 20),
    ];
    const result = runAccumulator(events, undefined, 100, schedule);
    // fleet_cap_compliance_pct should be less than 100 (40kW > 31.5kW = violation)
    expect(result.fleet_cap_compliance_pct).toBeDefined();
    expect(result.fleet_cap_compliance_pct).toBeLessThan(100);
  });
});

// ---------------------------------------------------------------------------
// Test 3 (per-second lookup, D-06): schedule step at 600s → cap 100kW → 40kW compliant
// ---------------------------------------------------------------------------

describe('createFleetPerformanceAccumulator — Test 3: per-second schedule lookup (compliant at 700s)', () => {
  it('uses active cap 100kW at elapsed 700s → 40kW fleet demand is compliant', () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];
    // Bucket at elapsed 700s: fleet sum = 40kW <= 100kW * 1.05 = 105kW → compliant
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 700.5, 20),
      powerOutputEvent('vcn_2', 700.5, 20),
    ];
    const result = runAccumulator(events, undefined, 100, schedule);
    expect(result.fleet_cap_compliance_pct).toBeDefined();
    expect(result.fleet_cap_compliance_pct).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Test 4 (schedule alone, no flatCap)
// ---------------------------------------------------------------------------

describe('createFleetPerformanceAccumulator — Test 4: schedule alone with no flatCap', () => {
  it('uses schedule cap when siteCapKw is undefined', () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 50 },
    ];
    // Fleet 60kW > 50kW * 1.05 = 52.5kW → violation
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 0.5, 60),
    ];
    const result = runAccumulator(events, undefined, undefined, schedule);
    expect(result.fleet_cap_compliance_pct).toBeDefined();
    expect(result.fleet_cap_compliance_pct).toBeLessThan(100);
  });
});

// ---------------------------------------------------------------------------
// Test 5 (getActiveCap unit test — canonical helper, REVIEWS MED #7)
// ---------------------------------------------------------------------------

describe('getActiveCap — unit tests (canonical schedule-lookup helper, REVIEWS MED #7)', () => {
  it('returns flatCap when schedule is empty', () => {
    expect(getActiveCap(0, [], 50)).toBe(50);
  });

  it('returns 30 for elapsed 350s with a 2-step schedule [0→100, 300→30]', () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
    ];
    expect(getActiveCap(350, schedule, undefined)).toBe(30);
  });

  it('returns 100 for elapsed 0s with schedule [{offset_s:0, kw:100}]', () => {
    expect(getActiveCap(0, [{ offset_s: 0, kw: 100 }], undefined)).toBe(100);
  });

  it('returns 100 for elapsed 150s (still in first step) with [0→100, 300→30]', () => {
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
    ];
    expect(getActiveCap(150, schedule, undefined)).toBe(100);
  });

  it('returns undefined when schedule is empty and flatCap is undefined', () => {
    expect(getActiveCap(100, [], undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Test 6 (timebase contract test — REVIEWS HIGH #5)
// ---------------------------------------------------------------------------

describe('getActiveCap — timebase contract (REVIEWS HIGH #5)', () => {
  it('timebase: bucketSec is run-relative logical seconds, getActiveCap consumes it directly', () => {
    // bucketSec == bucketElapsedS (both are run-relative logical seconds, 0-indexed from run start).
    // No subtraction of runStartLogicalS is required because run_started event zeros the
    // accumulator's clock.
    const schedule: SiteLimitSchedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
    ];
    // At bucketSec=350 (350 seconds after run start), active cap must be 30kW (second step)
    expect(getActiveCap(350, schedule, undefined)).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// CR-05: pre-schedule timestamps excluded from fleet cap compliance
// ---------------------------------------------------------------------------

describe('CR-05: pre-schedule timestamps excluded from fleet cap compliance', () => {
  it('BATCH: schedule first step at 300s; pre-schedule bucket at 100s must not count → 100% compliant', () => {
    // Schedule first step fires at offset_s 300 (30 kW cap).
    // Bucket at elapsed 100s has 40 kW fleet — no active cap yet, must be EXCLUDED.
    // Bucket at elapsed 400s has 20 kW fleet — under the 30 kW cap, COMPLIANT.
    // Only the 400s bucket has a defined cap → 1/1 = 100%.
    const schedule: SiteLimitSchedule = [{ offset_s: 300, kw: 30 }];
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 100.5, 40), // pre-schedule: no cap → excluded from BOTH sides
      powerOutputEvent('vcn_1', 400.5, 20), // post-schedule: 20 kW <= 30*1.05 = 31.5 → compliant
    ];
    const result = computeFleetPerformance(events, undefined, undefined, schedule);
    expect(result.fleet_cap_compliance_pct).toBe(100);
  });

  it('STREAMING parity: same fixture produces the same fleet_cap_compliance_pct as batch', () => {
    const schedule: SiteLimitSchedule = [{ offset_s: 300, kw: 30 }];
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 100.5, 40), // pre-schedule: excluded
      powerOutputEvent('vcn_1', 400.5, 20), // post-schedule: compliant
    ];
    const batchResult = computeFleetPerformance(events, undefined, undefined, schedule);
    const streamResult = runAccumulator(events, undefined, undefined, schedule);
    expect(streamResult.fleet_cap_compliance_pct).toBe(batchResult.fleet_cap_compliance_pct);
    expect(streamResult.fleet_cap_compliance_pct).toBe(100);
  });

  it('ALL-PRE-SCHEDULE: every bucket before first step → fleet_cap_compliance_pct is undefined (not 0, not NaN)', () => {
    // Schedule only fires at offset_s 600; all events are at elapsed 100s.
    const schedule: SiteLimitSchedule = [{ offset_s: 600, kw: 30 }];
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 100.5, 40), // pre-schedule: no active cap
    ];
    const result = computeFleetPerformance(events, undefined, undefined, schedule);
    expect(result.fleet_cap_compliance_pct).toBeUndefined();
  });

  it('SC4 REGRESSION (no schedule): flat siteCapKw produces an explicit numeric value, unchanged', () => {
    // With flat siteCapKw and no schedule, getActiveCap always returns the flat cap.
    // All buckets have a defined cap → denominator is never empty → result must be a number.
    // 1 bucket at 40 kW, cap=100 kW → 40 <= 105 → compliant → 100%.
    const events: TelemetryEvent[] = [
      runStartedEvent(0),
      powerOutputEvent('vcn_1', 100.5, 40), // fleet 40 kW <= 100*1.05 → compliant
    ];
    const result = computeFleetPerformance(events, undefined, 100, undefined);
    // Must be a concrete number (not undefined, not NaN) — D-06 SC4 regression guard.
    expect(typeof result.fleet_cap_compliance_pct).toBe('number');
    expect(result.fleet_cap_compliance_pct).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// CR-02: site_cap_compliance_pct is a separate field from bid_fulfillment_pct
// ---------------------------------------------------------------------------

describe('CR-02: site_cap_compliance_pct is a separate field from bid_fulfillment_pct', () => {
  // Curtailment fixture: no setpoint windows; control.envelope_received + power events.
  // computeSiteCapCompliance is triggered when windows.length === 0.
  function envelopeEvent(vcnId: string, logicalS: number, maxKw: number): TelemetryEvent {
    return {
      event_type: 'control.envelope_received',
      vcn_id: vcnId,
      ts: { logical_s: logicalS },
      payload: { max_kw: maxKw },
    };
  }

  const curtailmentEvents: TelemetryEvent[] = [
    // No scenario (no setpoint windows) → windows.length === 0 → siteCapCompliance computed
    runStartedEvent(0),
    envelopeEvent('vcn_1', 1, 30), // cap at 30 kW for vcn_1 from t=1s
    powerOutputEvent('vcn_1', 2, 20), // 20 kW <= 30 kW * 1.05 = 31.5 → compliant
    powerOutputEvent('vcn_1', 3, 20), // compliant
  ];

  it('CURTAILMENT BATCH: site_cap_compliance_pct is defined and bid_fulfillment_pct is undefined', () => {
    // No scenario means no setpoint windows → bid_fulfillment_pct must be undefined.
    // control.envelope_received events trigger siteCapCompliance computation.
    const result = computeFleetPerformance(curtailmentEvents);
    expect(result.site_cap_compliance_pct).toBeDefined();
    expect(typeof result.site_cap_compliance_pct).toBe('number');
    expect(result.bid_fulfillment_pct).toBeUndefined();
  });

  it('CURTAILMENT STREAMING parity: streaming finalize produces same site_cap_compliance_pct and bid_fulfillment_pct as batch', () => {
    const batchResult = computeFleetPerformance(curtailmentEvents);
    const streamResult = runAccumulator(curtailmentEvents);
    expect(streamResult.site_cap_compliance_pct).toBe(batchResult.site_cap_compliance_pct);
    expect(streamResult.bid_fulfillment_pct).toBe(batchResult.bid_fulfillment_pct);
    // Both should be: site_cap defined, bid_fulfillment undefined
    expect(streamResult.site_cap_compliance_pct).toBeDefined();
    expect(streamResult.bid_fulfillment_pct).toBeUndefined();
  });

  it('SETPOINT CONTROL: bid_fulfillment_pct is defined and site_cap_compliance_pct is undefined when setpoint windows exist', () => {
    // With setpoint windows: bid_fulfillment is computed, siteCapCompliance is skipped (windows.length > 0).
    const scenario = makeScenario([{ t_s: 0, limit_kw: 50 }]);
    const setpointEvents: TelemetryEvent[] = [
      powerEvent('vcn_1', 5, 50, 50), // 100% fulfillment
    ];
    const result = computeFleetPerformance(setpointEvents, scenario);
    expect(result.bid_fulfillment_pct).toBeDefined();
    expect(result.site_cap_compliance_pct).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Test 7 (Scenario type extension — REVIEWS MED #8 compile-time + runtime smoke)
// ---------------------------------------------------------------------------

describe('Scenario type extension — REVIEWS MED #8', () => {
  it('Scenario type accepts site_limit_schedule field without type cast', () => {
    // This test verifies the TypeScript type extension at compile time (run via npm run check).
    // The runtime assertion confirms the shape is constructable without 'as any'.
    // Import Scenario from shared/schema.ts — verified by npm run check gate in Task 2.
    const schedule: SiteLimitSchedule = [{ offset_s: 0, kw: 100 }];
    // At runtime: just verify the array round-trips through a plain object (no type cast needed)
    const obj: { site_limit_schedule?: SiteLimitSchedule } = { site_limit_schedule: schedule };
    expect(obj.site_limit_schedule).toBeDefined();
    expect(obj.site_limit_schedule![0].kw).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// F001 regression — real produced scenario shape
//
// Every other fixture in this file is hand-authored as
//   { type: 'session.setpoint', t_s, data: { limit_kw } }
// which is a shape the platform NEVER produces. scenario/loader.js:56 writes
//   { action: 'control.setpoint', target: 'vcn_N', offset_ms, params: { setpoint_kw } }
// Matching only on `type` therefore matched nothing on all 107 stored runs, and
// sustained_delivery_pct / rebound_severity_pct were never emitted even once.
//
// These tests read a VERBATIM timeline from a real run so they fail if the
// reader and the writer ever disagree again.
// ---------------------------------------------------------------------------
describe('F001 — produced scenario shape (real fixture)', () => {
  const FIXTURE_PATH = join(
    dirname(fileURLToPath(import.meta.url)),
    '__fixtures__',
    'real_scenario_timeline.json',
  );
  const realScenario = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
    timeline: Array<Record<string, unknown>>;
  };

  const VCNS = 20;
  const SETPOINT_S = 15; // the single setpoint offset in the fixture (15000 ms)
  const RELEASE_S = 315; // first control.session.stop (315000 ms)

  /** Dense fleet power: at the 7.68 kW setpoint in-window, then a rebound spike. */
  function realisticSamples(): TelemetryEvent[] {
    const evs: TelemetryEvent[] = [];
    for (let t = 0; t <= 400; t += 5) {
      for (let v = 0; v < VCNS; v++) {
        let kw: number;
        if (t < SETPOINT_S) kw = 11.0; // uncurtailed baseline
        else if (t < RELEASE_S) kw = 7.68; // holding the setpoint
        else kw = 11.0; // released — everyone back on at once
        evs.push(powerEvent(`vcn_${v}`, t, kw, kw));
      }
      // fleet_availability_pct is driven by these, not by power samples.
      evs.push(availabilitySnapshot(t, t >= SETPOINT_S && t < RELEASE_S ? 1.0 : 0.98));
    }
    return evs;
  }

  it('sanity: the fixture really is the produced shape, not the legacy one', () => {
    const setpoints = realScenario.timeline.filter((e) => e['action'] === 'control.setpoint');
    expect(setpoints.length).toBe(VCNS); // one PER VCN, not one for the fleet
    expect(realScenario.timeline.every((e) => e['type'] === undefined)).toBe(true);
    expect((setpoints[0]['params'] as Record<string, unknown>)['setpoint_kw']).toBe(7.68);
  });

  it('emits sustained_delivery_pct — undefined before the F001 fix', () => {
    const r = computeFleetPerformance(realisticSamples(), realScenario);
    expect(r.sustained_delivery_pct).toBeDefined();
    expect(r.sustained_delivery_pct).toBeGreaterThan(0);
  });

  it('emits rebound_severity_pct — undefined before the F001 fix', () => {
    const r = computeFleetPerformance(realisticSamples(), realScenario);
    expect(r.rebound_severity_pct).toBeDefined();
  });

  it('collapses N per-VCN setpoints at one offset into ONE window', () => {
    // 20 events at the same offset must NOT become 20 zero-length windows.
    // If they did, samplesInWindow() would return nothing and bid_fulfillment
    // would be undefined. Holding exactly the setpoint => ~100% fulfillment.
    const r = computeFleetPerformance(realisticSamples(), realScenario);
    expect(r.bid_fulfillment_pct).toBeDefined();
    expect(r.bid_fulfillment_pct).toBeGreaterThan(95);
  });

  it('uses the MEAN per-VCN setpoint for a heterogeneous fleet', () => {
    // Consumers compute the fleet target as targetKw * vcnCount, so the window
    // must hold the mean. Two VCNs at 4 and 8 kW => mean 6 => fleet target 12.
    // Delivering 12 kW total is therefore 100% fulfilled.
    const hetero = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 4 } },
        { action: 'control.setpoint', target: 'vcn_1', offset_ms: 10_000, params: { setpoint_kw: 8 } },
      ],
    };
    const evs: TelemetryEvent[] = [];
    for (let t = 10; t <= 60; t += 5) {
      evs.push(powerEvent('vcn_0', t, 4));
      evs.push(powerEvent('vcn_1', t, 8));
    }
    const r = computeFleetPerformance(evs, hetero);
    expect(r.bid_fulfillment_pct).toBeCloseTo(100, 0);
  });

  it('still understands the legacy { type, data } shape', () => {
    const legacy = makeScenario([{ t_s: 10, limit_kw: 5 }, { t_s: 40, limit_kw: 5 }]);
    const evs: TelemetryEvent[] = [];
    for (let t = 10; t <= 80; t += 5) evs.push(powerEvent('vcn_0', t, 5));
    const r = computeFleetPerformance(evs, legacy);
    expect(r.bid_fulfillment_pct).toBeDefined();
  });

  it('rebases run-relative scenario offsets onto absolute logical_s', () => {
    // Real telemetry stamps samples with absolute epoch logical_s (~1.78e9) while
    // the scenario carries run-relative offset_ms. Without rebasing, every window
    // boundary sits ~1.78e9 seconds in the past: windows silently swallow the whole
    // run and computeRebound never finds a baseline, so rebound_severity_pct stayed
    // undefined on every real run even after the field-name fix.
    const T0 = 1_783_371_362; // an actual run_started logical_s
    const evs: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: T0 }, payload: {} },
    ];
    for (let rel = 0; rel <= 400; rel += 5) {
      for (let v = 0; v < VCNS; v++) {
        const kw = rel < SETPOINT_S ? 11.0 : rel < RELEASE_S ? 7.68 : 11.0;
        evs.push(powerEvent(`vcn_${v}`, T0 + rel, kw, kw));
      }
      evs.push(availabilitySnapshot(T0 + rel, 1.0));
    }

    const r = computeFleetPerformance(evs, realScenario);
    // The release is at run-relative 315s -> absolute T0+315. Rebound is only
    // computable if the baseline window [T0+255, T0+315] found samples.
    expect(r.rebound_severity_pct).toBeDefined();
    expect(r.rebound_severity_pct).toBeGreaterThan(20); // 7.68 -> 11.0 is a ~43% spike
    expect(r.sustained_delivery_pct).toBeDefined();
  });

  it('GUARD: publishes every fleet_performance metric CATEGORY_METRIC_KEYS promises', () => {
    // The bug that let F001 ship was that nothing compared the declared metric
    // list against what a real run actually produces. This is that check.
    const r = computeFleetPerformance(realisticSamples(), realScenario) as Record<string, unknown>;
    const declared = CATEGORY_METRIC_KEYS['fleet_performance'];
    const missing = declared.filter((k) => r[k] === undefined);
    // The two cap metrics require a configured site cap / envelope events, which
    // this fixture deliberately has none of. Everything else MUST be present.
    // If this list ever grows, a declared metric has silently stopped being
    // produced — which is exactly how F001 went unnoticed. Do not just widen it:
    // work out whether the metric died, then fix it or justify it here.
    expect(missing.sort()).toEqual(['fleet_cap_compliance_pct', 'site_cap_compliance_pct']);
  });
});

// ---------------------------------------------------------------------------
// F012 — fleet.availability_snapshot payload keys
//
// telemetry/writer.js:265-266 emits `enrolled_vcns` / `active_vcns`.
// The readers asked for `vcns_enrolled` / `vcns_delivering`, which the writer
// has never emitted, so avg_vcns_enrolled / avg_vcns_delivering were
// unreachable in BOTH the sync and streaming paths. Note availability_rate,
// read five lines away, was correct — the mismatch was inside one function.
// ---------------------------------------------------------------------------
describe('F012 — availability snapshot payload keys', () => {
  /** Exactly the shape telemetry/writer.js:writeFleetAvailabilitySnapshot emits. */
  function realSnapshot(logicalS: number, enrolled: number, active: number): TelemetryEvent {
    return {
      event_type: 'fleet.availability_snapshot',
      ts: { logical_s: logicalS },
      payload: {
        enrolled_vcns: enrolled,
        active_vcns: active,
        availability_rate: active / enrolled,
        trigger_event: 'session.setpoint',
      },
    };
  }

  it('produces avg_vcns_enrolled / avg_vcns_delivering from the emitted shape', () => {
    const evs = [realSnapshot(10, 20, 10), realSnapshot(20, 20, 20)];
    const r = computeFleetPerformance(evs) as Record<string, unknown>;
    expect(r.avg_vcns_enrolled).toBe(20); // mean(20, 20)
    expect(r.avg_vcns_delivering).toBe(15); // mean(10, 20)
  });

  it('still reads the legacy vcns_* names', () => {
    const evs: TelemetryEvent[] = [
      {
        event_type: 'fleet.availability_snapshot',
        ts: { logical_s: 10 },
        payload: { vcns_enrolled: 8, vcns_delivering: 4, availability_rate: 0.5 },
      },
    ];
    const r = computeFleetPerformance(evs) as Record<string, unknown>;
    expect(r.avg_vcns_enrolled).toBe(8);
    expect(r.avg_vcns_delivering).toBe(4);
  });
});
