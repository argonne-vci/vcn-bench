// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VoltageProcess, PhysicsIntegration, physicsSeedFor } from './physics_integration.js';
import { EvPhysicsSimulator, EvModelParams } from './ev_physics_simulator.js';

/**
 * FOUND-03: EV Physics Simulator integration tests.
 *
 * Tests cover: ramp-up, ramp-down, dead band filtering,
 * quantization snapping, offset table interpolation, and
 * deterministic zero-noise behavior.
 *
 * NOTE: All time loops use index-based arithmetic (i * DELTA_S) rather than
 * accumulation (t += DELTA_S) to avoid floating-point drift that would cause
 * off-by-one errors at latency boundaries.
 */

const baseParams: EvModelParams = {
  ramp_rate_up_a_per_s: 2,
  ramp_rate_down_a_per_s: 4,
  response_latency_s: { up: 1.0, down: 0.5 },
  resolution: {
    dead_band_a: { up: 0.5, down: 0.5 },
    quantization_step_a: 1,
    noise_std_a: 0,
  },
  offset_table: [[0, 0], [16, -0.5], [32, -1.0]],
};

// 240 V NA L2 split-phase. Was 230 V, which server/bridge.ts rejects outright —
// the A→kW arithmetic here was validated at a voltage no run can use (F074).
const VOLTAGE_V = 240;

// Derived from VOLTAGE_V and baseParams so a future voltage change cannot leave
// a stale hand-computed literal behind. At 240 V: 0.48 and 0.96 kW/s.
const RAMP_UP_KW_PER_S = baseParams.ramp_rate_up_a_per_s * VOLTAGE_V / 1000;
const RAMP_DOWN_KW_PER_S = baseParams.ramp_rate_down_a_per_s * VOLTAGE_V / 1000;
const KW_AT_32A = 32 * VOLTAGE_V / 1000;   // 7.68 kW
const KW_AT_16A = 16 * VOLTAGE_V / 1000;   // 3.84 kW

/**
 * Settle the simulator to a target power by running 200 ticks of 0.1s.
 * Uses index-based time starting at startT to avoid float drift.
 */
function settleSimulator(
  sim: EvPhysicsSimulator,
  targetKw: number,
  startT: number = 0,
): void {
  const DELTA_S = 0.1;
  const TICKS = 200;
  for (let i = 0; i < TICKS; i++) {
    sim.update(startT + i * DELTA_S, DELTA_S, targetKw);
  }
}

