// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { computeEnergy } from './energy.js';
import type { BaselineInput } from './energy.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function powerEvent(
  vcnId: string,
  logicalS: number,
  powerKw: number,
): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

function energyAccumulatorEvent(
  vcnId: string,
  logicalS: number,
  deliveredKwh: number,
  meteredKwh: number,
): TelemetryEvent {
  return {
    event_type: 'session.energy_accumulator',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: {
      delivered_kwh: deliveredKwh,
      metered_kwh: meteredKwh,
      session_energy_kwh: deliveredKwh,
    },
  };
}

/**
 * One reported MeterValues sample. `energyKwh` is the
 * Energy.Active.Import.Register reading; `powerKw` is the INSTANTANEOUS
 * Power.Active.Import reading (adapters/ocpp16j/physics_integration.ts:556,:564).
 */
function meterSampleEvent(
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

/**
 * Marks a VCN as physics-backed. Emitted once per VCN at session start, and
 * only when a simulator was created (adapters/ocpp16j/index.ts:620).
 */
function evModelConfigEvent(vcnId: string): TelemetryEvent {
  return {
    event_type: 'session.ev_model_config',
    vcn_id: vcnId,
    ts: { logical_s: 0 },
    payload: { model_name: 'test_model' },
  };
}

/** Build a SetChargingProfile adapter.msg_received event for a VCN. */
function scpReceivedEvent(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action: 'SetChargingProfile' },
  };
}

/** Build a minimal scenario with setpoint windows. */
function makeScenario(
  windows: Array<{ t_s: number; limit_kw: number }>,
) {
  return {
    timeline: windows.map((w, i) => ({
      type: 'session.setpoint',
      t_s: w.t_s,
      data: {
        limit_kw: w.limit_kw,
        event_window_id: `window_${i + 1}`,
      },
    })),
  };
}

// ---------------------------------------------------------------------------
// Empty events
// ---------------------------------------------------------------------------

