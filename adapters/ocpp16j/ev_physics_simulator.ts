// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { mulberry32, gaussianNoise } from "../../shared/random.js";
/**
 * EV Physics Simulator
 *
 * Models real EV charging behavior: asymmetric ramp rates, direction-dependent
 * latency, per-setpoint offset table, dead band, quantization, and measurement
 * noise. Instantiated per-VCN by the OCPP adapter when ev_model_params are
 * provided in the session config.
 *
 * All physics parameters are in the ampere domain and converted to kW using
 * the configured EVSE voltage.
 */

export interface EvModelParams {
  /**
   * The EVSE's own nominal voltage, set per VCN from the `evse_type` by
   * `scenario/generator.js:246,444` (see `vcn_runtime/ev_models.js:54-60`, which
   * has 120 V and 208 V entries). When present this WINS over the `voltageV`
   * constructor argument, because that one carries the site-level
   * `model.nominal_voltage_v` and the two legitimately differ on
   * generator-produced scenarios. See F015.
   */
  voltage_v?: number;
  ramp_rate_up_a_per_s: number;
  ramp_rate_down_a_per_s: number;
  response_latency_s: { up: number; down: number } | number;
  resolution: {
    dead_band_a: { up: number; down: number };
    quantization_step_a: number;
    noise_std_a: number;
  };
  offset_table?: [number, number][];
  /**
   * The vehicle's own real max charge current, from the EV model data
   * (`vcn_runtime/ev_models.js`, threaded through by `resolveEvModelParams`
   * in `server/bridge.ts`). Absent when no EV model was assigned to this VCN
   * (e.g. no `evModelConfig` on the scenario at all) — falls back to a 32 A
   * default ceiling in the constructor, never to `Infinity`.
   *
   * This is the ONLY place the vehicle's real charge-rate spec is enforced.
   * The OCPP envelope/profile system (`profile_manager.ts`) only knows about
   * site/charger-side limits and has no notion of the vehicle's own ceiling,
   * so without this clamp a VCN can be told, and will try, to draw more
   * power than its simulated EV could ever actually accept — including
   * briefly maxing out to whatever ceiling is in effect (a stray scenario
   * `max_power_kw`, or the site limit) before the first real
   * SetChargingProfile narrows things down.
   */
  max_charge_a?: number;
}



export class EvPhysicsSimulator {
  voltageV: number;
  rampRateUpKwPerS: number;
  rampRateDownKwPerS: number;
  latencyUpS: number;
  latencyDownS: number;
  offsetTable: [number, number][] | null;
  deadBandUpA: number;
  deadBandDownA: number;
  quantizationStepA: number;
  noiseStdA: number;
  currentPowerKw: number;
  activeTargetKw: number;
  pendingTargetKw: number | null;
  pendingTargetTimeS: number | null;
  lastAcceptedSetpointA: number;
  rng: () => number;
  maxChargeA: number;