describe('EvPhysicsSimulator', () => {

  describe('ramp-up', () => {
    it('increases power at ramp_rate_up_a_per_s after latency expires', () => {
      // rampUpKwPerS = 2 A/s * 240V/1000 = 0.48 kW/s
      // latencyUpS = 1.0s
      // target = 7.68 kW => rawTargetA = 32A
      // offset at 32A = -1.0A => effectiveTargetA = 31A => effectiveTargetKw = 7.44 kW
      // pendingTargetTimeS = 0 + 1.0 = 1.0
      // Latency expires when logicalS >= 1.0, i.e. on the call with logicalS = 10 * 0.1 = 1.0
      const sim = new EvPhysicsSimulator(
        { ...baseParams, resolution: { ...baseParams.resolution, quantization_step_a: 0 } },
        VOLTAGE_V,
      );

      const TARGET_KW = KW_AT_32A;
      const DELTA_S = 0.1;

      // Ticks 0..9: logicalS = 0.0, 0.1, ..., 0.9 — latency not yet expired
      for (let i = 0; i < 10; i++) {
        sim.update(i * DELTA_S, DELTA_S, TARGET_KW);
      }
      expect(sim.getCurrentPowerKw()).toBeCloseTo(0, 5);

      // Tick 10: logicalS = 1.0 — latency expires AND first ramp tick occurs
      sim.update(10 * DELTA_S, DELTA_S, TARGET_KW);

      // rampRateUpKwPerS * deltaS = 0.48 * 0.1 = 0.048 kW
      const expectedAfterOneTick = RAMP_UP_KW_PER_S * DELTA_S;
      expect(sim.getCurrentPowerKw()).toBeGreaterThan(0);
      expect(sim.getCurrentPowerKw()).toBeCloseTo(expectedAfterOneTick, 3);

      // Ticks 11..15: 5 more ramp ticks — total 6 ramp ticks
      for (let i = 11; i <= 15; i++) {
        sim.update(i * DELTA_S, DELTA_S, TARGET_KW);
      }
      const expectedAfter6Ticks = RAMP_UP_KW_PER_S * DELTA_S * 6;
      expect(sim.getCurrentPowerKw()).toBeCloseTo(expectedAfter6Ticks, 3);
    });

    it('power is strictly zero during latency period on ramp-up', () => {
      const sim = new EvPhysicsSimulator(
        { ...baseParams, resolution: { ...baseParams.resolution, quantization_step_a: 0 } },
        VOLTAGE_V,
      );
      const TARGET_KW = KW_AT_16A; // 16 A at 240 V

      // Ticks 0..8: logicalS = 0.0..0.8 — all before 1.0s latency expires
      for (let i = 0; i < 9; i++) {
        sim.update(i * 0.1, 0.1, TARGET_KW);
      }
      expect(sim.getCurrentPowerKw()).toBe(0);
    });
  });

  describe('max_charge_a ceiling', () => {
    it('never settles above the vehicle\'s own max_charge_a, even when asked for more', () => {
      // Polestar-3-shaped model: real max is ~46.7 A at 240 V (~11.2 kW).
      // Ask for a target far past both the vehicle's max AND any realistic
      // site/charger limit (120 A / 28.8 kW) to simulate an unconstrained
      // envelope fallback before the first SetChargingProfile arrives.
      const sim = new EvPhysicsSimulator(
        {
          ...baseParams,
          ramp_rate_up_a_per_s: 50,
          offset_table: undefined,
          max_charge_a: 46.7,
          resolution: { dead_band_a: { up: 0, down: 0 }, quantization_step_a: 0, noise_std_a: 0 },
        },
        VOLTAGE_V,
      );

      settleSimulator(sim, 28.8 /* kW, e.g. a site limit far above the EV's own max */);

      expect(sim.getCurrentPowerKw()).toBeLessThanOrEqual(46.7 * VOLTAGE_V / 1000);
      expect(sim.getCurrentPowerKw()).toBeCloseTo(46.7 * VOLTAGE_V / 1000, 1);
    });

    it('falls back to the 32 A default ceiling when max_charge_a is absent (no EV model picked)', () => {
      // No EV model configured at all (e.g. a scenario with no evModelConfig
      // block) threads no max_charge_a through. Ask for far more than 32A to
      // prove this is a real ceiling, not an incidental match.
      const sim = new EvPhysicsSimulator(
        {
          ...baseParams,
          ramp_rate_up_a_per_s: 50,
          offset_table: undefined,
          resolution: { dead_band_a: { up: 0, down: 0 }, quantization_step_a: 0, noise_std_a: 0 },
        },
        VOLTAGE_V,
      );

      settleSimulator(sim, 28.8 /* kW, e.g. a shrinking-fleet site-limit reallocation far above 32A */);

      expect(sim.getCurrentPowerKw()).toBeLessThanOrEqual(KW_AT_32A);
      expect(sim.getCurrentPowerKw()).toBeCloseTo(KW_AT_32A, 1);
    });
  });

  describe('ramp-down', () => {
    it('decreases power at ramp_rate_down_a_per_s after down-latency expires', () => {
      // rampDownKwPerS = 4 A/s * 240V/1000 = 0.96 kW/s
      // latencyDownS = 0.5s
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]], // zero offsets
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      // Settle at 7.68 kW (32A with zero offset)
      const HIGH_KW = KW_AT_32A;
      settleSimulator(sim, HIGH_KW, 0);
      const settledPower = sim.getCurrentPowerKw();
      expect(settledPower).toBeCloseTo(HIGH_KW, 1);

      // Now command to 0 kW. Down latency = 0.5s.
      // Continue time from t=20 (after settle period of 200*0.1=20s)
      const DELTA_S = 0.1;
      const BASE_T = 20;

      // First call at t=20.0: pending queued, pendingTargetTimeS = 20.0 + 0.5 = 20.5
      // Ticks 0..4: logicalS = 20.0, 20.1, 20.2, 20.3, 20.4 — latency not expired
      for (let i = 0; i < 5; i++) {
        sim.update(BASE_T + i * DELTA_S, DELTA_S, 0);
      }
      // At logicalS = 20.4, latency (20.5) has NOT expired
      expect(sim.getCurrentPowerKw()).toBeCloseTo(settledPower, 1);

      // Tick 5: logicalS = 20.5 — latency expires, first ramp-down tick
      sim.update(BASE_T + 5 * DELTA_S, DELTA_S, 0);

      const powerAfterFirstDownTick = sim.getCurrentPowerKw();
      expect(powerAfterFirstDownTick).toBeLessThan(settledPower);
      // rampDown = 0.96 kW/s * 0.1s = 0.096 kW per tick
      expect(settledPower - powerAfterFirstDownTick).toBeCloseTo(RAMP_DOWN_KW_PER_S * DELTA_S, 3);
    });

    it('ramp-down is faster than ramp-up', () => {
      // rampDown (4 A/s = 0.96 kW/s) is 2x faster than rampUp (2 A/s = 0.48 kW/s)
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);
      settleSimulator(sim, KW_AT_32A, 0);
      const settledPower = sim.getCurrentPowerKw();

      // Command down at t=20, latency 0.5s expires at t=20.5
      const DELTA_S = 0.1;
      const BASE_T = 20;
      for (let i = 0; i < 5; i++) {
        sim.update(BASE_T + i * DELTA_S, DELTA_S, 0);
      }
      // First ramp-down tick at t=20.5
      sim.update(BASE_T + 5 * DELTA_S, DELTA_S, 0);

      const powerAfterDownTick = sim.getCurrentPowerKw();
      const downRampKwPerS = (settledPower - powerAfterDownTick) / DELTA_S;
      // Should be ~0.96 kW/s
      expect(downRampKwPerS).toBeCloseTo(RAMP_DOWN_KW_PER_S, 1);
    });

    it('rapid same-direction SCP storm does not defer latency expiry', () => {
      // Regression: Opti-VGI sends SCPs every 0.15s, each stepping 1A downward.
      // With latencyDownS=0.5s, each new SCP would reset pendingTargetTimeS if
      // direction is not considered — causing the timer to never fire during the storm.
      // Fix: same-direction target updates update pendingTargetKw but NOT pendingTargetTimeS.
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        response_latency_s: { up: 1.0, down: 0.5 },
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      // Settle at 7.68 kW (32A)
      const HIGH_KW = KW_AT_32A; // 32 A * 240 V / 1000
      settleSimulator(sim, HIGH_KW, 0);
      expect(sim.getCurrentPowerKw()).toBeCloseTo(HIGH_KW, 1);

      // Simulate Opti-VGI SCP storm: 7 commands stepping down every 0.15s
      // Targets: 32A→31A→30A→29A→28A→27A→26A over 0.9s (6 steps * 0.15s)
      // latencyDownS = 0.5s → must expire at t=20 + 0.5 = 20.5
      const STEP_S = 0.15;
      const BASE_T = 20.0;
      const stormTargets = [31, 30, 29, 28, 27, 26, 25].map(a => a * VOLTAGE_V / 1000);

      // Index-based, not `t += STEP_S` — this file's own header at :12-14
      // forbids accumulation here (F074).
      stormTargets.forEach((target, i) => {
        sim.update(BASE_T + i * STEP_S, STEP_S, target);
      });
      // t is now ~21.05s; latency was set at t=20 for 0.5s → expired at 20.5
      // Power should have started ramping down (latency expired mid-storm)
      const powerAfterStorm = sim.getCurrentPowerKw();
      expect(powerAfterStorm).toBeLessThan(HIGH_KW - 0.05);
    });
  });

  describe('dead band filtering', () => {
    it('does NOT change power when target changes by less than dead_band_a', () => {
      // dead_band_a.up = 0.5A; threshold in kW = 0.5 * 240/1000 = 0.12 kW
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      // Settle at 8A = 1.84 kW
      const SETTLED_KW = (8 * VOLTAGE_V) / 1000;
      settleSimulator(sim, SETTLED_KW, 0);
      const settledPower = sim.getCurrentPowerKw();
      expect(settledPower).toBeCloseTo(SETTLED_KW, 1);

      // Change target by 0.3A (< dead band of 0.5A up): new target = 8.3A = 1.909 kW
      const SMALL_CHANGE_KW = (8.3 * VOLTAGE_V) / 1000;
      const BASE_T = 20;
      for (let i = 0; i < 20; i++) {
        sim.update(BASE_T + i * 0.1, 0.1, SMALL_CHANGE_KW);
      }
      // Power should remain at settled value — dead band rejected the change
      expect(sim.getCurrentPowerKw()).toBeCloseTo(settledPower, 2);
    });

    it('DOES change power when target change equals dead_band_a (boundary)', () => {
      // dead_band_a.up = 0.5A; the >= check means exactly 0.5A triggers
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      const SETTLED_KW = (8 * VOLTAGE_V) / 1000;
      settleSimulator(sim, SETTLED_KW, 0);
      const settledPower = sim.getCurrentPowerKw();

      // Change target by exactly 0.5A (= dead band): new target = 8.5A = 1.955 kW
      const BOUNDARY_KW = (8.5 * VOLTAGE_V) / 1000;
      const BASE_T = 20;
      for (let i = 0; i < 50; i++) {
        sim.update(BASE_T + i * 0.1, 0.1, BOUNDARY_KW);
      }
      // Power should have changed — dead band triggered at boundary
      expect(sim.getCurrentPowerKw()).toBeGreaterThan(settledPower + 0.05);
    });

    it('DOES change power when target change exceeds dead_band_a', () => {
      // dead_band_a.up = 0.5A; change of 1.0A exceeds it
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      const SETTLED_KW = (8 * VOLTAGE_V) / 1000;
      settleSimulator(sim, SETTLED_KW, 0);
      const settledPower = sim.getCurrentPowerKw();

      // Change target by 1.0A (> dead band of 0.5A): 9A = 2.07 kW
      const LARGE_CHANGE_KW = (9 * VOLTAGE_V) / 1000;
      const BASE_T = 20;
      for (let i = 0; i < 100; i++) {
        sim.update(BASE_T + i * 0.1, 0.1, LARGE_CHANGE_KW);
      }
      expect(sim.getCurrentPowerKw()).toBeGreaterThan(settledPower + 0.1);
    });

    it('always accepts zero target regardless of dead band', () => {
      // Special case: rawTargetA === 0 bypasses dead band filter (|| rawTargetA === 0)
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: { ...baseParams.resolution, quantization_step_a: 0 },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);
      settleSimulator(sim, 3.68, 0);
      expect(sim.getCurrentPowerKw()).toBeGreaterThan(0);

      // Command zero — should start ramping down regardless of dead band
      const BASE_T = 20;
      for (let i = 0; i < 200; i++) {
        sim.update(BASE_T + i * 0.1, 0.1, 0);
      }
      expect(sim.getCurrentPowerKw()).toBeCloseTo(0, 2);
    });
  });

  describe('quantization snapping', () => {
    it('snaps output current to nearest integer amp when quantization_step_a=1', () => {
      // quantization_step_a = 1 means snap to nearest whole amp
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: {
          dead_band_a: { up: 0.5, down: 0.5 },
          quantization_step_a: 1,
          noise_std_a: 0,
        },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      // Target: 8.5A = 1.955 kW (past dead band from 0, accepted at first call)
      const TARGET_KW = (8.5 * VOLTAGE_V) / 1000;
      for (let i = 0; i < 150; i++) {
        sim.update(i * 0.1, 0.1, TARGET_KW);
      }

      // Output current must be a whole number of amps
      const currentA = sim.getCurrentPowerKw() * 1000 / VOLTAGE_V;
      const rounded = Math.round(currentA);
      expect(Math.abs(currentA - rounded)).toBeLessThan(1e-6);
    });

    it('produces multiples of quantization_step_a during ramp', () => {
      // Every intermediate value during ramping should be snapped to 2A steps
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: {
          dead_band_a: { up: 0.5, down: 0.5 },
          quantization_step_a: 2,
          noise_std_a: 0,
        },
      };
      const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);

      const TARGET_KW = (20 * VOLTAGE_V) / 1000; // 20A = 4.6 kW
      for (let i = 0; i < 200; i++) {
        sim.update(i * 0.1, 0.1, TARGET_KW);
        const currentA = sim.getCurrentPowerKw() * 1000 / VOLTAGE_V;
        // Each value should be a multiple of 2A (within floating point tolerance)
        expect(Math.abs(currentA % 2)).toBeLessThan(1e-6);
      }
    });
  });

  describe('offset table interpolation', () => {
    it('returns 0 offset at the first table entry (0A)', () => {
      const sim = new EvPhysicsSimulator(baseParams, VOLTAGE_V);
      // offset_table: [[0, 0], [16, -0.5], [32, -1.0]]
      expect(sim.interpolateOffset(0)).toBe(0);
    });

    it('returns exact offset at table boundary points', () => {
      const sim = new EvPhysicsSimulator(baseParams, VOLTAGE_V);
      expect(sim.interpolateOffset(16)).toBe(-0.5);
      expect(sim.interpolateOffset(32)).toBe(-1.0);
    });

    it('linearly interpolates between table entries', () => {
      const sim = new EvPhysicsSimulator(baseParams, VOLTAGE_V);
      // Between [0, 0] and [16, -0.5]: at 8A, t=0.5, offset = 0 + 0.5*(-0.5-0) = -0.25
      expect(sim.interpolateOffset(8)).toBeCloseTo(-0.25, 10);
      // Between [16, -0.5] and [32, -1.0]: at 24A, t=0.5, offset = -0.5 + 0.5*(-1.0-(-0.5)) = -0.75
      expect(sim.interpolateOffset(24)).toBeCloseTo(-0.75, 10);
    });

    it('clamps to first entry when below minimum', () => {
      const sim = new EvPhysicsSimulator(baseParams, VOLTAGE_V);
      // Below 0A — clamp to offsetTable[0][1] = 0
      expect(sim.interpolateOffset(-5)).toBe(0);
    });

    it('clamps to last entry when above maximum', () => {
      const sim = new EvPhysicsSimulator(baseParams, VOLTAGE_V);
      // Above 32A — clamp to offsetTable[2][1] = -1.0
      expect(sim.interpolateOffset(50)).toBe(-1.0);
    });

    it('returns 0 when no offset table is provided', () => {
      const paramsNoOffset: EvModelParams = {
        ...baseParams,
        offset_table: undefined,
      };
      const sim = new EvPhysicsSimulator(paramsNoOffset, VOLTAGE_V);
      expect(sim.interpolateOffset(16)).toBe(0);
      expect(sim.interpolateOffset(0)).toBe(0);
    });
  });

  describe('zero noise determinism', () => {
    it('produces identical output on repeated calls with same inputs when noise_std_a=0', () => {
      // noise_std_a = 0 — no noise injection, output is fully deterministic
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: {
          dead_band_a: { up: 0.5, down: 0.5 },
          quantization_step_a: 0,
          noise_std_a: 0,
        },
      };

      const runSim = () => {
        const sim = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V);
        for (let i = 0; i < 50; i++) {
          sim.update(i * 0.1, 0.1, 3.68);
        }
        return sim.getCurrentPowerKw();
      };

      const result1 = runSim();
      const result2 = runSim();
      const result3 = runSim();

      expect(result1).toBe(result2);
      expect(result2).toBe(result3);
    });

    it('identical simulators with same seed produce same sequence', () => {
      const noOffsetParams: EvModelParams = {
        ...baseParams,
        offset_table: [[0, 0], [32, 0]],
        resolution: {
          dead_band_a: { up: 0.5, down: 0.5 },
          quantization_step_a: 0,
          noise_std_a: 0,
        },
      };

      const sim1 = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V, 42);
      const sim2 = new EvPhysicsSimulator(noOffsetParams, VOLTAGE_V, 42);

      for (let i = 0; i < 100; i++) {
        sim1.update(i * 0.1, 0.1, 3.68);
        sim2.update(i * 0.1, 0.1, 3.68);
        expect(sim1.getCurrentPowerKw()).toBe(sim2.getCurrentPowerKw());
      }
    });
  });
});


