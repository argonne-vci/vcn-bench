// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 4 — Energy
 * Tests createEnergyAccumulator() factory and its streamingAccumulate()+finalize() methods.
 */

import { describe, it, expect } from 'vitest';
import { createEnergyAccumulator } from './energy.js';
import { computeEnergy } from './energy.js';
import type { TelemetryEvent } from './types.js';
import type { BaselineInput } from './energy.js';

// ---------------------------------------------------------------------------
// Event builder helpers
// ---------------------------------------------------------------------------

function makeEnergyAccumulatorEvent(
  vcnId: string,
  deliveredKwh: number,
  meteredKwh: number,
  logicalS = 100.0,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      delivered_kwh: deliveredKwh,
      metered_kwh: meteredKwh,
    },
  };
}

function makePowerOutput(
  vcnId: string,
  powerKw: number,
  logicalS = 10.0,
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

/** One reported MeterValues sample: instantaneous power + register reading (F136). */
function makeMeterSample(
  vcnId: string,
  logicalS: number,
  powerKw: number,
  energyKwh: number,
): TelemetryEvent {
  return {
    event_type: 'model.meter_sample',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw, energy_kwh: energyKwh, setpoint_kw: 0 },
  };
}

/** Marks a VCN as physics-backed, gating it into sampling fidelity (F136). */
function makeEvModelConfig(vcnId: string): TelemetryEvent {
  return {
    event_type: 'session.ev_model_config',
    vcn_id: vcnId,
    ts: { logical_s: 0 },
    payload: { model_name: 'test_model' },
  };
}

