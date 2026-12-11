// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * PhysicsIntegration
 *
 * Owns the MeterValues loop, EV physics simulators, cumulative energy counters,
 * and per-VCN generation counters that prevent concurrent loops.
 *
 * Previously these concerns lived as Maps and ~200 lines of private methods on
 * Ocpp16jAdapter. Extracting them here gives a clear ownership boundary and a
 * reliable FOUND-06 cleanup path. The class owns six Maps:
 *   - vcnMeterValuesTimers     — vcnId → timer handle
 *   - vcnEnergyWh              — vcnId → cumulative Wh
 *   - vcnMeterValuesGeneration — vcnId → generation counter
 *   - vcnPhysicsSimulators     — vcnId → EvPhysicsSimulator instance
 *   - vcnGroundTruthEnergyWh   — vcnId → cumulative Wh from physics, unmetered
 *   - vcnVoltageProcesses      — vcnId → VoltageProcess
 *
 * FOUND-06 fix: cleanup(vcnId) stops MeterValues, deletes the physics
 * simulator, energy counter, and generation counter — no orphaned entries
 * remain after a disconnect.
 */

import { EvPhysicsSimulator } from './ev_physics_simulator.js';
import type { EvModelParams } from './ev_physics_simulator.js';
import { mulberry32, gaussianNoise } from "../../shared/random.js";
// F050: was an inline new Date().toISOString().
import { isoNow } from "../../core/utils/time.js";

// ─── Type Definitions ─────────────────────────────────────────────────────────

export interface PhysicsIntegrationConfig {
  meterValuesIntervalSeconds?: number;
  meterValueWhIncrement?: number;
  voltageV?: number;
  connectorId?: number;
  /** PRNG seed propagated from the run; used to seed VoltageProcess for deterministic OU noise. */
  runSeed?: number;
}

export interface MeterValuesOptions {
  ev_model_params?: EvModelParams;
}

/** Minimal VCN interface required by PhysicsIntegration. */
export interface VcnPhysicsLike {
  id: string;
  getEffectiveTarget?: () => number;
  updatePowerModel?: (logicalS: number, deltaS: number) => void;
  getPhysicsLimitedPower?: () => number;
  currentPowerKw?: number;
}

/** Minimal send function type (decouples from OcppMessaging for testability). */
export type MeterValuesSender = (
  vcn: VcnPhysicsLike,
  action: string,
  payload: object
) => Promise<void>;

/** Minimal session accessor: returns current transactionId. */
export type TransactionIdGetter = (vcnId: string) => number | undefined;

/** Envelope application callback: called on each MeterValues tick. */
export type EnvelopeApplier = (vcn: VcnPhysicsLike) => void;

/** Energy target resolver getter. */
export type EnergyTargetResolverGetter = (vcnId: string) => (() => void) | undefined;

export type TargetEnergyKwhGetter = (vcnId: string) => number | undefined;

export type EnergyTargetResolverDeleter = (vcnId: string) => void;

// ─── Stochastic Voltage Process (OU) ─────────────────────────────────────────



/**
 * djb2-style hash of a string XOR'd with a numeric seed.
 * Deterministic, order-independent across VCN IDs.
 */