// ─── VoltageProcess (OU model) ───────────────────────────────────────────────

describe('VoltageProcess', () => {
  const NOMINAL_V = 240;
  const RUN_SEED = 12345;
  const VCN_ID = 'vcn_001';
  const DELTA_S = 10; // 10s per MeterValues tick

  it('same seed + vcnId → identical sequence of 10 steps', () => {
    const vp1 = new VoltageProcess(NOMINAL_V, RUN_SEED, VCN_ID);
    const vp2 = new VoltageProcess(NOMINAL_V, RUN_SEED, VCN_ID);
    for (let i = 0; i < 10; i++) {
      expect(vp1.step(DELTA_S)).toBe(vp2.step(DELTA_S));
    }
  });

  it('different vcnId → different sequence', () => {
    const vp1 = new VoltageProcess(NOMINAL_V, RUN_SEED, 'vcn_001');
    const vp2 = new VoltageProcess(NOMINAL_V, RUN_SEED, 'vcn_002');
    const seq1 = Array.from({ length: 10 }, () => vp1.step(DELTA_S));
    const seq2 = Array.from({ length: 10 }, () => vp2.step(DELTA_S));
    // At least one value must differ
    expect(seq1.some((v, i) => v !== seq2[i])).toBe(true);
  });

  it('clamp holds: all values within [0.95, 1.05] × nominal over 1000 steps', () => {
    const vp = new VoltageProcess(NOMINAL_V, RUN_SEED, VCN_ID);
    const lo = 0.95 * NOMINAL_V;
    const hi = 1.05 * NOMINAL_V;
    for (let i = 0; i < 1000; i++) {
      const v = vp.step(DELTA_S);
      expect(v).toBeGreaterThanOrEqual(lo);
      expect(v).toBeLessThanOrEqual(hi);
    }
  });
});

