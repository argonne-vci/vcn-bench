// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F044 — Sync/Streaming Parity Test for Category 4 (Energy).
 *
 * Contract: for the SAME `TelemetryEvent[]`, the SAME `scenario`, and the SAME
 * `BaselineInput`, the sync path
 *
 *     computeEnergy(events, scenario, baselineInput)            (energy.ts:731)
 *
 * and the streaming path
 *
 *     createEnergyAccumulator(scenario, baselineInput)          (energy.ts:460)
 *       fed event-by-event via streamingAccumulate(), then finalize()
 *
 * MUST return identical `EnergyResult` objects — same keys, same values. The
 * two paths are separate implementations of the same five metrics
 * (`sampling_fidelity_pct`,
 * `session_energy_throughput_kwh`, `energy_baseline_kwh`,
 * `curtailment_effectiveness_pct`, `scp_coverage_pct`) plus the Phase 32
 * diagnostics (`sessions_count`, `metered_kwh_total`, `vcns_enrolled`,
 * `vcns_with_scp_count`) and the rolled-up `status`. They have drifted before —
 * that is why F044 exists — so these tests compare WHOLE result objects with
 * `toEqual`, never a hand-picked subset.
 *
 * Follows the pattern of `responsiveness.parity.test.ts` and
 * `fleet_performance.parity.test.ts`: hand-built event builders, no fixtures.
 */

import { describe, it, expect } from 'vitest';
import { computeEnergy, createEnergyAccumulator } from './energy.js';
import type { BaselineInput } from './energy.js';
import type { EnergyResult, TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

function runStarted(logicalS: number): TelemetryEvent {
  return { event_type: 'runtime.run_started', ts: { logical_s: logicalS }, payload: {} };
}

function powerOutput(vcnId: string, logicalS: number, powerKw: number): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

function meterSample(
  vcnId: string,
  logicalS: number,
  powerKw: number,
  energyKwh: number,
): TelemetryEvent {
  return {
    event_type: 'model.meter_sample',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw, energy_kwh: energyKwh },
  };
}

function evModelConfig(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'session.ev_model_config',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { model_name: 'test_model', voltage_v: 240 },
  };
}

function energyAccumulator(
  vcnId: string,
  logicalS: number,
  deliveredKwh: number,
  meteredKwh: number,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { delivered_kwh: deliveredKwh, metered_kwh: meteredKwh },
  };
}

function scpReceived(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'SetChargingProfile' },
  };
}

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

// ---------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------

function runSync(
  events: TelemetryEvent[],
  scenario?: unknown,
  baselineInput?: BaselineInput,
): EnergyResult {
  return computeEnergy(events, scenario, baselineInput);
}