/** Build a simple scenario with one setpoint window [t=10, open-ended) at 5 kW */
function makeScenario(limitKw = 5.0, tStartS = 10.0) {
  return {
    timeline: [
      {
        type: 'session.setpoint',
        t_s: tStartS,
        data: { event_window_id: 'window_1', limit_kw: limitKw },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Helper: feed events through streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(events: TelemetryEvent[], scenario?: unknown, baselineInput?: BaselineInput) {
  const acc = createEnergyAccumulator(scenario, baselineInput);
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Additional event builder helpers (for Phase 27 baseline metric tests)
// ---------------------------------------------------------------------------

/** Build an adapter.msg_received SetChargingProfile event for a VCN. */
function scpReceivedEvent(vcnId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'SetChargingProfile' },
  };
}

/**
 * Build a vcn.state_transition event.
 * IMPORTANT: preserves the case of input strings so Behavior Test 7 can pass lowercase
 * values and prove .toUpperCase() normalization mirrors metrics/reliability.ts:65-66.
 */
function stateTransitionEvent(
  vcnId: string,
  fromState: string,
  toState: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { from_state: fromState, to_state: toState },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createEnergyAccumulator', () => {
  // -------------------------------------------------------------------------
  // Empty stream
  // -------------------------------------------------------------------------

  it('returns { status: "n/a" } for empty event stream', () => {
    const result = streamAccumulate([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } for events with no energy-relevant data', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = streamAccumulate(events);
    expect(result.status).toBe('n/a');
  });

  // -------------------------------------------------------------------------
  // Identity test: streaming accumulator == computeEnergy() on same events
  // -------------------------------------------------------------------------

  it('identity: matches computeEnergy() for session.energy_accumulator events', () => {
    const events: TelemetryEvent[] = [
      makeEnergyAccumulatorEvent('vcn_0', 10.0, 10.5, 100),
      makeEnergyAccumulatorEvent('vcn_1', 8.0, 8.2, 101),
      makeEnergyAccumulatorEvent('vcn_2', 5.0, 4.9, 102),
    ];

    const streaming = streamAccumulate(events);
    const inmem = computeEnergy(events);

    expect(streaming).toEqual(inmem);
  });

  it('identity: matches computeEnergy() with scenario setpoint windows and power output events', () => {
    const scenario = makeScenario(5.0, 10.0);
    const events: TelemetryEvent[] = [
      // Power outputs in the setpoint window
      makePowerOutput('vcn_0', 5.0, 11.0),
      makePowerOutput('vcn_0', 5.1, 12.0),
      makePowerOutput('vcn_0', 4.9, 13.0),
      makePowerOutput('vcn_1', 5.0, 11.0),
      makePowerOutput('vcn_1', 5.2, 12.0),
      // Energy accumulators
      makeEnergyAccumulatorEvent('vcn_0', 9.5, 9.6, 200),
      makeEnergyAccumulatorEvent('vcn_1', 8.0, 8.1, 201),
    ];

    const streaming = streamAccumulate(events, scenario);
    const inmem = computeEnergy(events, scenario);

    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Meter accuracy (4.1)
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Sampling fidelity (4.1) — F136, replaced meter accuracy
  //
  // Both paths fold through the SAME accumulateMeterSample, so parity is by
  // construction; these assert it anyway, because F044 exists precisely
  // because two implementations of this category drifted before.
  // -------------------------------------------------------------------------

  it('sampling fidelity: flat power reconstructs exactly → 100, parity with sync', () => {
    const events: TelemetryEvent[] = [
      makeEvModelConfig('vcn_0'),
      makeMeterSample('vcn_0', 0, 10, 0),
      makeMeterSample('vcn_0', 10, 10, 0.02778),
      makeMeterSample('vcn_0', 20, 10, 0.05556),
      makeEnergyAccumulatorEvent('vcn_0', 0.05556, 0.05556, 100),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeEnergy(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.sampling_fidelity_pct).toBeCloseTo(100.0, 1);
  });

  it('sampling fidelity: a step between samples reads 75, and does NOT change status', () => {
    // Mutation check for the F136 decision: pushing fidelity into `statuses`
    // in the streaming path turns this PASS into something else.
    const events: TelemetryEvent[] = [
      makeEvModelConfig('vcn_0'),
      makeMeterSample('vcn_0', 0, 0, 0),
      makeMeterSample('vcn_0', 10, 10, 0.02778),
      makeMeterSample('vcn_0', 20, 10, 0.05556),
      makeEnergyAccumulatorEvent('vcn_0', 0.05556, 0.05556, 100),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeEnergy(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.sampling_fidelity_pct).toBeCloseTo(75.0, 0);
    expect(streaming.status).toBe('PASS');
  });

  it('sampling fidelity: stub VCNs (no ev_model_config) are excluded, parity with sync', () => {
    const events: TelemetryEvent[] = [
      makeEvModelConfig('vcn_0'),
      makeMeterSample('vcn_0', 0, 10, 0),
      makeMeterSample('vcn_0', 10, 10, 0.02778),
      makeMeterSample('vcn_0', 20, 10, 0.05556),
      // Stub: register unrelated to reported power — the 22592% shape.
      makeMeterSample('vcn_1', 0, 0, 0),
      makeMeterSample('vcn_1', 10, 10, 0.001),
      makeMeterSample('vcn_1', 20, 10, 0.002),
      makeEnergyAccumulatorEvent('vcn_0', 0.05556, 0.05556, 100),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeEnergy(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.sampling_fidelity_pct).toBeCloseTo(100.0, 1);
  });

  // -------------------------------------------------------------------------
  // Session energy throughput (4.3)
  // -------------------------------------------------------------------------

  it('session energy throughput: sum of delivered kWh across sessions', () => {
    const events: TelemetryEvent[] = [
      makeEnergyAccumulatorEvent('vcn_0', 10.0, 10.0, 100),
      makeEnergyAccumulatorEvent('vcn_1', 8.0, 8.0, 101),
      makeEnergyAccumulatorEvent('vcn_2', 5.0, 5.0, 102),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeEnergy(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.session_energy_throughput_kwh).toBeCloseTo(23.0, 3);
  });

});

// ---------------------------------------------------------------------------
// Phase 27 baseline metrics parity tests (ENRG-01, D-08, REVIEWS MEDIUM item 9)
// ---------------------------------------------------------------------------

describe('createEnergyAccumulator — baseline metrics parity', () => {
  // =========================================================================
  // Fleet-mode parity (baselineInput.sessions pre-populated)
  // REVIEWS MEDIUM item 9 — SEPARATE fleet-mode fixture
  // =========================================================================

  describe('fleet-mode parity (baselineInput.sessions pre-populated)', () => {
    it('Parity Test 1: streaming fields equal sync fields for fleet-mode fixture', () => {
      // Fleet-mode: sessions is pre-populated — streaming uses ONLY these sessions.
      // vcn_0 plugged in for 1 hour at 11 kW → baseline ≈ 11 kWh.
      const baselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('vcn_0', 8.0, 8.0, 100),  // delivered_kwh=8 → actual
        scpReceivedEvent('vcn_0', 10.0),
      ];

      // Sync path: computeEnergy receives the same baselineInput directly
      const syncResult = computeEnergy(events, undefined, baselineInput);
      // Streaming path: baselineInput injected at construction time
      const streamResult = streamAccumulate(events, undefined, baselineInput);

      expect(streamResult.energy_baseline_kwh).toBe(syncResult.energy_baseline_kwh);
      expect(streamResult.curtailment_effectiveness_pct).toBe(syncResult.curtailment_effectiveness_pct);
      expect(streamResult.scp_coverage_pct).toBe(syncResult.scp_coverage_pct);
      expect(streamResult.status).toBe(syncResult.status);
    });
  });

  // =========================================================================
  // CSMS-Injection-mode parity (baselineInput.sessions empty, derived from state_transitions)
  // REVIEWS MEDIUM item 9 — SEPARATE CSMS-Injection-mode fixture
  // =========================================================================

  describe('CSMS-Injection-mode parity (baselineInput.sessions empty, derived from state_transitions)', () => {
    it('Parity Test 2: streaming fields equal sync fields for CSMS-Injection-mode fixture', () => {
      // CSMS Injection mode: sessions is EMPTY — streaming derives sessions from state_transition events.
      // vcn_0: ENROLLED→ACTIVE at t=10s, ACTIVE→STOPPED at t=70s → session {arrival_ms:10000, departure_ms:70000}
      const baselineInputEmpty: BaselineInput = {
        sessions: [],
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        stateTransitionEvent('vcn_0', 'ENROLLED', 'ACTIVE', 10),
        stateTransitionEvent('vcn_0', 'ACTIVE', 'STOPPED', 70),
        makeEnergyAccumulatorEvent('vcn_0', 0.05, 0.05, 80),
        scpReceivedEvent('vcn_0', 5.0),
      ];

      // Streaming path: streaming derives session from state_transitions, builds CSMS-injection baseline
      const streamResult = streamAccumulate(events, undefined, baselineInputEmpty);

      // Sync path comparison: manually construct the same session the streaming path derived
      // (simulates what score.ts Plan 04 would do if deriving sessions from state_transitions on the sync path)
      const derivedBaselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 10_000, departure_ms: 70_000 }],
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };
      const syncResult = computeEnergy(events, undefined, derivedBaselineInput);

      expect(streamResult.energy_baseline_kwh).toBe(syncResult.energy_baseline_kwh);
      expect(streamResult.curtailment_effectiveness_pct).toBe(syncResult.curtailment_effectiveness_pct);
      expect(streamResult.scp_coverage_pct).toBe(syncResult.scp_coverage_pct);
      expect(streamResult.status).toBe(syncResult.status);
    });
  });

  // =========================================================================
  // Streaming-specific behavior tests
  // =========================================================================

  describe('streaming behavior', () => {
    it('Parity Test 3 (empty stream): both paths return { status: "n/a" } with 3 new fields ABSENT', () => {
      // Both sync and streaming paths must return exactly { status: 'n/a' } with NO other fields.
      // This proves the 3 new Phase 27 fields are absent (not null) when the early-return fires (D-06).
      const syncResult = computeEnergy([]);
      const streamResult = streamAccumulate([]);
      // Strict toEqual checks no extra keys exist
      expect(syncResult).toEqual({ status: 'n/a' });
      expect(streamResult).toEqual({ status: 'n/a' });
    });

    it('Behavior Test 4 (mode-exclusive fleet-mode ignores state_transitions): fleet sessions used exclusively', () => {
      // REVIEWS HIGH item 3 — mode-exclusive: fleet-mode selection ignores state_transition-derived sessions.
      // Fleet-mode: 1 session (vcn_0, 1 hour at 11 kW) pre-populated.
      // Stream also includes state_transition events for vcn_1 (ENROLLED→ACTIVE→STOPPED).
      // In fleet mode, vcn_1 state_transition sessions are collected internally but IGNORED at finalize().
      const baselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
        maxPowerKwByVcn: [11, 11],
        vcnCount: 2,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('vcn_0', 5.0, 5.0, 100),
        // These state_transition events would contribute a second session in CSMS Injection mode
        stateTransitionEvent('vcn_1', 'ENROLLED', 'ACTIVE', 100),
        stateTransitionEvent('vcn_1', 'ACTIVE', 'STOPPED', 200),
      ];

      const streamResult = streamAccumulate(events, undefined, baselineInput);

      // Fleet mode: uses ONLY the 1 pre-populated session → baseline from ONE 1-hour session at 11 kW ≈ 11 kWh
      // If double-counting occurred, baseline would be ~11 + small ≈ double, but it must be ~11 kWh only.
      const syncResultFleet = computeEnergy(events, undefined, baselineInput);
      expect(streamResult.energy_baseline_kwh).toBe(syncResultFleet.energy_baseline_kwh);
      // Confirm the value is approximately 11 kWh (ONE session worth)
      expect(streamResult.energy_baseline_kwh).toBeCloseTo(11, 0);
    });

    it('Behavior Test 5 (SCP dedup): 3 events for same VCN → Set size 1 → 50% coverage (vcnCount=2)', () => {
      const baselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
        maxPowerKwByVcn: [11, 11],
        vcnCount: 2,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('vcn_0', 8.0, 8.0, 100),
        // 3 SCP events for vcn_0 (same VCN) — Set dedup ensures size=1, not 3
        scpReceivedEvent('vcn_0', 10.0),
        scpReceivedEvent('vcn_0', 11.0),
        scpReceivedEvent('vcn_0', 12.0),
      ];

      const streamResult = streamAccumulate(events, undefined, baselineInput);
      // 1 distinct VCN out of vcnCount=2 → 50%
      expect(streamResult.scp_coverage_pct).toBe(50);
    });

    it('Behavior Test 6 (multi-session CSMS Injection): two ACTIVE periods → two sessions in collectedSessions', () => {
      // vcn_0 goes ENROLLED→ACTIVE at t=10 (30s session), ACTIVE→ENROLLED at t=40,
      // then ENROLLED→ACTIVE at t=100 (30s session), ACTIVE→STOPPED at t=130.
      // Both sessions should be collected (each 30s at 11 kW).
      const baselineInput: BaselineInput = {
        sessions: [],  // CSMS Injection mode
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('vcn_0', 0.5, 0.5, 150),
        stateTransitionEvent('vcn_0', 'ENROLLED', 'ACTIVE', 10),
        stateTransitionEvent('vcn_0', 'ACTIVE', 'ENROLLED', 40),   // departure (30s session)
        stateTransitionEvent('vcn_0', 'ENROLLED', 'ACTIVE', 100),  // re-activation
        stateTransitionEvent('vcn_0', 'ACTIVE', 'STOPPED', 130),   // departure (30s session)
      ];

      const streamResult = streamAccumulate(events, undefined, baselineInput);

      // Two 30-second sessions at 11 kW: 2 × (30s × 11 kW / 3600) ≈ 0.183 kWh baseline
      // Single 30-second session: 0.0917 kWh — two sessions must give ≈ 2× that value
      const singleSessionBaseline: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 30_000 }],
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };
      const singleResult = computeEnergy(events, undefined, singleSessionBaseline);
      // Two sessions should yield approximately double the single-session baseline
      expect(streamResult.energy_baseline_kwh).toBeGreaterThan(singleResult.energy_baseline_kwh! * 1.5);
      expect(streamResult.energy_baseline_kwh).toBeCloseTo(0.183, 2);
    });

    it('Behavior Test 7 (mixed-case normalization): lowercase state values derive session identically to uppercase', () => {
      // REVIEWS HIGH item 4 — case normalization matches metrics/reliability.ts:65-66 stateOf helper.
      // Pass lowercase 'enrolled', 'active', 'stopped' — must derive same session as uppercase.
      const baselineInput: BaselineInput = {
        sessions: [],  // CSMS Injection mode
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };

      const eventsLowercase: TelemetryEvent[] = [
        stateTransitionEvent('vcn_0', 'enrolled', 'active', 10),   // lowercase — runtime-emitted format
        stateTransitionEvent('vcn_0', 'active', 'stopped', 70),    // lowercase — runtime-emitted format
        makeEnergyAccumulatorEvent('vcn_0', 0.05, 0.05, 80),
      ];

      // Expected: same derived session {vcnIndex:0, arrival_ms:10000, departure_ms:70000}
      // as Parity Test 2 which used uppercase — the .toUpperCase() normalization must work
      const streamResultLowercase = streamAccumulate(eventsLowercase, undefined, baselineInput);

      // Compare to uppercase version from Parity Test 2 (same session, different case)
      const eventsUppercase: TelemetryEvent[] = [
        stateTransitionEvent('vcn_0', 'ENROLLED', 'ACTIVE', 10),
        stateTransitionEvent('vcn_0', 'ACTIVE', 'STOPPED', 70),
        makeEnergyAccumulatorEvent('vcn_0', 0.05, 0.05, 80),
      ];
      const streamResultUppercase = streamAccumulate(eventsUppercase, undefined, baselineInput);

      expect(streamResultLowercase.energy_baseline_kwh).toBe(streamResultUppercase.energy_baseline_kwh);
    });

    it('Behavior Test 9 (unparseable vcn_id): non-vcn_N vcn_id skipped without error', () => {
      // T-27-03-02: regex /^vcn_(\d+)$/ gate prevents non-vcn_N IDs from pushing to collectedSessions.
      // 'weird_target' records in sessionArrivalByVcn but is silently skipped at departure.
      // In CSMS Injection mode with no valid sessions: energy_baseline_kwh is null.
      const baselineInput: BaselineInput = {
        sessions: [],  // CSMS Injection mode
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('weird_target', 5.0, 5.0, 100),
        stateTransitionEvent('weird_target', 'ENROLLED', 'ACTIVE', 10),
        stateTransitionEvent('weird_target', 'ACTIVE', 'STOPPED', 70),
      ];

      // Must not throw; energy_baseline_kwh is null because no valid vcn_N sessions were collected
      const streamResult = streamAccumulate(events, undefined, baselineInput);
      expect(streamResult.energy_baseline_kwh).toBeNull();
    });

    it('Behavior Test 10 (reproducibility): two identical accumulator runs produce identical results', () => {
      // REVIEWS MEDIUM item 10 + ROADMAP success criterion #2 — streaming edition.
      // Run createEnergyAccumulator twice with identical inputs, assert identical results.
      const baselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
        maxPowerKwByVcn: [11],
        vcnCount: 2,
        bucketMs: 1000,
      };

      const events: TelemetryEvent[] = [
        makeEnergyAccumulatorEvent('vcn_0', 8.0, 8.0, 100),
        scpReceivedEvent('vcn_0', 10.0),
        scpReceivedEvent('vcn_1', 11.0),
      ];

      // Run 1
      const acc1 = createEnergyAccumulator(undefined, baselineInput);
      for (const e of events) acc1.streamingAccumulate(e);
      const streamResult1 = acc1.finalize();

      // Run 2 — identical inputs, fresh accumulator instance
      const acc2 = createEnergyAccumulator(undefined, baselineInput);
      for (const e of events) acc2.streamingAccumulate(e);
      const streamResult2 = acc2.finalize();

      // Strict .toBe() (not .toBeCloseTo) — no PRNG/Date.now leak allowed (REVIEWS MEDIUM item 10)
      expect(streamResult2.energy_baseline_kwh).toBe(streamResult1.energy_baseline_kwh);
      expect(streamResult2.curtailment_effectiveness_pct).toBe(streamResult1.curtailment_effectiveness_pct);
      expect(streamResult2.scp_coverage_pct).toBe(streamResult1.scp_coverage_pct);
      // Byte-identical serialization proves complete determinism (matches sync-path Test L)
      expect(JSON.stringify(streamResult2)).toBe(JSON.stringify(streamResult1));
    });
  });
});