// ─── F015: the EV model's own voltage must win over the site nominal ─────────
//
// scenario/generator.js:246,444 sets ev_model_params.voltage_v from the per-VCN
// EVSE type (ev_models.js:54-60 has 120 V and 208 V entries), while the adapter's
// voltageV comes from the site-level model.nominal_voltage_v. On generator-produced
// scenarios the two can disagree, and the simulator was ignoring the model's value —
// so an L2-208-32 EVSE under a 240 V site simulated every ramp rate and every
// amp-denominated threshold ~15% too high.
//
// This is NOT the "208 V vs 240 V Mismatch" demo template: there both values are
// 208 and agree. That template's mismatch is CSMS-assumption vs site, not this.

describe('EvPhysicsSimulator — voltage source (F015)', () => {
  const params208: EvModelParams = {
    ...baseParams,
    voltage_v: 208,
    offset_table: [[0, 0], [32, 0]],
    resolution: { ...baseParams.resolution, quantization_step_a: 0 },
  };

  it('prefers evModelParams.voltage_v over the constructor voltage', () => {
    // 2 A/s at 208 V = 0.416 kW/s, NOT 0.48 kW/s at the 240 V site nominal.
    const sim = new EvPhysicsSimulator(params208, 240);
    const DELTA_S = 0.1;
    const TARGET_KW = 32 * 208 / 1000;

    for (let i = 0; i < 10; i++) sim.update(i * DELTA_S, DELTA_S, TARGET_KW);
    sim.update(10 * DELTA_S, DELTA_S, TARGET_KW);

    expect(sim.getCurrentPowerKw()).toBeCloseTo(2 * 208 / 1000 * DELTA_S, 4);
  });

  it('falls back to the constructor voltage when the model omits voltage_v', () => {
    const noVoltage: EvModelParams = {
      ...baseParams,
      offset_table: [[0, 0], [32, 0]],
      resolution: { ...baseParams.resolution, quantization_step_a: 0 },
    };
    const sim = new EvPhysicsSimulator(noVoltage, 240);
    const DELTA_S = 0.1;
    for (let i = 0; i < 11; i++) sim.update(i * DELTA_S, DELTA_S, KW_AT_32A);
    expect(sim.getCurrentPowerKw()).toBeCloseTo(RAMP_UP_KW_PER_S * DELTA_S, 4);
  });

  it('dead band scales with the model voltage, not the site voltage', () => {
    // dead_band_a.up = 0.5 A. At 208 V that is 0.104 kW, at 240 V it is 0.12 kW.
    // A 0.11 kW step is INSIDE the 240 V band but OUTSIDE the 208 V one.
    const sim = new EvPhysicsSimulator(params208, 240);
    settleSimulator(sim, 5.0, 0);
    const settled = sim.getCurrentPowerKw();
    for (let i = 0; i < 60; i++) sim.update(20 + i * 0.1, 0.1, 5.0 + 0.11);
    expect(sim.getCurrentPowerKw()).toBeGreaterThan(settled);
  });
});