describe('computeEnergy — empty events', () => {
  it('returns { status: "n/a" } when no events', () => {
    const result = computeEnergy([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } when only irrelevant events', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = computeEnergy(events);
    expect(result.status).toBe('n/a');
  });
});

// ---------------------------------------------------------------------------
// Reporting sampling fidelity (4.1) — F136
//
// Replaced `meter_accuracy_pct`, whose tests all asserted a number that was
// structurally 1.0 (metered and delivered are the same register). These
// exercise the two things that can actually be got wrong: which window the
// truth is taken over, and which VCNs are eligible.
//
// 10 kW for 10 s = 0.02778 kWh, used throughout so the registers stay readable.
// ---------------------------------------------------------------------------

describe('computeEnergy — sampling fidelity', () => {
  it('reads 100 when power is flat: the reported series reconstructs exactly', () => {
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(100, 1);
  });

  it('reads BELOW 100 when a step falls between samples — the metric has signal', () => {
    // Power steps 0 → 10 kW just after t=0, so the register earns a full
    // 10 kW for both intervals, but the reported series only sees the
    // trapezoid 0→10 across the first one.
    //   truth       = 0.05556 kWh
    //   reconstruct = (0+10)/2*10/3600 + (10+10)/2*10/3600 = 0.04167 kWh
    //   ratio       = 75%
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 0, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(75, 0);
  });

  it('is INFORMATIONAL: a 75% reading does not move the category status', () => {
    // Guards the F136 decision directly. Fidelity is set by the reporting
    // interval and the ramp, both scenario choices — grading it would repeat
    // the F137 curtailment-effectiveness mistake. Mutation check: adding
    // `statuses.push(...)` for fidelity in either path fails this.
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 0, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(75, 0);
    // Only throughput contributes a status here, and any energy flowed → PASS.
    expect(result.status).toBe('PASS');
  });

  it('takes the truth from the register endpoints, NOT the session total', () => {
    // The session delivered 10 kWh, but sampling only covers a 20 s window
    // worth 0.05556 kWh. Using the session total would read ~0.6% and look
    // like catastrophic sampling loss; it is really just a shorter window.
    // The first real sample also lands one interval AFTER session start, and
    // that gap alone measured ~9% on a stored 160 s session.
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 900, 10.0, 10.0),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(100, 1);
  });

  it('excludes stub VCNs, which have no physics register to compare against', () => {
    // vcn_2 emits no session.ev_model_config, so it is a stub session: its
    // register advances by a fixed meterValueWhIncrement unrelated to the
    // reported power (physics_integration.ts:408). That is how a stored
    // scorecard came to read 22592%. Only vcn_1 may count.
    // Mutation check: dropping the physicsVcns guard makes this ~2550, not 100.
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      meterSampleEvent('vcn_2', 0, 0, 0),
      meterSampleEvent('vcn_2', 10, 10, 0.001),
      meterSampleEvent('vcn_2', 20, 10, 0.002),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(100, 1);
  });

  it('skips a VCN with fewer than 3 samples — two samples bound one interval, which always reconstructs exactly', () => {
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      energyAccumulatorEvent('vcn_1', 30, 0.02778, 0.02778),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeUndefined();
  });

  it('ignores a duplicate-timestamp sample instead of subtracting energy', () => {
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 10, 10, 0.02778), // replayed
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(100, 1);
  });

  it('averages across VCNs', () => {
    // vcn_1 = 100%, vcn_2 = 75% → mean 87.5%
    const events = [
      evModelConfigEvent('vcn_1'),
      meterSampleEvent('vcn_1', 0, 10, 0),
      meterSampleEvent('vcn_1', 10, 10, 0.02778),
      meterSampleEvent('vcn_1', 20, 10, 0.05556),
      evModelConfigEvent('vcn_2'),
      meterSampleEvent('vcn_2', 0, 0, 0),
      meterSampleEvent('vcn_2', 10, 10, 0.02778),
      meterSampleEvent('vcn_2', 20, 10, 0.05556),
      energyAccumulatorEvent('vcn_1', 30, 0.05556, 0.05556),
    ];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeCloseTo(87.5, 0);
  });

  it('is absent when no meter samples were reported', () => {
    const events = [energyAccumulatorEvent('vcn_1', 60, 10.0, 10.0)];
    const result = computeEnergy(events);
    expect(result.sampling_fidelity_pct).toBeUndefined();
    expect(result.status).toBe('PASS'); // throughput alone still grades
  });
});

// ---------------------------------------------------------------------------
// Session energy throughput (4.3)
// ---------------------------------------------------------------------------

describe('computeEnergy — session energy throughput', () => {
  it('returns undefined throughput when no energy accumulator events', () => {
    const events = [powerEvent('vcn_1', 5, 50)];
    const result = computeEnergy(events);
    expect(result.session_energy_throughput_kwh).toBeUndefined();
  });

  it('sums delivered_kwh from all sessions', () => {
    // Two sessions: 10kWh + 15kWh = 25kWh
    const events = [
      energyAccumulatorEvent('vcn_1', 60, 10, 10),
      energyAccumulatorEvent('vcn_2', 60, 15, 15),
    ];
    const result = computeEnergy(events);
    expect(result.session_energy_throughput_kwh).toBeCloseTo(25, 2);
  });

  it('returns PASS status when sessions have energy data', () => {
    const events = [energyAccumulatorEvent('vcn_1', 60, 10, 9.8)];
    const result = computeEnergy(events);
    expect(result.session_energy_throughput_kwh).toBeCloseTo(10, 2);
    expect(result.status).not.toBe('n/a');
  });
});

// ---------------------------------------------------------------------------
// Overall status
// ---------------------------------------------------------------------------