function runStreaming(
  events: TelemetryEvent[],
  scenario?: unknown,
  baselineInput?: BaselineInput,
): EnergyResult {
  const acc = createEnergyAccumulator(scenario, baselineInput);
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

/**
 * Guards against the failure mode `toEqual` alone would miss on an
 * index-signature type: a key emitted by one path and silently absent from the
 * other. `toEqual` ignores `undefined`-valued keys, so assert the key SETS too.
 */
function expectSameKeys(sync: EnergyResult, streaming: EnergyResult): void {
  expect(Object.keys(sync).sort()).toEqual(Object.keys(streaming).sort());
}

// ---------------------------------------------------------------------------
// Scenario A — multi-VCN curtailment run (happy path)
//
// Two fleet setpoint windows: w1 = [10, 30), w2 = [30, ∞).
// `runtime.run_started` at logical_s 0 so the F013 rebase is exercised but
// leaves the window boundaries where the timeline put them.
// ---------------------------------------------------------------------------

const CURTAILMENT_SCENARIO = {
  timeline: [
    { type: 'session.setpoint', t_s: 10, data: { limit_kw: 20, event_window_id: 'w1' } },
    { type: 'session.setpoint', t_s: 30, data: { limit_kw: 10, event_window_id: 'w2' } },
  ],
};

/**
 * Per-VCN min power step (metric 4.2):
 *   vcn_0  w1 {7.0, 7.4, 7.9} → 0.4   w2 {3.0, 3.3} → 0.3   → 0.3
 *   vcn_1  w1 {6.0, 6.6}      → 0.6   w2 {2.0, 2.8} → 0.8   → 0.6
 *   vcn_2  w1 {5.0, 5.2}      → 0.2                          → 0.2
 * median([0.2, 0.3, 0.6]) = 0.3 → PASS (< 0.5 kW).
 *
 * Meter series (metric 4.1): vcn_0 and vcn_1 declare `session.ev_model_config`
 * so they count as physics sessions; vcn_2 does not and is excluded. Each
 * physics VCN gets 4 samples, above the 3-sample floor.
 */
function buildCurtailmentEvents(): TelemetryEvent[] {
  return [
    runStarted(0),

    evModelConfig('vcn_0', 1),
    evModelConfig('vcn_1', 1),

    scpReceived('vcn_0', 9),
    scpReceived('vcn_1', 9),
    scpReceived('vcn_2', 9),
    scpReceived('vcn_0', 29), // duplicate VCN — Set semantics must not double-count

    // Window w1
    powerOutput('vcn_0', 11, 7.0),
    powerOutput('vcn_1', 11, 6.0),
    powerOutput('vcn_0', 12, 7.4),
    powerOutput('vcn_1', 12, 6.6),
    powerOutput('vcn_0', 13, 7.9),
    powerOutput('vcn_2', 14, 5.0),
    powerOutput('vcn_2', 15, 5.2),

    // Window w2
    powerOutput('vcn_0', 31, 3.0),
    powerOutput('vcn_1', 31, 2.0),
    powerOutput('vcn_0', 32, 3.3),
    powerOutput('vcn_1', 32, 2.8),

    // Reported MeterValues series
    meterSample('vcn_0', 0, 0.0, 0.0),
    meterSample('vcn_0', 10, 7.2, 0.01),
    meterSample('vcn_0', 20, 7.2, 0.03),
    meterSample('vcn_0', 30, 3.0, 0.05),
    meterSample('vcn_1', 0, 0.0, 0.0),
    meterSample('vcn_1', 10, 6.3, 0.009),
    meterSample('vcn_1', 20, 6.3, 0.026),
    meterSample('vcn_1', 30, 2.4, 0.04),
    // vcn_2 — no ev_model_config, so this stub series must be ignored by 4.1
    meterSample('vcn_2', 0, 0.0, 0.0),
    meterSample('vcn_2', 10, 5.1, 1.0),
    meterSample('vcn_2', 20, 5.1, 2.0),

    // Session totals
    energyAccumulator('vcn_0', 40, 0.05, 0.05),
    energyAccumulator('vcn_1', 40, 0.04, 0.039),
    energyAccumulator('vcn_2', 40, 0.03, 0.03),
  ];
}

/** Fleet mode: scenario-derived sessions, so both paths integrate the same envelope. */
const FLEET_BASELINE: BaselineInput = {
  sessions: [
    { vcnIndex: 0, arrival_ms: 0, departure_ms: 40_000 },
    { vcnIndex: 1, arrival_ms: 0, departure_ms: 40_000 },
    { vcnIndex: 2, arrival_ms: 10_000, departure_ms: 40_000 },
  ],
  maxPowerKwByVcn: [7.9, 6.6, 5.2],
  vcnCount: 3,
  bucketMs: 1000,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('F044 — Energy sync/streaming parity', () => {
  it('multi-VCN curtailment run: whole EnergyResult is identical', () => {
    const events = buildCurtailmentEvents();

    const sync = runSync(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);
    const streaming = runStreaming(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);

    // Full-object parity — every key the module produces, not a subset.
    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);

    // Sanity anchors so a jointly-broken pair cannot pass silently.
    expect(sync.status).toBe('PASS');
    expect(sync.session_energy_throughput_kwh).toBe(0.12);
    expect(sync.sessions_count).toBe(3);
    expect(sync.metered_kwh_total).toBe(0.119);
    expect(sync.vcns_enrolled).toBe(3);
    expect(sync.vcns_with_scp_count).toBe(3);
    expect(sync.scp_coverage_pct).toBe(100);
    expect(typeof sync.sampling_fidelity_pct).toBe('number');
    expect(typeof sync.energy_baseline_kwh).toBe('number');
    expect(typeof sync.curtailment_effectiveness_pct).toBe('number');
  });

  it('empty event array: both paths return the bare n/a result', () => {
    const sync = runSync([], CURTAILMENT_SCENARIO, FLEET_BASELINE);
    const streaming = runStreaming([], CURTAILMENT_SCENARIO, FLEET_BASELINE);

    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);
    expect(sync).toEqual({ status: 'n/a' });
  });

  it('baseline absent vs present: parity holds in both configurations', () => {
    const events = buildCurtailmentEvents();

    const syncNoBaseline = runSync(events, CURTAILMENT_SCENARIO, undefined);
    const streamNoBaseline = runStreaming(events, CURTAILMENT_SCENARIO, undefined);

    expectSameKeys(syncNoBaseline, streamNoBaseline);
    expect(streamNoBaseline).toEqual(syncNoBaseline);

    // Without BaselineInput the three Phase 27 fields degrade to null and the
    // coverage diagnostics drop out — assert that, so the argument is proven
    // to be load-bearing rather than ignored by both paths alike.
    expect(syncNoBaseline.energy_baseline_kwh).toBeNull();
    expect(syncNoBaseline.curtailment_effectiveness_pct).toBeNull();
    expect(syncNoBaseline.scp_coverage_pct).toBeNull();
    expect(syncNoBaseline.vcns_enrolled).toBeUndefined();

    const syncWithBaseline = runSync(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);
    expect(syncWithBaseline.energy_baseline_kwh).not.toBeNull();
    expect(syncWithBaseline.scp_coverage_pct).toBe(100);
  });

  it('scenario absent (no setpoint windows): parity holds and coverage is not graded', () => {
    const events = buildCurtailmentEvents();

    const sync = runSync(events, undefined, FLEET_BASELINE);
    const streaming = runStreaming(events, undefined, FLEET_BASELINE);

    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);

    // No windows → coverage is not graded because the scenario never
    // requested curtailment (F137 intent gate).
    expect(sync.scp_coverage_pct).toBe(100);
    expect(sync.status).toBe('PASS'); // throughput alone
  });

  it('partial SCP coverage grades the same in both paths', () => {
    // Drop vcn_2's SetChargingProfile → 2/3 = 66.67% coverage → FAIL (< 80).
    const events = buildCurtailmentEvents().filter(
      (e) => !(e.event_type === 'adapter.msg_received' && e.vcn_id === 'vcn_2'),
    );

    const sync = runSync(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);
    const streaming = runStreaming(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);

    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);
    expect(sync.scp_coverage_pct).toBeCloseTo(66.67, 2);
    expect(sync.vcns_with_scp_count).toBe(2);
    expect(sync.status).toBe('FAIL');
  });

  it('no energy accumulators: throughput drops out of both results identically', () => {
    const events = buildCurtailmentEvents().filter(
      (e) => e.event_type !== 'session.energy_accumulator',
    );

    const sync = runSync(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);
    const streaming = runStreaming(events, CURTAILMENT_SCENARIO, FLEET_BASELINE);

    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);
    expect(sync.session_energy_throughput_kwh).toBeUndefined();
    expect(sync.sessions_count).toBeUndefined();
    expect(sync.curtailment_effectiveness_pct).toBeNull();
  });

  /**
   * PARITY MISMATCH — FIXED (F151). Kept as the regression guard.
   *
   * CSMS-Injection mode is `baselineInput.sessions === []`. The streaming path
   * substituted sessions derived from `vcn.state_transition`, so it produced a
   * real `energy_baseline_kwh` and a real `curtailment_effectiveness_pct`.
   * `computeEnergy` had no such branch — it passed `baselineInput` straight to
   * `computeBaselineKwh`, which returns null on an empty `sessions` array. The
   * same run was therefore graded for curtailment or not, depending only on
   * whether its telemetry file crossed the streaming threshold.
   *
   * Both paths now share one `createSessionCollector`.
   */
  it(
    'CSMS-Injection mode (empty baseline sessions + state transitions) matches',
    () => {
      const csmsBaseline: BaselineInput = {
        sessions: [],
        maxPowerKwByVcn: [7.9, 6.6, 5.2],
        vcnCount: 3,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        ...buildCurtailmentEvents(),
        stateTransition('vcn_0', 0, 'ENROLLED', 'ACTIVE'),
        stateTransition('vcn_1', 0, 'ENROLLED', 'ACTIVE'),
        stateTransition('vcn_2', 10, 'ENROLLED', 'ACTIVE'),
        stateTransition('vcn_0', 40, 'ACTIVE', 'FINISHING'),
        stateTransition('vcn_1', 40, 'ACTIVE', 'FINISHING'),
        stateTransition('vcn_2', 40, 'ACTIVE', 'FINISHING'),
      ];

      const sync = runSync(events, CURTAILMENT_SCENARIO, csmsBaseline);
      const streaming = runStreaming(events, CURTAILMENT_SCENARIO, csmsBaseline);

      expectSameKeys(sync, streaming);
      expect(streaming).toEqual(sync);
    },
  );

  /**
   * Companion to the case above: pins the EXACT agreed values, so that "both
   * paths return null" could never pass for parity. The numbers are the ones the
   * streaming path produced before the fix; the sync path now reaches them too.
   */
  it('CSMS-Injection mode derives the same baseline on both paths', () => {
    const csmsBaseline: BaselineInput = {
      sessions: [],
      maxPowerKwByVcn: [7.9, 6.6, 5.2],
      vcnCount: 3,
      bucketMs: 1000,
    };

    const events: TelemetryEvent[] = [
      ...buildCurtailmentEvents(),
      stateTransition('vcn_0', 0, 'ENROLLED', 'ACTIVE'),
      stateTransition('vcn_1', 0, 'ENROLLED', 'ACTIVE'),
      stateTransition('vcn_2', 10, 'ENROLLED', 'ACTIVE'),
      stateTransition('vcn_0', 40, 'ACTIVE', 'FINISHING'),
      stateTransition('vcn_1', 40, 'ACTIVE', 'FINISHING'),
      stateTransition('vcn_2', 40, 'ACTIVE', 'FINISHING'),
    ];

    const sync = runSync(events, CURTAILMENT_SCENARIO, csmsBaseline);
    const streaming = runStreaming(events, CURTAILMENT_SCENARIO, csmsBaseline);

    // Absolute values, not just equality — two nulls are not parity.
    expect(sync.energy_baseline_kwh).toBeCloseTo(0.204, 3);
    expect(streaming.energy_baseline_kwh).toBeCloseTo(0.204, 3);
    expect(sync.curtailment_effectiveness_pct).toBeCloseTo(41.18, 2);
    expect(streaming.curtailment_effectiveness_pct).toBeCloseTo(41.18, 2);

    expectSameKeys(sync, streaming);
    expect(streaming).toEqual(sync);
  });
});