// ─── F016: per-VCN physics seed ──────────────────────────────────────────────
//
// The simulator's seed defaults to 42 and neither production site passed one, so
// every VCN in a 1000-VCN run drew the IDENTICAL mulberry32 sequence. noise_std_a
// then produced perfectly correlated fleet noise instead of the sqrt(N) cancellation
// a measurement-noise model implies. VoltageProcess already had the right pattern.

describe('EvPhysicsSimulator — noise seeding (F016)', () => {
  const noisy: EvModelParams = {
    ...baseParams,
    response_latency_s: { up: 0, down: 0 },
    offset_table: [[0, 0], [32, 0]],
    resolution: { dead_band_a: { up: 0, down: 0 }, quantization_step_a: 0, noise_std_a: 2 },
  };
  const sample = (seed: number) => {
    const sim = new EvPhysicsSimulator(noisy, 240, seed);
    return Array.from({ length: 20 }, (_, i) => {
      sim.update(i * 0.1, 0.1, KW_AT_32A);
      return sim.getCurrentPowerKw();
    });
  };

  it('different seeds produce different noise sequences', () => {
    const a = sample(physicsSeedFor(12345, 'vcn_001'));
    const b = sample(physicsSeedFor(12345, 'vcn_002'));
    expect(a.some((v, i) => v !== b[i])).toBe(true);
  });

  it('same runSeed + same vcnId is reproducible', () => {
    expect(physicsSeedFor(12345, 'vcn_001')).toBe(physicsSeedFor(12345, 'vcn_001'));
    expect(sample(physicsSeedFor(7, 'vcn_9'))).toEqual(sample(physicsSeedFor(7, 'vcn_9')));
  });

  it('a different runSeed re-randomises the whole fleet', () => {
    expect(physicsSeedFor(1, 'vcn_001')).not.toBe(physicsSeedFor(2, 'vcn_001'));
  });

  it('PhysicsIntegration seeds each VCN distinctly, not all with the default 42', () => {
    const pi = new PhysicsIntegration({ voltageV: 240, runSeed: 12345 });
    const mk = (id: string) => {
      pi.startMeterValues({ id } as never, { ev_model_params: noisy } as never);
      pi.stopMeterValues(id);
      return pi.getPhysicsSimulator(id)!;
    };
    const s1 = mk('vcn_001');
    const s2 = mk('vcn_002');
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    const read = (s: EvPhysicsSimulator) =>
      Array.from({ length: 20 }, (_, i) => {
        s.update(i * 0.1, 0.1, KW_AT_32A);
        return s.getCurrentPowerKw();
      });
    // Materialise BOTH sequences first. Calling read(s2) inside the .some()
    // callback re-runs it per element and advances the simulator each time,
    // which makes the sequences differ no matter what the seeds are — a false
    // pass that hid this exact bug on the first run of this test.
    const seq1 = read(s1);
    const seq2 = read(s2);
    expect(seq1.some((v, i) => v !== seq2[i])).toBe(true);
  });
});