describe('computeEnergy — overall status', () => {
  it('returns worst status across all computed sub-metrics', () => {
    // throughput = PASS, scp_coverage = 0% (FAIL) → overall FAIL.
    // Coverage is the FAIL source since F136 retired meter accuracy: it is now
    // the only input that can fail on a well-formed run.
    const scenario = makeScenario([{ t_s: 10, limit_kw: 7 }]);
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [11],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 60, 10.0, 10.0),
    ];
    const result = computeEnergy(events, scenario, baselineInput);
    expect(result.scp_coverage_pct).toBeCloseTo(0, 1);
    expect(result.status).toBe('FAIL');
  });
});

// ---------------------------------------------------------------------------
// Phase 27 — ENRG-01 baseline metrics (Tests A–L)
// ---------------------------------------------------------------------------

describe('computeEnergy — baseline metrics', () => {
  // ── Test A: no BaselineInput → all 3 Phase 27 fields present as explicit null ──
  it('A: returns null for all 3 baseline fields when baselineInput is absent', () => {
    const events = [energyAccumulatorEvent('vcn_0', 60, 10, 10)];
    const result = computeEnergy(events);
    // Fields must be present (not missing/undefined) and equal null
    expect(Object.prototype.hasOwnProperty.call(result, 'energy_baseline_kwh')).toBe(true);
    expect(result.energy_baseline_kwh).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(result, 'curtailment_effectiveness_pct')).toBe(true);
    expect(result.curtailment_effectiveness_pct).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(result, 'scp_coverage_pct')).toBe(true);
    expect(result.scp_coverage_pct).toBeNull();
  });

  // ── Test B: 1-hour session at 11 kW → baseline ~11 kWh; status unaffected ──
  it('B: computes ~11 kWh baseline for 1-hour session at 11 kW; status driven by other metrics', () => {
    // Fleet session: VCN 0, 0 → 3_600_000 ms, maxPower 11 kW, bucketMs 1000
    // computeDemandEnvelope emits buckets at t=0..3_600_000; last bucket (t=3_600_000) records 0 kW
    // (departure event lands at t=3_600_000 which equals tBucket → running sum drops to 0 BEFORE recording).
    // Sum = 3600 buckets × 11 kW × 1000ms / 3_600_000 = 11 kWh (approximately)
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [11],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [energyAccumulatorEvent('vcn_0', 3600, 5, 5)];
    const result = computeEnergy(events, undefined, baselineInput);
    expect(result.energy_baseline_kwh).not.toBeNull();
    expect(result.energy_baseline_kwh).toBeGreaterThan(10.9);
    expect(result.energy_baseline_kwh).toBeLessThan(11.1);
    // Status is driven only by meter accuracy and throughput — NOT by baseline field
    expect(result.status).not.toBe('n/a');
    expect(typeof result.status).toBe('string');
  });

  // ── Test C: baseline=100, actual=60 → effectiveness = 40 (positive) ──
  it('C: curtailment_effectiveness_pct is +40 when baseline=100 and actual=60', () => {
    // Session: 0 → 3_600_000 ms at 100 kW, bucketMs=1000 → 100 kWh baseline
    // actual = 60 kWh delivered (2 × 30 kWh sessions)
    // effectiveness = round((100 - 60) / 100 * 10000) / 100 = 40
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [100],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 1800, 30, 30),
      energyAccumulatorEvent('vcn_0', 3600, 30, 30),
    ];
    const result = computeEnergy(events, undefined, baselineInput);
    // Baseline is ~100 kWh (3600 buckets × 100 kW × 1000ms / 3_600_000)
    expect(result.energy_baseline_kwh).not.toBeNull();
    expect(result.curtailment_effectiveness_pct).not.toBeNull();
    // effectiveness = (baseline - actual) / baseline * 100
    // actual = 60 kWh, baseline ~100 kWh → ~40%
    expect(result.curtailment_effectiveness_pct!).toBeCloseTo(40, 0);
  });

  // ── Test D: baseline=100, actual=120 → effectiveness = -20 (negative allowed, D-07) ──
  it('D: curtailment_effectiveness_pct is negative when actual > baseline (no clamping)', () => {
    // Same 100 kWh baseline as Test C
    // actual = 120 kWh delivered (2 × 60 kWh sessions)
    // effectiveness = round((100 - 120) / 100 * 10000) / 100 = -20
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [100],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 1800, 60, 60),
      energyAccumulatorEvent('vcn_0', 3600, 60, 60),
    ];
    const result = computeEnergy(events, undefined, baselineInput);
    expect(result.energy_baseline_kwh).not.toBeNull();
    expect(result.curtailment_effectiveness_pct).not.toBeNull();
    expect(result.curtailment_effectiveness_pct!).toBeLessThan(0);
    expect(result.curtailment_effectiveness_pct!).toBeCloseTo(-20, 0);
  });

  // ── Test E: scp_coverage_pct denominator = vcnCount (NOT observed count) ──
  it('E: scp_coverage_pct denominator is vcnCount=4, not the observed SCP-event VCN count', () => {
    // D-05: denominator must be vcn_cohort.count = vcnCount (4), even though only 3 received SCP
    const baselineInput: BaselineInput = {
      sessions: [
        { vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 },
        { vcnIndex: 1, arrival_ms: 0, departure_ms: 3_600_000 },
        { vcnIndex: 2, arrival_ms: 0, departure_ms: 3_600_000 },
        { vcnIndex: 3, arrival_ms: 0, departure_ms: 3_600_000 },
      ],
      maxPowerKwByVcn: [11, 11, 11, 11],
      vcnCount: 4,
      bucketMs: 1000,
    };
    // 3 of 4 VCNs received SCP → coverage = 3/4 = 75%
    const events = [
      energyAccumulatorEvent('vcn_0', 3600, 10, 10),
      scpReceivedEvent('vcn_0', 10),
      scpReceivedEvent('vcn_1', 10),
      scpReceivedEvent('vcn_2', 10),
      // vcn_3 intentionally omitted
    ];
    const result = computeEnergy(events, undefined, baselineInput);
    expect(result.scp_coverage_pct).not.toBeNull();
    expect(result.scp_coverage_pct).toBeCloseTo(75, 1);
  });

  // ── Test F: sessions:[] → baseline null; scp_coverage_pct still computed ──
  it('F: empty sessions produce null energy_baseline_kwh and null curtailment; scp_coverage_pct still reflects SCP events', () => {
    const baselineInput: BaselineInput = {
      sessions: [],
      maxPowerKwByVcn: [11],
      vcnCount: 2,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 60, 10, 10),
      scpReceivedEvent('vcn_0', 5),
      scpReceivedEvent('vcn_1', 5),
    ];
    const result = computeEnergy(events, undefined, baselineInput);
    expect(result.energy_baseline_kwh).toBeNull();
    expect(result.curtailment_effectiveness_pct).toBeNull();
    // vcnCount=2, 2 SCP events → 100%
    expect(result.scp_coverage_pct).not.toBeNull();
    expect(result.scp_coverage_pct).toBeCloseTo(100, 1);
  });

  // ── Test G: baseline populated + a FAIL status → baseline still present ──
  it('G: baseline fields do not affect status when the category is FAIL', () => {
    // The FAIL source used to be meter_accuracy=80%. F136 retired that metric,
    // so the fixture now fails on scp_coverage: the scenario declares a
    // setpoint but no SetChargingProfile ever arrives → 0% coverage → FAIL.
    // Baseline is still populated and must not change the status calculation.
    const scenario = makeScenario([{ t_s: 10, limit_kw: 7 }]);
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [11],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [energyAccumulatorEvent('vcn_0', 3600, 100, 100)];
    const result = computeEnergy(events, scenario, baselineInput);
    expect(result.status).toBe('FAIL');
    // D-06 as NARROWED by F137: energy_baseline_kwh and curtailment_effectiveness_pct
    // are still isolated from the verdict. scp_coverage_pct no longer is, and it
    // is what produces the FAIL above — so this pair proves only that the two
    // isolated fields are still emitted alongside a FAIL, which is its job.
    expect(result.energy_baseline_kwh).not.toBeNull();
    expect(result.curtailment_effectiveness_pct).not.toBeNull();
  });

  // ── Test H: inverted/degenerate sessions → T-15-09-02 silent drop → null baseline ──
  it('H: inverted and degenerate sessions are silently dropped; baseline returns null (T-15-09-02)', () => {
    // T-15-09-02: computeDemandEnvelope drops sessions with departure_ms <= arrival_ms.
    // Both sessions below are degenerate or inverted; the envelope produces zero buckets
    // → computeBaselineKwh returns null.
    const baselineInput: BaselineInput = {
      sessions: [
        // degenerate: arrival == departure
        { vcnIndex: 0, arrival_ms: 100, departure_ms: 100 },
        // inverted: departure < arrival
        { vcnIndex: 0, arrival_ms: 500, departure_ms: 200 },
      ],
      maxPowerKwByVcn: [11],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [energyAccumulatorEvent('vcn_0', 60, 5, 5)];
    const result = computeEnergy(events, undefined, baselineInput);
    // The T-15-09-02 mitigation in computeDemandEnvelope silently drops both sessions
    // → zero events → zero buckets → computeBaselineKwh returns null
    expect(result.energy_baseline_kwh).toBeNull();
  });

  // ── Test I: bucketMs <= 0 / NaN → null (guard rejects before calling computeDemandEnvelope) ──
  it('I: bucketMs=0, bucketMs=-1000, and bucketMs=NaN all return null without throwing', () => {
    const validSession = { vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 };
    const events = [energyAccumulatorEvent('vcn_0', 3600, 10, 10)];

    for (const bucketMs of [0, -1000, NaN]) {
      const baselineInput: BaselineInput = {
        sessions: [validSession],
        maxPowerKwByVcn: [11],
        vcnCount: 1,
        bucketMs,
      };
      const result = computeEnergy(events, undefined, baselineInput);
      expect(result.energy_baseline_kwh).toBeNull();
    }
  });

  // ── Test J: vcnCount=0, vcnCount=-1, vcnCount=NaN → scp_coverage_pct null; baseline unaffected ──
  it('J: invalid vcnCount (0, -1, NaN) produces null scp_coverage_pct; energy_baseline_kwh still computed', () => {
    const events = [
      energyAccumulatorEvent('vcn_0', 3600, 10, 10),
      scpReceivedEvent('vcn_0', 5),
      scpReceivedEvent('vcn_1', 5),
    ];

    for (const vcnCount of [0, -1, NaN]) {
      const baselineInput: BaselineInput = {
        sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
        maxPowerKwByVcn: [11],
        vcnCount,
        bucketMs: 1000,
      };
      const result = computeEnergy(events, undefined, baselineInput);
      // vcnCount guard fires → scp_coverage_pct must be null
      expect(result.scp_coverage_pct).toBeNull();
      // energy_baseline_kwh is independent of vcnCount — must still be computed
      expect(result.energy_baseline_kwh).not.toBeNull();
    }
  });

  // ── Test K: sparse maxPowerKwByVcn (length < vcnCount) → out-of-bounds sessions dropped (T-15-09-03) ──
  it('K: sparse maxPowerKwByVcn silently drops out-of-bounds sessions; in-bounds sessions contribute (T-15-09-03)', () => {
    // vcnIndex=0 is in-bounds (maxPowerKwByVcn[0] = 11 kW, 1-hour session)
    // vcnIndex=3 is out-of-bounds (maxPowerKwByVcn has length 1) → silently dropped by T-15-09-03
    // Baseline from index=0 only: ~11 kWh
    // Two-session baseline (if both contributed) would be ~22 kWh
    const baselineInput: BaselineInput = {
      sessions: [
        { vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 },
        { vcnIndex: 3, arrival_ms: 0, departure_ms: 3_600_000 }, // out-of-bounds → dropped
      ],
      maxPowerKwByVcn: [11], // only index 0 is valid
      vcnCount: 5,
      bucketMs: 1000,
    };
    const events = [energyAccumulatorEvent('vcn_0', 3600, 5, 5)];
    const result = computeEnergy(events, undefined, baselineInput);
    // energy_baseline_kwh is non-null (vcnIndex=0 contributed)
    expect(result.energy_baseline_kwh).not.toBeNull();
    // And it reflects ONLY the in-bounds session (~11 kWh), not the two-session total (~22 kWh)
    expect(result.energy_baseline_kwh!).toBeLessThan(15);
  });

  // ── Test L: reproducibility — two identical calls produce bit-identical results (REVIEWS MEDIUM 10) ──
  it('L: calling computeEnergy twice with identical inputs returns bit-identical baseline fields (no PRNG leak)', () => {
    // Reproducibility test — proves no non-deterministic state (PRNG, Date.now, etc.) leaks
    // into the baseline computation (ROADMAP success criterion #2 + REVIEWS MEDIUM item 10)
    const baselineInput: BaselineInput = {
      sessions: [
        { vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 },
        { vcnIndex: 1, arrival_ms: 1800_000, departure_ms: 5_400_000 },
      ],
      maxPowerKwByVcn: [11, 7.2],
      vcnCount: 3,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 3600, 30, 29.5),
      energyAccumulatorEvent('vcn_1', 5400, 18, 18),
      scpReceivedEvent('vcn_0', 10),
      scpReceivedEvent('vcn_1', 10),
    ];

    const result1 = computeEnergy(events, undefined, baselineInput);
    const result2 = computeEnergy(events, undefined, baselineInput);

    // All 3 baseline fields must be strictly equal (not merely close) — proves determinism
    expect(result1.energy_baseline_kwh).toBe(result2.energy_baseline_kwh);
    expect(result1.curtailment_effectiveness_pct).toBe(result2.curtailment_effectiveness_pct);
    expect(result1.scp_coverage_pct).toBe(result2.scp_coverage_pct);

    // Bonus: full JSON serialization is byte-identical
    expect(JSON.stringify(result1)).toBe(JSON.stringify(result2));
  });
});