function djb2Hash(seed: number, str: string): number {
  let hash = seed ^ 0x12345678;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

/**
 * Per-VCN PRNG seed for `EvPhysicsSimulator`.
 *
 * Every construction site MUST use this. The simulator's `seed` argument defaults
 * to 42, and neither production site passed one — so all 1000 VCNs in a run drew
 * the identical mulberry32 sequence and `noise_std_a` produced perfectly
 * correlated fleet noise instead of the sqrt(N) cancellation a measurement-noise
 * model implies (F016). `VoltageProcess` already used this same djb2(runSeed,
 * vcnId) pattern, which is what made the omission visible.
 *
 * Deterministic: same runSeed + same vcnId always yields the same seed, so runs
 * stay reproducible.
 */
export function physicsSeedFor(runSeed: number, vcnId: string): number {
  return djb2Hash(runSeed, vcnId);
}

/**
 * Ornstein-Uhlenbeck stochastic voltage process.
 *
 * Models realistic grid-voltage variation:
 *   - θ = 1/600 s⁻¹ (10-min mean-reversion half-life)
 *   - Steady-state std ≈ 1.5% of nominalV
 *   - ANSI C84.1 Range A clamp: [0.95·V, 1.05·V] (Range B opt-in)
 *
 * Cohort correlation: all VCNs in a run share the same `runSeed`-seeded
 * cohort PRNG, so they see the same grid noise trajectory. Each VCN adds a
 * fixed per-VCN offset (drawn once from djb2(runSeed, vcnId)) so readings
 * differ slightly but are correlated.
 */
export class VoltageProcess {
  private readonly nominalV: number;
  private readonly theta: number;          // mean-reversion rate (1/s)
  private readonly sigmaOU: number;        // diffusion coefficient
  private readonly vcnOffset: number;      // fixed per-VCN offset (V)
  private readonly rangeB: boolean;
  private readonly cohortRng: () => number;
  private currentV: number;

  constructor(
    nominalV: number,
    runSeed: number,
    vcnId: string,
    options?: { rangeB?: boolean }
  ) {
    this.nominalV = nominalV;
    this.rangeB = options?.rangeB ?? false;

    // OU parameters
    this.theta = 1 / 600; // 10-min mean-reversion half-life

    // Steady-state variance = σ² / (2θ) → σ = std * sqrt(2θ)
    // Target std ≈ 1.5% of nominalV
    const targetStd = 0.015 * nominalV;
    this.sigmaOU = targetStd * Math.sqrt(2 * this.theta);

    // Cohort RNG seeded from runSeed alone — same for all VCNs in the run
    this.cohortRng = mulberry32(runSeed);

    // Per-VCN fixed offset: one draw from vcn-specific seed, scaled to ±0.5%
    const vcnRng = mulberry32(djb2Hash(runSeed, vcnId));
    this.vcnOffset = (vcnRng() - 0.5) * 2 * 0.005 * nominalV;

    // Start at nominal
    this.currentV = nominalV;
  }

  /**
   * Advance the OU process by deltaS seconds and return the actual voltage.
   * Clamps to ANSI C84.1 Range A (or B if opted in).
   */
  step(deltaS: number): number {
    const alpha = Math.exp(-this.theta * deltaS);
    const noiseVar = (1 - Math.exp(-2 * this.theta * deltaS)) / (2 * this.theta);
    const noiseStd = this.sigmaOU * Math.sqrt(noiseVar);

    // OU update: pull toward nominal + apply Gaussian shock
    this.currentV =
      this.nominalV +
      (this.currentV - this.nominalV) * alpha +
      noiseStd * gaussianNoise(this.cohortRng);

    // Apply per-VCN fixed offset then clamp
    const raw = this.currentV + this.vcnOffset;
    const lo = this.rangeB ? 0.917 * this.nominalV : 0.95 * this.nominalV;
    const hi = this.rangeB ? 1.058 * this.nominalV : 1.05 * this.nominalV;
    return Math.max(lo, Math.min(hi, raw));
  }
}

// ─── PhysicsIntegration ───────────────────────────────────────────────────────

export class PhysicsIntegration {
  private readonly config: Required<PhysicsIntegrationConfig>;

  // Four Maps previously on Ocpp16jAdapter:
  private readonly vcnMeterValuesTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private readonly vcnEnergyWh: Map<string, number> = new Map();
  private readonly vcnMeterValuesGeneration: Map<string, number> = new Map();
  private readonly vcnPhysicsSimulators: Map<string, EvPhysicsSimulator> = new Map();

  // Ground-truth energy accumulator — integrates physics model power over time.
  // Unlike vcnEnergyWh (OCPP MeterValues metered), this tracks the physics simulator
  // integral independently, providing a dual-source comparison for meter accuracy metrics.
  private readonly vcnGroundTruthEnergyWh: Map<string, number> = new Map();

  // Per-VCN stochastic voltage processes (OU model).
  private readonly vcnVoltageProcesses: Map<string, VoltageProcess> = new Map();

  // Injected collaborators (set after construction)
  private sender: MeterValuesSender | null = null;
  private getTransactionId: TransactionIdGetter = () => undefined;
  private applyEnvelope: EnvelopeApplier = () => {};
  private getEnergyTargetResolver: EnergyTargetResolverGetter = () => undefined;
  private getTargetEnergyKwh: TargetEnergyKwhGetter = () => undefined;
  private deleteEnergyTargetResolver: EnergyTargetResolverDeleter = () => {};
  private onMeterSample: ((vcnId: string, powerKw: number, energyKwh: number, setpointKw: number) => void) | null = null;

  constructor(config: PhysicsIntegrationConfig = {}) {
    this.config = {
      meterValuesIntervalSeconds: config.meterValuesIntervalSeconds ?? 10,
      meterValueWhIncrement: config.meterValueWhIncrement ?? 250,
      voltageV: config.voltageV ?? 240, // CLI direct-use fallback (NA L2 split-phase); scenario path always supplies voltage_v via bridge
      connectorId: config.connectorId ?? 1,
      runSeed: config.runSeed ?? 0,
    };
  }

  // ─── Collaborator Injection ────────────────────────────────────────────────

  /** Set the function used to send MeterValues frames. */
  setSender(sender: MeterValuesSender): void {
    this.sender = sender;
  }

  /** Set the function used to get the current transactionId for a VCN. */
  setTransactionIdGetter(getter: TransactionIdGetter): void {
    this.getTransactionId = getter;
  }

  /** Set the function that applies the effective envelope on each tick. */
  setEnvelopeApplier(applier: EnvelopeApplier): void {
    this.applyEnvelope = applier;
  }

  /** Set clock speed accessor from the orchestrator. */
  /** Set energy target resolver accessors from SessionManager. */
  setEnergyTargetAccessors(
    getter: EnergyTargetResolverGetter,
    targetKwhGetter: TargetEnergyKwhGetter,
    deleter: EnergyTargetResolverDeleter
  ): void {
    this.getEnergyTargetResolver = getter;
    this.getTargetEnergyKwh = targetKwhGetter;
    this.deleteEnergyTargetResolver = deleter;
  }

  /** Set callback invoked on each MeterValues tick with metered power/energy. */
  setOnMeterSample(cb: (vcnId: string, powerKw: number, energyKwh: number, setpointKw: number) => void): void {
    this.onMeterSample = cb;
  }

  /** Update meterValuesIntervalSeconds (e.g. from per-scenario configure()). */
  setMeterValuesInterval(seconds: number): void {
    this.config.meterValuesIntervalSeconds = seconds;
  }

  /** Update meterValueWhIncrement. */
  setMeterValueWhIncrement(increment: number): void {
    this.config.meterValueWhIncrement = increment;
  }

  // ─── Physics Simulator Access ──────────────────────────────────────────────

  getPhysicsSimulator(vcnId: string): EvPhysicsSimulator | undefined {
    return this.vcnPhysicsSimulators.get(vcnId);
  }

  setPhysicsSimulator(vcnId: string, sim: EvPhysicsSimulator): void {
    this.vcnPhysicsSimulators.set(vcnId, sim);
  }

  getEnergyWh(vcnId: string): number {
    return this.vcnEnergyWh.get(vcnId) ?? 0;
  }

  addEnergyWh(vcnId: string, deltaWh: number): void {
    this.vcnEnergyWh.set(vcnId, (this.vcnEnergyWh.get(vcnId) ?? 0) + deltaWh);
  }

  /**
   * Returns cumulative ground-truth energy in Wh for a VCN.
   * Ground-truth energy is the physics model integral (currentPowerKw × deltaS),
   * as opposed to vcnEnergyWh which is the OCPP MeterValues metered energy.
   */
  getGroundTruthEnergyWh(vcnId: string): number {
    return this.vcnGroundTruthEnergyWh.get(vcnId) ?? 0;
  }

  // ─── MeterValues Loop ─────────────────────────────────────────────────────

  /**
   * Start the MeterValues loop for a VCN.
   * Sends periodic MeterValues calls while the connection remains open and
   * the session is active. Energy consumption is incremented deterministically
   * by meterValueWhIncrement (or from physics simulator) after each send.
   */
  startMeterValues(vcn: VcnPhysicsLike, options: MeterValuesOptions = {}): void {
    // Clear any existing loop
    const existing = this.vcnMeterValuesTimers.get(vcn.id);
    if (existing) {
      clearTimeout(existing);
      this.vcnMeterValuesTimers.delete(vcn.id);
    }

    // Initialize energy counters for this VCN
    if (!this.vcnEnergyWh.has(vcn.id)) {
      this.vcnEnergyWh.set(vcn.id, 0);
    }
    if (!this.vcnGroundTruthEnergyWh.has(vcn.id)) {
      this.vcnGroundTruthEnergyWh.set(vcn.id, 0);
    }

    // Increment generation counter to invalidate any existing loops
    const gen = (this.vcnMeterValuesGeneration.get(vcn.id) ?? 0) + 1;
    this.vcnMeterValuesGeneration.set(vcn.id, gen);

    // Create physics simulator if ev_model_params provided and not already set
    // (orchestrator creates + warms up the simulator before calling startMeterValues)
    if (options.ev_model_params && !this.vcnPhysicsSimulators.has(vcn.id)) {
      const sim = new EvPhysicsSimulator(
        options.ev_model_params,
        this.config.voltageV,
        physicsSeedFor(this.config.runSeed, vcn.id),
      );
      this.vcnPhysicsSimulators.set(vcn.id, sim);
    }

    // Create VoltageProcess for stochastic grid-voltage variation.
    // runSeed=0 when not provided (CLI/test path) — deterministic but uncorrelated.
    if (!this.vcnVoltageProcesses.has(vcn.id)) {
      const vp = new VoltageProcess(this.config.voltageV, this.config.runSeed, vcn.id);
      this.vcnVoltageProcesses.set(vcn.id, vp);
    }

    // Absolute time alignment: keep MeterValues on fixed schedule regardless of delays
    const intervalMs = this.config.meterValuesIntervalSeconds * 1000;
    // Real time only since 2026-09-10: wall interval IS the logical interval. This used to be
    // `intervalMs / clockSpeed` for accelerated mode, which no longer exists.
    const wallIntervalMs = intervalMs;
    const epochMs = Date.now();
    let tickCount = 0;

    const sendMeter = async () => {
      // Check if this loop is still the current generation (prevents concurrent loops)
      if (this.vcnMeterValuesGeneration.get(vcn.id) !== gen) return;

      // Schedule next send aligned to absolute wall-clock timeline (drift correction)
      tickCount++;
      const nextSendTime = epochMs + (tickCount + 1) * wallIntervalMs;
      const delay = Math.max(Math.round(wallIntervalMs / 10), nextSendTime - Date.now());
      const timer = setTimeout(sendMeter, delay);
      this.vcnMeterValuesTimers.set(vcn.id, timer);

      // Recompute effective envelope on each tick (handles multi-period transitions
      // where setTimeout-based timers may not fire on time under load)
      this.applyEnvelope(vcn);

      // Read power from VCN's authoritative physics model (updated every 50ms by
      // scheduler). MeterValues does NOT run its own simulation — it samples the
      // single source of truth so charts are consistent.
      const deltaS = this.config.meterValuesIntervalSeconds;
      const energy = this.vcnEnergyWh.get(vcn.id) ?? 0;
      const powerKw = vcn.currentPowerKw ?? 0;

      // F135: when the VCN carries the scheduler's 50 ms integral, that IS the
      // meter register — this tick's increment is simply how far it advanced.
      // No reconstruction from a spot reading, so a late loop cannot bill a
      // blind window at the wrong power. clamped at 0 because the register is
      // monotonic and startSession resets it.
      const vcnCumulativeWh = (vcn as unknown as { cumulativeEnergyWh?: number }).cumulativeEnergyWh;
      const useVcnIntegral = typeof vcnCumulativeWh === 'number';

      let effectivePowerW: number;
      let energyIncrementWh: number;

      if (useVcnIntegral) {
        energyIncrementWh = Math.max(0, (vcnCumulativeWh as number) - energy);
        // Power.Active.Import stays the INSTANTANEOUS reading, not an average
        // derived from the increment — that is what the measurand means.
        effectivePowerW = powerKw * 1000;
      } else if (powerKw > 0) {
        effectivePowerW = powerKw * 1000;
        energyIncrementWh = powerKw * deltaS / 3.6;
      } else if (this.vcnPhysicsSimulators.has(vcn.id)) {
        // Physics model says zero power (activation delay / ramp-up) — emit 0
        effectivePowerW = 0;
        energyIncrementWh = 0;
      } else {
        // Stub/CSMS-driven session with no physics simulator: use fixed increment
        energyIncrementWh = this.config.meterValueWhIncrement;
        effectivePowerW = energyIncrementWh * 3600 / deltaS;
      }

      // Advance stochastic voltage process to get actual voltage for this tick.
      // Physics model uses fixed nominal voltage internally; MeterValues reports
      // the stochastic actual voltage so current readings reflect grid variation.
      const voltageProcess = this.vcnVoltageProcesses.get(vcn.id);
      const actualVoltageV = voltageProcess
        ? voltageProcess.step(deltaS)
        : this.config.voltageV;

      const currentA = effectivePowerW / actualVoltageV;
      const energyKwh = energy / 1000;
      const transactionId = this.getTransactionId(vcn.id);

      const payload = this._buildMeterValuesPayload({
        connectorId: this.config.connectorId,
        transactionId,
        energyKwh,
        effectivePowerW,
        currentA,
        voltageV: actualVoltageV,
      });

      // Update VCN metered state for live dashboard + notify callback for telemetry.
      const meterPowerKw = powerKw;
      const setpointKw = typeof vcn.getEffectiveTarget === 'function' ? vcn.getEffectiveTarget() : 0;
      (vcn as any).lastMeterPowerKw = meterPowerKw;
      (vcn as any).lastMeterEnergyKwh = energyKwh;
      if (this.onMeterSample) {
        this.onMeterSample(vcn.id, meterPowerKw, energyKwh, setpointKw);
      }

      try {
        if (this.sender) {
          await this.sender(vcn, 'MeterValues', payload);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`MeterValues error: ${msg}`);
      }

      // F135 — BOTH registers now read the scheduler's 50 ms trapezoidal integral
      // off the VCN (vcn.js updatePowerModel), instead of reconstructing energy
      // from one instantaneous reading × the CONFIGURED interval.
      //
      // Metered reads it too, and that is deliberate: a real meter's
      // Energy.Active.Import.Register keeps counting while REPORTING is late. It
      // does not multiply a spot reading by the nominal interval, which is what
      // made a stalled loop bill a blind window at the post-stall power —
      // measured 1.75x one way and 0.25x the other.
      //
      // Consequence to be explicit about: metered and ground truth now agree by
      // construction, so `meter_accuracy_pct` is structurally 100%. That metric
      // was ALREADY vacuous — before this change both sides evaluated the very
      // same `powerKw * deltaS / 3.6` expression, and it read exactly 100 in 39
      // of the 46 scorecards on disk (the other 7 are stub sessions where the
      // fixed meterValueWhIncrement made it garbage instead — one reads 22592%).
      // Making it meaningful needs a real meter-error model (accuracy class,
      // register quantisation), which is a product decision. Filed as F136.
      //
      // Fall back to the old spot-sample integral when the VCN has no
      // accumulator, so the stub adapter and any non-scheduler caller still work.
      const newEnergyWh = energy + energyIncrementWh;
      this.vcnEnergyWh.set(vcn.id, newEnergyWh);
      if (useVcnIntegral) {
        this.vcnGroundTruthEnergyWh.set(vcn.id, vcnCumulativeWh as number);
      } else {
        const groundTruthIncrementWh = powerKw * deltaS / 3.6;
        const prevGroundTruth = this.vcnGroundTruthEnergyWh.get(vcn.id) ?? 0;
        this.vcnGroundTruthEnergyWh.set(vcn.id, prevGroundTruth + groundTruthIncrementWh);
      }

      // Check energy-gated stop target
      const resolver = this.getEnergyTargetResolver(vcn.id);
      if (resolver) {
        const targetKwh = this.getTargetEnergyKwh(vcn.id);
        const currentKwh = newEnergyWh / 1000;
        if (targetKwh !== undefined && currentKwh >= targetKwh) {
          this.deleteEnergyTargetResolver(vcn.id);
          resolver();
        }
      }
    };

    // Schedule first send after one interval
    const timer = setTimeout(sendMeter, wallIntervalMs);
    this.vcnMeterValuesTimers.set(vcn.id, timer);
  }

  /**
   * Stop the MeterValues loop for a VCN.
   * Increments generation counter to invalidate any running sendMeter loops.
   */
  stopMeterValues(vcnId: string): void {
    // Increment generation to invalidate any running loops
    const gen = (this.vcnMeterValuesGeneration.get(vcnId) ?? 0) + 1;
    this.vcnMeterValuesGeneration.set(vcnId, gen);
    const timer = this.vcnMeterValuesTimers.get(vcnId);
    if (timer) {
      clearTimeout(timer);
      this.vcnMeterValuesTimers.delete(vcnId);
    }
    this.vcnEnergyWh.delete(vcnId);
    this.vcnGroundTruthEnergyWh.delete(vcnId);
    this.vcnVoltageProcesses.delete(vcnId);
  }

  private _buildMeterValuesPayload(params: {
    connectorId: number;
    transactionId: number | undefined;
    energyKwh: number;
    effectivePowerW: number;
    currentA: number;
    /** Actual voltage to report in the Voltage measurand (may differ from nominal due to OU process). */
    voltageV?: number;
  }): object {
    const reportedVoltageV = params.voltageV ?? this.config.voltageV;
    return {
      connectorId: params.connectorId,
      transactionId: params.transactionId,
      meterValue: [
        {
          timestamp: isoNow(),
          sampledValue: [
            {
              value: String(Math.round(params.energyKwh * 100000) / 100000),
              context: 'Sample.Periodic',
              format: 'Raw',
              measurand: 'Energy.Active.Import.Register',
              location: 'Outlet',
              unit: 'kWh',
            },
            {
              value: String(Math.round(params.effectivePowerW * 100) / 100),
              context: 'Sample.Periodic',
              format: 'Raw',
              measurand: 'Power.Active.Import',
              location: 'Outlet',
              unit: 'W',
            },
            {
              value: String(Math.round(params.currentA * 100) / 100),
              context: 'Sample.Periodic',
              format: 'Raw',
              measurand: 'Current.Import',
              location: 'Outlet',
              unit: 'A',
            },
            {
              value: String(Math.round(reportedVoltageV * 10) / 10),
              context: 'Sample.Periodic',
              format: 'Raw',
              measurand: 'Voltage',
              location: 'Outlet',
              unit: 'V',
            },
          ],
        },
      ],
    };
  }

  // ─── Cleanup (FOUND-06 Fix) ───────────────────────────────────────────────

  /**
   * Clean up ALL physics state for a vcnId.
   *
   * FOUND-06 fix: stops MeterValues loop, deletes physics simulator, energy
   * counter, and generation counter. Previously _cleanupConnection on
   * Ocpp16jAdapter omitted vcnPhysicsSimulators and vcnMeterValuesGeneration,
   * leaving those entries to grow unbounded. This method deletes all four Map
   * entries atomically and is idempotent.
   */
  cleanup(vcnId: string): void {
    // Stop the MeterValues loop (increments generation, clears timer)
    const gen = (this.vcnMeterValuesGeneration.get(vcnId) ?? 0) + 1;
    this.vcnMeterValuesGeneration.set(vcnId, gen);
    const timer = this.vcnMeterValuesTimers.get(vcnId);
    if (timer) {
      clearTimeout(timer);
      this.vcnMeterValuesTimers.delete(vcnId);
    }

    // FOUND-06 fix: delete all Maps
    this.vcnEnergyWh.delete(vcnId);
    this.vcnGroundTruthEnergyWh.delete(vcnId);
    this.vcnPhysicsSimulators.delete(vcnId);
    this.vcnMeterValuesGeneration.delete(vcnId);
    this.vcnVoltageProcesses.delete(vcnId);
  }

  // ─── Test-only introspection helpers ──────────────────────────────────────

  /** Returns true if vcnMeterValuesTimers has an entry for vcnId. */
  _timerHas(vcnId: string): boolean {
    return this.vcnMeterValuesTimers.has(vcnId);
  }

  /** Returns true if vcnEnergyWh has an entry for vcnId. */
  _energyWhHas(vcnId: string): boolean {
    return this.vcnEnergyWh.has(vcnId);
  }

  /** Returns true if vcnMeterValuesGeneration has an entry for vcnId. */
  _generationHas(vcnId: string): boolean {
    return this.vcnMeterValuesGeneration.has(vcnId);
  }

  /** Returns true if vcnPhysicsSimulators has an entry for vcnId. */
  _simulatorHas(vcnId: string): boolean {
    return this.vcnPhysicsSimulators.has(vcnId);
  }
}
