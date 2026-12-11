#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Headless driver for `EvPhysicsSimulator` — the fast path for EV-model validation.
 *
 * WHY THIS EXISTS
 *   `tools/ev_model_validation_e2e.py` used to validate the simulator by standing up a mock
 *   CSMS, running a full `vcn-bench` scenario over a real WebSocket, and parsing MeterValues back
 *   out of the telemetry JSONL. That took ~110 s of wall time per model and only worked at all
 *   because the scenario ran in accelerated time mode (speed 10).
 *
 *   Accelerated mode was not free. It forced three compensations into the comparison, all of
 *   which have now been deleted along with it:
 *     - a `/10` subprocess timeout,
 *     - a ±2 s exclusion mask around every setpoint transition,
 *     - a ±3 s auto-align shift for "systematic OCPP pipeline delay".
 *   Setpoint transitions are precisely where ramp rate, response latency and dead band are
 *   proven, so the old harness was skipping the most load-bearing part of its own comparison.
 *
 *   Physics fidelity does not need a socket. This driver runs the simulator in a pure
 *   index-based loop — no clock, no scheduler, no CSMS, no telemetry — so it finishes in
 *   milliseconds and every sample, transitions included, is comparable.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   It does not build the setpoint timeline. Python already computes that (including the
 *   `min(limit_a, max_charge_a)` cap) and passes it in verbatim, so there is exactly one
 *   implementation of that logic and the two sides cannot drift.
 *
 *   It does not cover the OCPP/adapter/telemetry path. That is not what this validates, and it
 *   is covered by `adapters/ocpp16j/physics_integration.test.ts` and the protocol suites.
 *
 * TIME
 *   `i * dtS`, never an accumulator — float drift over thousands of steps is real, and the
 *   Python reference uses `np.arange`, which is exact.
 *
 * USAGE
 *   npx tsx tools/ev-sim-drive.ts <input.json> <output.json>
 *
 * INPUT  { voltage_v, seed, dt_s, params: EvModelParams, setpoints_a: number[] }
 * OUTPUT { current_a: number[] }   — one sample per input setpoint, same length
 */

import { readFileSync, writeFileSync } from 'fs';
import { EvPhysicsSimulator } from '../adapters/ocpp16j/ev_physics_simulator.js';
import type { EvModelParams } from '../adapters/ocpp16j/ev_physics_simulator.js';

interface DriveInput {
  voltage_v: number;
  seed: number;
  dt_s: number;
  params: EvModelParams;
  /** Setpoint in amps for each step, already capped by the caller. */
  setpoints_a: number[];
}

function main(): void {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    console.error('usage: ev-sim-drive.ts <input.json> <output.json>');
    process.exit(2);
  }

  const input = JSON.parse(readFileSync(inputPath, 'utf-8')) as DriveInput;
  const { voltage_v: voltageV, seed, dt_s: dtS, params, setpoints_a: setpointsA } = input;

  if (!Array.isArray(setpointsA) || setpointsA.length === 0) {
    console.error('ev-sim-drive: setpoints_a must be a non-empty array');
    process.exit(2);
  }
  if (!(dtS > 0)) {
    console.error(`ev-sim-drive: dt_s must be > 0 (got ${dtS})`);
    process.exit(2);
  }

  // `voltage_v` inside params wins over the site voltage — see EvModelParams.voltage_v (F015).
  const sim = new EvPhysicsSimulator(params, voltageV, seed);
  const effectiveV = sim.voltageV;
  const aToKw = (a: number) => (a * effectiveV) / 1000;
  const kwToA = (kw: number) => (kw * 1000) / effectiveV;

  const currentA: number[] = new Array(setpointsA.length);

  // Warm-up. The simulator starts at 0 kW, but the Python reference starts already SETTLED at
  // `initial_sp + offset(initial_sp)` — it models an EV mid-session, not one plugging in. Without
  // this the first samples are a spurious ramp from zero and every model fails on RMSE.
  //
  // A single zero-length `update` is not enough: it only files the first target as PENDING,
  // behind the model's response latency, so `activeTargetKw` is still 0. Promote the pending
  // target by hand and seat the output on it, which is exactly what the reference does with
  // `current_val = initial_sp + get_offset(initial_sp); active_target = current_val;
  //  pending_target = None`.
  sim.update(0, 0, aToKw(setpointsA[0]));
  if (sim.pendingTargetKw !== null) {
    sim.activeTargetKw = sim.pendingTargetKw;
    sim.pendingTargetKw = null;
    sim.pendingTargetTimeS = null;
  }
  sim.currentPowerKw = sim.activeTargetKw;

  for (let i = 0; i < setpointsA.length; i++) {
    // Index-based time, not an accumulator.
    sim.update(i * dtS, i === 0 ? 0 : dtS, aToKw(setpointsA[i]));
    currentA[i] = kwToA(sim.getCurrentPowerKw());
  }

  writeFileSync(outputPath, JSON.stringify({ current_a: currentA }), 'utf-8');
}

main();