// ─── F137: scp_coverage_pct is graded (D-06 narrowed for this field only) ─────
//
// Measured on archived v1.3 telemetry 2026-09-03: three 1000-VCN runs dispatched
// SetChargingProfile to 6, 1 and 0 VCNs — 0.6%, 0.1%, 0.0% coverage — and one is
// named `1000vcn-pass`. Opti-VGI only manages pre-registered stations, so the rest
// of each fleet ran uncurtailed and no scorecard said so, because Phase 27's D-06
// invariant kept this field out of the verdict.
//
// D-06 is NARROWED, not abolished: energy_baseline_kwh and
// curtailment_effectiveness_pct remain isolated, because both are scenario-shaped
// (effectiveness measured 5.6%-92.39% across stored runs purely from how much
// shedding each scenario asked for, so no absolute threshold means anything).
// Coverage is platform quality with a right answer.
//
// Bands: PASS >= 95, WARN >= 80, FAIL < 80.

describe('computeEnergy — scp_coverage_pct grading (F137)', () => {
  /** N VCNs, all healthy on meter accuracy, `withScp` of them receiving an SCP. */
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
      // delivered === metered → accuracy 100 → PASS, so the verdict under test
      // is driven by coverage alone.
      events.push(energyAccumulatorEvent(`vcn_${i}`, 3600, 5, 5));
    }
    for (let i = 0; i < withScp; i++) events.push(scpReceivedEvent(`vcn_${i}`, 10));
    // A scenario that ASKS for curtailment — required for coverage to be graded
    // at all. See the regression test below for why intent, not baseline
    // presence, is the gate.
    const scenario = {
      timeline: [{ action: 'control.setpoint', t_s: 100, params: { setpoint_kw: 5 } }],
    };
    return { events, baselineInput, scenario };
  };

  it('FAILS the category at 0.6% coverage — the archived 1000vcn-pass case', () => {
    const { events, baselineInput, scenario } = fixture(1000, 6);
    const r = computeEnergy(events, scenario, baselineInput);
    expect(r.scp_coverage_pct).toBeCloseTo(0.6, 2);
    expect(r.status).toBe('FAIL');
  });

  it('FAILS below 80', () => {
    const { events, baselineInput, scenario } = fixture(100, 79);
    expect(computeEnergy(events, scenario, baselineInput).status).toBe('FAIL');
  });

  it('WARNs at 80 and at 94', () => {
    for (const n of [80, 94]) {
      const { events, baselineInput, scenario } = fixture(100, n);
      expect(computeEnergy(events, scenario, baselineInput).status).toBe('WARN');
    }
  });

  it('PASSes at 95 and at 100', () => {
    for (const n of [95, 100]) {
      const { events, baselineInput, scenario } = fixture(100, n);
      expect(computeEnergy(events, scenario, baselineInput).status).toBe('PASS');
    }
  });

  it('does NOT grade coverage when the scenario declares no setpoints', () => {
    // REGRESSION — the guard shipped in bdcba05 was `baselineKwh !== null` and was
    // WRONG. A baseline exists for ANY fleet-mode scenario; it only means "what this
    // fleet would have drawn". The archived `1000vcn-pass` run is the counter-example:
    // a full baseline, 1000 VCNs charging, and NO setpoint commands anywhere (its
    // RESULT.md records responsiveness and fleet_performance as n/a for that reason).
    // Only 6 of 1000 VCNs saw an SCP because nothing curtailed them. The old guard
    // graded that FAIL. Intent, not baseline presence, is the correct gate.
    const { events, baselineInput } = fixture(1000, 6);
    const noSetpointScenario = {
      timeline: Array.from({ length: 1000 }, (_, i) => ({
        action: 'program.enroll_then_session', target: `vcn_${i}`,
      })),
    };
    const r = computeEnergy(events, noSetpointScenario, baselineInput);
    expect(r.energy_baseline_kwh).not.toBeNull();   // baseline IS present
    expect(r.scp_coverage_pct).toBeCloseTo(0.6, 2); // coverage IS low
    expect(r.status).not.toBe('FAIL');              // ...and that is CORRECT
  });

  it('still grades coverage when the scenario DOES declare setpoints', () => {
    const { events, baselineInput } = fixture(1000, 6);
    const curtailScenario = {
      timeline: [{ action: 'control.setpoint', t_s: 100, params: { setpoint_kw: 5 } }],
    };
    expect(computeEnergy(events, curtailScenario, baselineInput).status).toBe('FAIL');
  });

  it('keeps D-06 for the other two Phase 27 fields', () => {
    // 100% coverage, so coverage contributes PASS and cannot mask anything.
    // A wildly negative effectiveness must still not move the verdict.
    const baselineInput: BaselineInput = {
      sessions: [{ vcnIndex: 0, arrival_ms: 0, departure_ms: 3_600_000 }],
      maxPowerKwByVcn: [11],
      vcnCount: 1,
      bucketMs: 1000,
    };
    const events = [
      energyAccumulatorEvent('vcn_0', 3600, 5, 5),
      scpReceivedEvent('vcn_0', 10),
    ];
    const r = computeEnergy(events, { timeline: [{ action: 'control.setpoint', t_s: 100, params: { setpoint_kw: 5 } }] }, baselineInput);
    expect(r.scp_coverage_pct).toBeCloseTo(100, 1);
    expect(r.status).toBe('PASS');
    expect(r.energy_baseline_kwh).not.toBeNull();
    expect(r.curtailment_effectiveness_pct).not.toBeNull();
  });
});