  /**
   * @param evModelParams - Parameters from ev_models_data.json via scenario generator
   * @param voltageV - Site nominal voltage, used ONLY when evModelParams.voltage_v
   *   is absent. Every amp-denominated parameter here (ramp rates, dead bands,
   *   quantization) describes the EV/EVSE, so the EVSE's own voltage is the
   *   correct basis for converting them to kW. See F015 and the `voltage_v` doc
   *   comment on EvModelParams.
   * @param seed - PRNG seed for deterministic noise. Callers MUST derive this per
   *   VCN via `physicsSeedFor(runSeed, vcnId)`; the 42 default exists for tests
   *   only. Leaving it at the default gives every VCN in the fleet the identical
   *   noise sequence, which is F016.
   */
  constructor(evModelParams: EvModelParams, voltageV: number, seed: number = 42) {
    const effectiveVoltageV = evModelParams.voltage_v ?? voltageV;
    this.voltageV = effectiveVoltageV;

    // Asymmetric ramp rates (convert A/s to kW/s)
    this.rampRateUpKwPerS = (evModelParams.ramp_rate_up_a_per_s || 10) * effectiveVoltageV / 1000;
    this.rampRateDownKwPerS = (evModelParams.ramp_rate_down_a_per_s || 10) * effectiveVoltageV / 1000;

    // Direction-dependent response latency (seconds)
    const latency = evModelParams.response_latency_s;
    if (typeof latency === 'object' && latency !== null) {
      this.latencyUpS = (latency as { up: number; down: number }).up || 0;
      this.latencyDownS = (latency as { up: number; down: number }).down || 0;
    } else {
      this.latencyUpS = (latency as number) || 0;
      this.latencyDownS = (latency as number) || 0;
    }

    // Per-setpoint offset table: [[setpoint_a, offset_a], ...]
    this.offsetTable = evModelParams.offset_table || null;

    // Resolution parameters
    const res = evModelParams.resolution || ({} as EvModelParams['resolution']);
    const deadBand = res.dead_band_a || ({} as { up: number; down: number });
    this.deadBandUpA = deadBand.up ?? 0.5;
    this.deadBandDownA = deadBand.down ?? 0.5;
    this.quantizationStepA = res.quantization_step_a || 0;
    this.noiseStdA = res.noise_std_a || 0;

    // Internal state
    this.currentPowerKw = 0;
    this.activeTargetKw = 0;        // target after latency expires
    this.pendingTargetKw = null;     // target waiting for latency
    this.pendingTargetTimeS = null;  // wall time when pending target activates
    this.lastAcceptedSetpointA = 0;  // for dead band comparison (in amp domain)

    // Seeded PRNG for noise
    this.rng = mulberry32(seed);

    // Vehicle's own hard ceiling. No model picked at all (max_charge_a absent)
    // falls back to the same 32 A default used elsewhere (profile_manager.ts,
    // index.ts) instead of Infinity — otherwise a scenario with no EV model
    // configured has no vehicle-side ceiling and will chase whatever the CSMS
    // or site limit hands it, however physically implausible.
    this.maxChargeA = evModelParams.max_charge_a ?? 32;
  }

  /**
   * Convert amps to kW using configured voltage.
   */
  _aToKw(amps: number): number {
    return amps * this.voltageV / 1000;
  }

  /**
   * Convert kW to amps using configured voltage.
   */
  _kwToA(kw: number): number {
    return kw * 1000 / this.voltageV;
  }

  /**
   * Piecewise-linear interpolation of offset from offset table.
   * @param currentA - Current in amps
   * @returns Offset in amps
   */
  interpolateOffset(currentA: number): number {
    if (!this.offsetTable || this.offsetTable.length === 0) return 0;
    if (this.offsetTable.length === 1) return this.offsetTable[0][1];

    // Clamp to table boundaries
    if (currentA <= this.offsetTable[0][0]) return this.offsetTable[0][1];
    if (currentA >= this.offsetTable[this.offsetTable.length - 1][0]) {
      return this.offsetTable[this.offsetTable.length - 1][1];
    }

    // Binary search for bracketing interval
    let lo = 0;
    let hi = this.offsetTable.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >>> 1;
      if (this.offsetTable[mid][0] <= currentA) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const [spLo, offLo] = this.offsetTable[lo];
    const [spHi, offHi] = this.offsetTable[hi];
    if (spHi === spLo) return offLo;
    const t = (currentA - spLo) / (spHi - spLo);
    return offLo + t * (offHi - offLo);
  }