// ─── F137: sync↔streaming parity for the new scp_coverage_pct verdict ─────────
//
// The streaming path needed the mode-exclusive baseline block HOISTED above the
// statuses array so coverage could contribute. Selection logic is unchanged, but
// a hoist is exactly the kind of edit that silently desyncs the two paths — and
// F044 already records that energy has no parity test, which is the mechanism by
// which the two implementations drift. This is that test for this metric.
describe('energy sync↔streaming parity — scp_coverage_pct verdict (F137)', () => {
  const fixture = (vcnTotal: number, withScp: number) => {
    const baselineInput: BaselineInput = {
      sessions: Array.from({ length: vcnTotal }, (_, i) => ({
        vcnIndex: i, arrival_ms: 0, departure_ms: 3_600_000,
      })),
      maxPowerKwByVcn: Array.from({ length: vcnTotal }, () => 11),
      vcnCount: vcnTotal,
      bucketMs: 1000,
    };
    const events: TelemetryEvent[] = [];
    for (let i = 0; i < vcnTotal; i++) {
      events.push(makeEnergyAccumulatorEvent(`vcn_${i}`, 5, 5, 3600));
    }
    for (let i = 0; i < withScp; i++) events.push(scpReceivedEvent(`vcn_${i}`, 10));
    // Coverage is graded only when the SCENARIO asks for curtailment.
    const scenario = {
      timeline: [{ action: 'control.setpoint', t_s: 100, params: { setpoint_kw: 5 } }],
    };
    return { events, baselineInput, scenario };
  };

  for (const [label, total, scp] of [
    ['0.6% — the archived 1000vcn-pass case', 1000, 6],
    ['79% — FAIL band', 100, 79],
    ['80% — WARN boundary', 100, 80],
    ['95% — PASS boundary', 100, 95],
    ['100% — full coverage', 100, 100],
  ] as Array<[string, number, number]>) {
    it(`agrees at ${label}`, () => {
      const { events, baselineInput, scenario } = fixture(total, scp);
      const sync = computeEnergy(events, scenario, baselineInput);
      const stream = streamAccumulate(events, scenario, baselineInput);
      expect(stream.status).toBe(sync.status);
      expect(stream.scp_coverage_pct).toBe(sync.scp_coverage_pct);
    });
  }

  it('agrees that a scenario without setpoints gets no coverage verdict', () => {
    // Both paths must agree that intent, not baseline presence, is the gate.
    const { events } = fixture(100, 0);
    const sync = computeEnergy(events, undefined, undefined);
    const stream = streamAccumulate(events, undefined, undefined);
    expect(stream.status).toBe(sync.status);
    expect(sync.status).not.toBe('FAIL');
  });
});