// ─── F010: MeterValues energy vs. wall time when the event loop falls behind ──
//
// TECH_DEBT_AUDIT F010 claims the drift-corrected MeterValues loop inflates
// energy by up to 10x: a late loop schedules catch-up ticks only
// `wallIntervalMs / 10` apart, yet every tick credits a FULL
// `meterValuesIntervalSeconds` of Wh.
//
// That claim is FALSE, and this test is the guard that keeps it false. The
// catch-up burst is real — the assertion below proves ticks fire 1000ms apart
// on a 10s interval — but it does not inflate anything. `nextSendTime` is
// anchored to an ABSOLUTE timeline (`epochMs + (tickCount + 1) * wallIntervalMs`),
// so tick N is due at `epoch + N * interval` no matter how late it runs. The
// tick count after T seconds can therefore never exceed T / interval, and the
// burst only pays back energy the VCN genuinely drew while the loop was blocked.
// Measured ratio is 1.000 at stalls from 1s to 900s, and at clock speed 10x.
//
// The test models a blocked event loop exactly: true wall time is the fake
// timer clock plus `clockOffsetMs`. Bumping the offset advances the clock the
// code reads (`Date.now()`) WITHOUT firing any pending timer — which is what a
// blocked loop does. Sinon's `setSystemTime` cannot express this: it shifts
// every pending timer's `callAt` by the same delta, so the loop never runs late.
//
// The measurement is the only thing that matters: at a constant P kW, the Wh
// accumulated after T seconds of true wall time must be P * T / 3.6.
describe('PhysicsIntegration — MeterValues energy vs wall time (F010)', () => {
  const INTERVAL_S = 10;
  const INTERVAL_MS = INTERVAL_S * 1000;
  const POWER_KW = 7.2;                  // 7.2 kW → exactly 2 Wh per wall second
  const WH_PER_WALL_S = POWER_KW / 3.6;

  /** True wall time = fake timer clock + clockOffsetMs. */
  let clockOffsetMs = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    clockOffsetMs = 0;
    const fakeNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow() + clockOffsetMs);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('credits energy proportional to elapsed wall time after a 90s event-loop stall', async () => {
    const pi = new PhysicsIntegration({
      voltageV: VOLTAGE_V,
      runSeed: 1,
      meterValuesIntervalSeconds: INTERVAL_S,
    });
    // No ev_model_params → no simulator; powerKw comes straight off the VCN and
    // stays constant, so the expected integral is exact.
    const vcn = { id: 'vcn_lag', currentPowerKw: POWER_KW, getEffectiveTarget: () => POWER_KW };

    // Record the wall gap between consecutive sends so the test can prove the
    // catch-up path actually ran — without this it would pass vacuously if the
    // loop simply never fell behind.
    const gapsMs: number[] = [];
    let lastSendMs = -1;
    pi.setSender(async () => {
      const now = Date.now();
      if (lastSendMs >= 0) gapsMs.push(now - lastSendMs);
      lastSendMs = now;
    });
    pi.startMeterValues(vcn);
    const epochMs = Date.now();

    // 3 healthy intervals — index-based, each call is a fixed relative advance.
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    // The event loop blocks for 9 intervals (90s) of true wall time.
    clockOffsetMs += 9 * INTERVAL_MS;

    // Loop resumes; run 60s more of timer time in 600ms steps so every
    // catch-up tick (scheduled wallIntervalMs/10 = 1000ms apart) is observed.
    for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(600);

    const elapsedWallS = (Date.now() - epochMs) / 1000;
    const expectedWh = WH_PER_WALL_S * elapsedWallS;
    const meteredWh = pi.getEnergyWh(vcn.id);
    const groundTruthWh = pi.getGroundTruthEnergyWh(vcn.id);
    pi.stopMeterValues(vcn.id);

    // The mechanism F010 describes MUST have occurred, or the rest is vacuous:
    // at least one pair of sends `wallIntervalMs / 10` apart instead of a full
    // interval. Measured minimum gap is exactly 1000ms.
    expect(Math.min(...gapsMs)).toBeLessThanOrEqual(INTERVAL_MS / 10);

    // ...and yet energy is NOT inflated. Tolerance is one full interval of Wh:
    // the loop can only sample on tick boundaries, so that much quantisation
    // error is inherent and harmless. Measured: 360Wh vs 360Wh expected.
    const toleranceWh = WH_PER_WALL_S * INTERVAL_S;
    expect(meteredWh).toBeLessThanOrEqual(expectedWh + toleranceWh);
    expect(groundTruthWh).toBeLessThanOrEqual(expectedWh + toleranceWh);
    expect(meteredWh).toBeGreaterThanOrEqual(expectedWh - toleranceWh);
    expect(groundTruthWh).toBeGreaterThanOrEqual(expectedWh - toleranceWh);
  });

  // ─── The REAL defect the F010 area hides (this test FAILS on current source) ─
  //
  // The catch-up burst gets the tick COUNT right, but every catch-up tick values
  // the whole missed interval at `vcn.currentPowerKw` AS READ RIGHT NOW. The loop
  // took no sample at all during the stall, so it back-fills a 90s blind window
  // with the post-stall power reading.
  //
  // With power flat across the stall that is harmless — the test above measures
  // 1.000. When power changes across the stall boundary it is not: the scheduler's
  // 50ms loop resumes and walks power to its new setpoint long before the
  // MeterValues backlog (spaced wallIntervalMs/10 = 1000ms) has drained, so the
  // burst prices 90s of near-idle charging at the post-stall rate.
  //
  // Measured here: 420.1Wh billed against 240.3Wh actually drawn — 1.75x. The
  // mirror case (7.2kW during the stall, near-idle after) reads 0.25x, so this is
  // misattribution in both directions, not a one-way inflation.
  // ─── F135: the MeterValues loop must not price a blind window at a spot read ─
  //
  // The realistic stall is NOT "the whole process froze". The scheduler tick and
  // the MeterValues timer are separate timers, and at 1000 VCNs the MeterValues
  // callbacks queue behind the 50 ms scheduler ticks — so the scheduler keeps
  // integrating truthfully while MeterValues falls behind. That is what this
  // models, and it is the case the old code got wrong: it reconstructed energy as
  // `vcn.currentPowerKw × configured interval`, so each catch-up tick billed a
  // window it never observed at the power it happened to read on resume.
  //
  // (An earlier draft of this test moved vcn.currentPowerKw DURING the stall with
  // no scheduler running. That cannot happen: currentPowerKw only changes inside
  // updatePowerModel, which needs the scheduler. It modelled an oracle, not the
  // system.)
  //
  // The VCN here exposes cumulativeEnergyWh as a getter over the known power
  // schedule — exactly what vcn.js now accumulates at 50 ms — so the assertion is
  // against the true integral, not against another reconstruction.
  it('reads the scheduler integral instead of back-filling at the post-stall power', async () => {
    const IDLE_KW = 0.01;   // near-idle, but non-zero: exactly 0 takes the
                            // meterValueWhIncrement stub branch instead
    const BUSY_KW = 7.2;
    const SWITCH_AT_S = 120;  // 30s healthy + 90s stalled, then power steps up

    const pi = new PhysicsIntegration({
      voltageV: VOLTAGE_V,
      runSeed: 1,
      meterValuesIntervalSeconds: INTERVAL_S,
    });

    const epochMs = Date.now();
    /** Ground truth the 50 ms scheduler would have integrated by wall time `nowMs`. */
    const trueWhAt = (nowMs: number) => {
      const elapsedS = (nowMs - epochMs) / 1000;
      const idleS = Math.min(elapsedS, SWITCH_AT_S);
      const busyS = Math.max(0, elapsedS - SWITCH_AT_S);
      return (idleS * IDLE_KW + busyS * BUSY_KW) / 3.6;
    };

    const vcn = {
      id: 'vcn_shift',
      currentPowerKw: IDLE_KW,
      getEffectiveTarget: () => 0,
      get cumulativeEnergyWh() { return trueWhAt(Date.now()); },
    };

    pi.setSender(async () => {});
    pi.startMeterValues(vcn);

    // 30s healthy.
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    // MeterValues blocks 90s. The scheduler does NOT — trueWhAt keeps advancing.
    clockOffsetMs += 9 * INTERVAL_MS;
    vcn.currentPowerKw = BUSY_KW;

    for (let i = 0; i < 200; i++) await vi.advanceTimersByTimeAsync(600);

    const trueWh = trueWhAt(Date.now());
    const meteredWh = pi.getEnergyWh(vcn.id);
    const groundTruthWh = pi.getGroundTruthEnergyWh(vcn.id);
    pi.stopMeterValues(vcn.id);

    // One interval at the higher power is fair sampling slack — the register can
    // only be READ on a tick boundary even though it ACCUMULATES continuously.
    const toleranceWh = (BUSY_KW * INTERVAL_S) / 3.6;
    expect(meteredWh).toBeLessThanOrEqual(trueWh + toleranceWh);
    expect(meteredWh).toBeGreaterThanOrEqual(trueWh - toleranceWh);
    // The old code billed ~420 Wh here against ~240 Wh drawn — 1.75x.
    expect(groundTruthWh).toBeCloseTo(trueWh, 6);
  });

  it('never lets the metered register run backwards', async () => {
    // The register is monotonic and startSession resets it, so the increment is
    // clamped at 0. Guards against a negative increment if a VCN's accumulator
    // is ever reset mid-loop.
    const pi = new PhysicsIntegration({
      voltageV: VOLTAGE_V,
      runSeed: 1,
      meterValuesIntervalSeconds: INTERVAL_S,
    });
    let cumulative = 500;
    const vcn = {
      id: 'vcn_reset',
      currentPowerKw: 7.2,
      getEffectiveTarget: () => 0,
      get cumulativeEnergyWh() { return cumulative; },
    };
    pi.setSender(async () => {});
    pi.startMeterValues(vcn);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(pi.getEnergyWh(vcn.id)).toBe(500);

    cumulative = 0;  // session restart mid-loop
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    // Read BEFORE stopping: stopMeterValues deletes the register, so a read
    // after it returns 0 and the assertion would be measuring the teardown.
    const afterReset = pi.getEnergyWh(vcn.id);
    pi.stopMeterValues(vcn.id);
    expect(afterReset).toBeGreaterThanOrEqual(500);
  });
});