  /**
   * Update the simulator state. Called each MeterValues tick.
   *
   * @param logicalS - Current wall time in seconds
   * @param deltaS - Time since last update in seconds
   * @param rawTargetKw - Raw target power from VCN (envelope-limited)
   */
  update(logicalS: number, deltaS: number, rawTargetKw: number): void {
    // Step 1: Dead band filter (in amp domain). Clamp to the vehicle's own
    // real max first — no OCPP envelope, site limit, or scenario default is
    // allowed to make the simulated EV draw more than it actually could.
    const rawTargetA = Math.min(this._kwToA(rawTargetKw), this.maxChargeA);
    const diffA = rawTargetA - this.lastAcceptedSetpointA;
    const deadBand = diffA > 0 ? this.deadBandUpA : this.deadBandDownA;

    let acceptedTargetA = this.lastAcceptedSetpointA;
    if (Math.abs(diffA) >= deadBand || rawTargetA === 0) {
      acceptedTargetA = rawTargetA;
      this.lastAcceptedSetpointA = acceptedTargetA;
    }

    // Apply per-setpoint offset to get the target the EV actually settles to
    const offsetA = this.interpolateOffset(acceptedTargetA);
    const targetWithOffsetKw = this._aToKw(acceptedTargetA + offsetA);

    // Step 2: Direction-dependent latency
    if (Math.abs(targetWithOffsetKw - this.activeTargetKw) > 0.001) {
      // Target changed — check if we need to (re-)queue
      if (this.pendingTargetKw === null) {
        const latency = targetWithOffsetKw > this.activeTargetKw
          ? this.latencyUpS
          : this.latencyDownS;
        this.pendingTargetKw = targetWithOffsetKw;
        this.pendingTargetTimeS = logicalS + latency;
      } else if (Math.abs(targetWithOffsetKw - this.pendingTargetKw) > 0.001) {
        const pendingDir = this.pendingTargetKw > this.activeTargetKw ? 1 : -1;
        const newDir = targetWithOffsetKw > this.activeTargetKw ? 1 : -1;
        this.pendingTargetKw = targetWithOffsetKw;
        // Only reset timer when direction reverses; same-direction steps keep
        // the original timer so a rapid storm of stepping commands doesn't
        // continuously defer the latency expiry.
        if (newDir !== pendingDir) {
          const latency = newDir > 0 ? this.latencyUpS : this.latencyDownS;
          this.pendingTargetTimeS = logicalS + latency;
        }
      }
    }

    // Check if pending target's latency has expired
    if (this.pendingTargetKw !== null && logicalS >= (this.pendingTargetTimeS as number)) {
      this.activeTargetKw = this.pendingTargetKw;
      this.pendingTargetKw = null;
      this.pendingTargetTimeS = null;
    }

    // Step 3: Asymmetric ramp toward active target
    const diff = this.activeTargetKw - this.currentPowerKw;
    if (Math.abs(diff) < 0.0001) {
      this.currentPowerKw = this.activeTargetKw;
    } else if (diff > 0) {
      const maxChange = this.rampRateUpKwPerS * deltaS;
      this.currentPowerKw += Math.min(diff, maxChange);
    } else {
      const maxChange = this.rampRateDownKwPerS * deltaS;
      this.currentPowerKw -= Math.min(-diff, maxChange);
    }

    // Step 4: Noise injection (applied to internal state)
    if (this.noiseStdA > 0 && this.currentPowerKw > 0) {
      const noiseA = gaussianNoise(this.rng) * this.noiseStdA;
      const noisyA = this._kwToA(this.currentPowerKw) + noiseA;
      this.currentPowerKw = this._aToKw(Math.max(0, noisyA));
    }

    // Floor at zero
    if (this.currentPowerKw < 0) this.currentPowerKw = 0;
  }

  /**
   * Get the current physics-limited power output, with quantization applied
   * to the reported value only (not the internal accumulator).
   *
   * Quantizing the internal accumulator would snap small per-tick ramp
   * increments back to 0 when ramp_rate * deltaS < quantization_step/2,
   * permanently stalling low-ramp-rate VCNs at 0 kW.
   *
   * @returns Power in kW
   */
  getCurrentPowerKw(): number {
    if (this.quantizationStepA > 0 && this.currentPowerKw > 0) {
      let outA = this._kwToA(this.currentPowerKw);
      outA = Math.round(outA / this.quantizationStepA) * this.quantizationStepA;
      return this._aToKw(outA);
    }
    return this.currentPowerKw;
  }
}
