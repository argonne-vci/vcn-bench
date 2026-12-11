// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ProfileManager
 *
 * Owns all smart charging profile state for every VCN connected to the
 * OCPP 1.6J adapter.  Previously this state lived as seven separate Maps on
 * Ocpp16jAdapter; extracting it here gives a single, testable ownership
 * boundary and a clear cleanup contract (FOUND-06 fix).
 *
 * Maps owned:
 *   profileStore      — vcnId → Map<purpose, Map<stackLevel, profile>>
 *   profileIndex      — vcnId → Map<profileId, { purpose, stackLevel }>
 *   transactionStartTime — vcnId → number  (start of Relative profile clock)
 *   periodTimers      — vcnId → timer handle (next period-boundary transition)
 *
 * Three further Maps — profileAcceptTime, activeProfile, envelopeSchedule —
 * were removed 2026-09-14 (F061). All three were write-only: nothing outside
 * the test-only introspection helpers ever read them, so they cost memory per
 * VCN at fleet scale and bought nothing. The effective envelope is derived
 * from profileStore on demand.
 */

// ─── Type Definitions ────────────────────────────────────────────────────────

export interface ChargingSchedulePeriod {
  startPeriod: number;       // seconds from schedule start
  limit: number;             // in chargingRateUnit
  numberPhases?: number;
}

export interface ChargingSchedule {
  duration?: number;
  startSchedule?: string;    // ISO 8601
  chargingRateUnit: 'A' | 'W';
  chargingSchedulePeriod: ChargingSchedulePeriod[];
  minChargingRate?: number;
}

export interface ChargingProfile {
  chargingProfileId?: number;
  transactionId?: number;
  stackLevel: number;
  chargingProfilePurpose: 'ChargePointMaxProfile' | 'TxDefaultProfile' | 'TxProfile';
  chargingProfileKind: 'Absolute' | 'Recurring' | 'Relative';
  validFrom?: string;
  validTo?: string;
  chargingSchedule?: ChargingSchedule;
}

/** Minimal VCN interface required by ProfileManager for envelope application. */
export interface VcnLike {
  id: string;
  config?: { max_power_kw?: number };
  currentSessionId?: string | number;
  setEnvelope?: (params: EnvelopeParams) => void | Promise<void>;
  executeAction?: (action: string, params: EnvelopeParams) => void | Promise<void>;
  getEffectiveTarget?: () => number;
}

export interface EnvelopeParams {
  min_kw: number;
  max_kw: number;
  session_id?: string | number;
  /** Marks this as the adapter's own recomputed real OCPP limit, not a
   *  scenario-driven demand-response cap — see vcn.js setEnvelope/getEffectiveTarget. */
  natural?: boolean;
}

export interface ProfileManagerConfig {
  voltageV: number;
  phases: number;
  applySmartCharging?: boolean;
  /** Optional override for "apply smart charging" canonical action name. */
  controlEnvelopeAction?: string;
  /** Clock accessor returning logical time in ms. Falls back to Date.now(). */
  getNow?: () => number;
  /** Clock speed multiplier (default 1). Used to scale timer delays. */
  /** Telemetry writer (optional, pass-through for envelope events). */
  telemetryWriter?: {
    writeEvent: (type: string, payload: unknown, meta: unknown) => void;
  };
  runId?: string | null;
}

/** Maximum number of charging profiles stored per purpose per VCN. */
export const MAX_PROFILES_PER_PURPOSE = 20;

/**
 * Max phases physically possible at each NA nominal voltage this platform
 * supports (`shared/voltage.ts` NOMINAL_VOLTAGES). 120 V and 240 V are
 * single-phase (240 V is NA L2 split-phase, one circuit, not 3-phase); 277 V
 * is a single leg (phase-to-neutral) of a 480 V 3-phase WYE service, also
 * single-phase on its own. Only 208 V and 480 V are true 3-phase line
 * voltages. A CSMS does not necessarily know this station's actual wiring and
 * may send `numberPhases: 3` on every SetChargingProfile regardless of the
 * connected station — so trusting it unclamped tripled the effective power
 * limit on a 240 V single-phase VCN (6 A requested, 4.32 kW applied instead
 * of 1.44 kW).
 */
const MAX_PHASES_BY_VOLTAGE: Record<number, number> = {
  120: 1,
  208: 3,
  240: 1,
  277: 1,
  480: 3,
};

// ─── ProfileManager ──────────────────────────────────────────────────────────

export class ProfileManager {
  private readonly config: Required<Omit<ProfileManagerConfig, 'telemetryWriter' | 'runId'>> &
    Pick<ProfileManagerConfig, 'telemetryWriter' | 'runId'>;

  // The Maps that were previously scattered on Ocpp16jAdapter:
  private readonly profileStore: Map<string, Map<string, Map<number, ChargingProfile>>> = new Map();
  private readonly profileIndex: Map<string, Map<number, { purpose: string; stackLevel: number }>> = new Map();
  private readonly transactionStartTime: Map<string, number> = new Map();
  private readonly periodTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  constructor(config: ProfileManagerConfig) {
    this.config = {
      voltageV: config.voltageV,
      phases: config.phases,
      applySmartCharging: config.applySmartCharging ?? true,
      controlEnvelopeAction: config.controlEnvelopeAction ?? 'control.envelope',
      getNow: config.getNow ?? (() => Date.now()),
      telemetryWriter: config.telemetryWriter,
      runId: config.runId ?? null,
    };
  }

  // ─── Configuration Accessors ────────────────────────────────────────────
  //
  // F095: the orchestrator used to reach through `as unknown as { config: ... }`
  // to write these two, because `config` is private. That cast defeated the
  // privacy AND the type checker. OcppMessaging already exposed the same pair;
  // ProfileManager now matches it.

  // Typed off ProfileManagerConfig rather than a repeated literal, so the setter
  // cannot drift from the field it writes.
  setTelemetryWriter(writer: ProfileManagerConfig['telemetryWriter']): void {
    this.config.telemetryWriter = writer;
  }

  setRunId(runId: string | null): void {
    this.config.runId = runId;
  }

  // ─── Profile Storage ────────────────────────────────────────────────────

  /**
   * Store a charging profile in the three-level purpose/stackLevel structure.
   * Mirrors the former _storeProfile method on Ocpp16jAdapter.
   */
  storeProfile(vcnId: string, csChargingProfile: ChargingProfile): void {
    const purpose = csChargingProfile.chargingProfilePurpose ?? 'TxProfile';
    const stackLevel = csChargingProfile.stackLevel ?? 0;
    const profileId = csChargingProfile.chargingProfileId;

    if (!this.profileStore.has(vcnId)) {
      this.profileStore.set(vcnId, new Map());
    }
    const purposeMap = this.profileStore.get(vcnId)!;
    if (!purposeMap.has(purpose)) {
      purposeMap.set(purpose, new Map());
    }
    purposeMap.get(purpose)!.set(stackLevel, csChargingProfile);

    // Enforce depth limit: evict lowest stack level if over MAX_PROFILES_PER_PURPOSE
    const stackMap = purposeMap.get(purpose)!;
    if (stackMap.size > MAX_PROFILES_PER_PURPOSE) {
      let lowestKey = Infinity;
      for (const key of stackMap.keys()) {
        if (key < lowestKey) lowestKey = key;
      }
      const evicted = stackMap.get(lowestKey);
      stackMap.delete(lowestKey);
      if (evicted?.chargingProfileId !== undefined) {
        this.profileIndex.get(vcnId)?.delete(evicted.chargingProfileId);
      }
    }

    // Index by profileId
    if (!this.profileIndex.has(vcnId)) {
      this.profileIndex.set(vcnId, new Map());
    }
    if (profileId !== undefined) {
      this.profileIndex.get(vcnId)!.set(profileId, { purpose, stackLevel });
    }
  }

  /**
   * Remove profiles matching the given filters.
   * Returns the count of profiles removed.
   */
  removeProfile(vcnId: string, filters: {
    id?: number;
    chargingProfilePurpose?: string;
    stackLevel?: number;
  } = {}): number {
    const purposeMap = this.profileStore.get(vcnId);
    if (!purposeMap) return 0;

    let removed = 0;

    if (filters.id !== undefined) {
      const indexMap = this.profileIndex.get(vcnId);
      if (indexMap && indexMap.has(filters.id)) {
        const entry = indexMap.get(filters.id)!;
        const stackMap = purposeMap.get(entry.purpose);
        if (stackMap) {
          stackMap.delete(entry.stackLevel);
          if (stackMap.size === 0) purposeMap.delete(entry.purpose);
          removed++;
        }
        indexMap.delete(filters.id);
      }
      return removed;
    }

    for (const [purpose, stackMap] of [...purposeMap.entries()]) {
      if (filters.chargingProfilePurpose && filters.chargingProfilePurpose !== purpose) continue;
      for (const [stackLevel, profile] of [...stackMap.entries()]) {
        if (filters.stackLevel !== undefined && filters.stackLevel !== stackLevel) continue;
        stackMap.delete(stackLevel);
        removed++;
        const indexMap = this.profileIndex.get(vcnId);
        if (indexMap && profile.chargingProfileId !== undefined) {
          indexMap.delete(profile.chargingProfileId);
        }
      }
      if (stackMap.size === 0) purposeMap.delete(purpose);
    }

    return removed;
  }

  /** Returns true if any profiles are stored for vcnId. */
  hasProfile(vcnId: string): boolean {
    const purposeMap = this.profileStore.get(vcnId);
    return !!purposeMap && purposeMap.size > 0;
  }

  /** Set the transaction start time for Relative profile clock. */
  setTransactionStartTime(vcnId: string, time: number): void {
    this.transactionStartTime.set(vcnId, time);
  }

  /** Get the effective (highest stack-level) profile for a purpose. */
  getEffectiveProfile(vcnId: string, purpose: string): ChargingProfile | null {
    const purposeMap = this.profileStore.get(vcnId);
    if (!purposeMap) return null;
    const stackMap = purposeMap.get(purpose);
    if (!stackMap || stackMap.size === 0) return null;

    let highestLevel = -1;
    let effectiveProfile: ChargingProfile | null = null;
    for (const [stackLevel, profile] of stackMap) {
      if (stackLevel > highestLevel) {
        highestLevel = stackLevel;
        effectiveProfile = profile;
      }
    }
    return effectiveProfile;
  }

  /** Get the raw purposeMap for a vcnId (used by GetCompositeSchedule). */
  getPurposeMap(vcnId: string): Map<string, Map<number, ChargingProfile>> | undefined {
    return this.profileStore.get(vcnId);
  }

  // ─── Limit Computation ──────────────────────────────────────────────────

  /**
   * Resolve one purpose's prevailing profile to a limit in kW at `atOffsetS`
   * seconds from now. Returns null when the purpose has no profile, no active
   * period, or an unrecognised rate unit.
   */
  private _purposeLimitKw(
    vcnId: string,
    purpose: string,
    atOffsetS: number,
  ): number | null {
    const profile = this.getEffectiveProfile(vcnId, purpose);
    if (!profile) return null;

    const periodResult = this._resolveCurrentPeriodLimit(vcnId, profile, atOffsetS);
    if (!periodResult) return null;

    const sched = profile.chargingSchedule;
    if (!sched) return null;

    if (sched.chargingRateUnit === 'A') {
      const maxPhases = MAX_PHASES_BY_VOLTAGE[this.config.voltageV] ?? this.config.phases;
      const phases = periodResult.numberPhases !== undefined
        ? Math.min(periodResult.numberPhases, maxPhases)
        : this.config.phases;
      return (periodResult.limit * this.config.voltageV * phases) / 1000;
    }
    if (sched.chargingRateUnit === 'W') {
      return periodResult.limit / 1000;
    }
    return null;
  }

  /**
   * Compute the effective limit (kW) for a VCN, per OCPP 1.6 §3.13.
   *
   * F019: this used to take `min` across ALL THREE purposes. The spec merges
   * only TWO schedules.
   *
   *   §3.13.1 "If a transaction-specific profile with purpose TxProfile is
   *   present, it SHALL overrule the default charging profile with purpose
   *   TxDefaultProfile for the duration of the current transaction only."
   *
   *   §3.13.1 "The final schedule constraints that apply to a transaction are
   *   determined by merging the profiles with purposes ChargePointMaxProfile
   *   with the profile TxProfile or the TxDefaultProfile in case no profile of
   *   purpose TxProfile is provided."
   *
   *   §3.13.3 "This Composite Schedule is calculated by taking the minimum
   *   value for each time interval."
   *
   * So `min` is right — over ChargePointMaxProfile and the transaction profile,
   * where the transaction profile is TxProfile ELSE TxDefaultProfile. Folding
   * TxDefaultProfile into the same `min` makes it a second ceiling instead of a
   * default, which is what "overrule" forbids: TxDefaultProfile 16 A with
   * TxProfile 32 A returned 3.84 kW where the spec requires 7.68 kW. A CSMS
   * raising a limit mid-transaction was silently held down at the default.
   *
   * @param atOffsetS Seconds ahead of now to evaluate at (F020). 0 = now.
   */
  computeEffectiveLimitKw(vcnId: string, atOffsetS = 0): number | null {
    const purposeMap = this.profileStore.get(vcnId);
    if (!purposeMap || purposeMap.size === 0) return null;

    // TxProfile overrules TxDefaultProfile — `??` and not `min`, and it falls
    // through only when TxProfile yields NO limit at this instant (absent, or
    // its schedule has not started yet).
    const txKw =
      this._purposeLimitKw(vcnId, 'TxProfile', atOffsetS)
      ?? this._purposeLimitKw(vcnId, 'TxDefaultProfile', atOffsetS);

    // ChargePointMaxProfile is the only hard ceiling.
    const maxKw = this._purposeLimitKw(vcnId, 'ChargePointMaxProfile', atOffsetS);

    if (txKw === null) return maxKw;
    if (maxKw === null) return txKw;
    return Math.min(txKw, maxKw);
  }

  /**
   * Compute and apply the effective envelope to a VCN.
   * Mirrors the former _applyEffectiveEnvelope method.
   */
  applyEffectiveEnvelope(vcnId: string, vcn: VcnLike): void {
    if (!this.config.applySmartCharging) return;

    let maxKw = this.computeEffectiveLimitKw(vcnId);
    if (maxKw === null) {
      maxKw = (vcn.config?.max_power_kw) ?? (this.config.voltageV * 32 / 1000);
    }

    const envelopeParams: EnvelopeParams = { min_kw: 0, max_kw: maxKw, natural: true };
    const sessId = vcn.currentSessionId;
    if (sessId !== undefined) envelopeParams.session_id = sessId;

    if (typeof vcn.setEnvelope === 'function') {
      Promise.resolve(vcn.setEnvelope(envelopeParams)).catch(() => {});
    } else if (typeof vcn.executeAction === 'function') {
      Promise.resolve(vcn.executeAction(this.config.controlEnvelopeAction, envelopeParams)).catch(() => {});
    } else if (this.config.telemetryWriter) {
      const evt = {
        vcn_id: vcnId,
        min_kw: 0,
        max_kw: maxKw,
        session_id: sessId
      };
      this.config.telemetryWriter.writeEvent('control.envelope_received', evt, {
        runId: this.config.runId,
        vcnId,
        sourceModule: 'adapter'
      });
    }
  }

  // ─── Period Scheduling ──────────────────────────────────────────────────

  /**
   * Schedule a timer for the next period boundary.
   * The callback will invoke the provided applyEnvelope function.
   */
  scheduleNextPeriodTransition(
    vcnId: string,
    vcn: VcnLike,
    onTransition: (vcn: VcnLike) => void
  ): void {
    const existing = this.periodTimers.get(vcnId);
    if (existing) {
      clearTimeout(existing);
      this.periodTimers.delete(vcnId);
    }

    const purposeMap = this.profileStore.get(vcnId);
    if (!purposeMap) return;

    let nearestMs = Infinity;
    const now = this.config.getNow();

    for (const [, stackMap] of purposeMap) {
      for (const [, profile] of stackMap) {
        const sched = profile.chargingSchedule;
        if (!sched) continue;
        const periods = Array.isArray(sched.chargingSchedulePeriod)
          ? sched.chargingSchedulePeriod
          : [];
        if (periods.length <= 1) continue;

        const refTime = this._resolveReferenceTime(vcnId, profile);
        const elapsedS = (now - refTime) / 1000;

        for (const period of periods) {
          const startPeriod = period.startPeriod ?? 0;
          if (startPeriod > elapsedS) {
            const msUntil = (startPeriod - elapsedS) * 1000;
            if (msUntil < nearestMs) nearestMs = msUntil;
            break;
          }
        }
      }
    }

    if (nearestMs < Infinity && nearestMs > 0) {
      const timer = setTimeout(() => {
        this.periodTimers.delete(vcnId);
        onTransition(vcn);
      }, nearestMs);
      this.periodTimers.set(vcnId, timer);
    }
  }

  // ─── Cleanup (FOUND-06 Fix) ─────────────────────────────────────────────

  /**
   * Clear ALL profile state for a VCN — called on disconnect / unenroll.
   *
   * FOUND-06 fix: previously _clearProfileState on Ocpp16jAdapter left
   * orphaned entries for every disconnected VCN.  This method deletes all
   * owned Map entries atomically and is idempotent.
   */
  clearAll(vcnId: string): void {
    this.profileStore.delete(vcnId);
    this.profileIndex.delete(vcnId);
    this.transactionStartTime.delete(vcnId);
    const timer = this.periodTimers.get(vcnId);
    if (timer) {
      clearTimeout(timer);
      this.periodTimers.delete(vcnId);
    }
  }

  // ─── Internal Helpers ───────────────────────────────────────────────────

  /** Resolve the reference time for a profile (Absolute or Relative). */
  private _resolveReferenceTime(vcnId: string, profile: ChargingProfile): number {
    const kind = profile.chargingProfileKind;
    if (kind === 'Relative') {
      return this.transactionStartTime.get(vcnId) ?? this.config.getNow();
    }
    const sched = profile.chargingSchedule;
    if (sched?.startSchedule) {
      return new Date(sched.startSchedule).getTime();
    }
    if (profile.validFrom) {
      return new Date(profile.validFrom).getTime();
    }
    return this.config.getNow();
  }

  /**
   * Resolve a profile's active period at `atOffsetS` seconds from now.
   *
   * F020: the offset exists because GetCompositeSchedule has to walk the
   * schedule forward in time. It previously called this with no time argument
   * inside its own `for (t = 0; t <= duration; ...)` loop, so every iteration
   * returned the same period and exactly one composite period was ever emitted
   * — a 2-period TxProfile reported as flat.
   *
   * @param atOffsetS Seconds ahead of now. 0 (the default) = the live limit,
   *   which is what every caller other than GetCompositeSchedule wants.
   */
  private _resolveCurrentPeriodLimit(
    vcnId: string,
    profile: ChargingProfile,
    atOffsetS = 0,
  ): ChargingSchedulePeriod | null {
    const sched = profile.chargingSchedule;
    if (!sched) return null;
    const periods = Array.isArray(sched.chargingSchedulePeriod)
      ? sched.chargingSchedulePeriod
      : [];
    if (periods.length === 0) return null;

    const refTime = this._resolveReferenceTime(vcnId, profile);
    const elapsedS = (this.config.getNow() - refTime) / 1000 + atOffsetS;

    let activePeriod: ChargingSchedulePeriod | null = null;
    for (const period of periods) {
      // OCPP 1.6 §Table 6 marks startPeriod mandatory, but some real CSMS
      // senders omit it on a schedule's first/only period, relying on the
      // implicit "period 0 starts the schedule" reading. `undefined <=
      // elapsedS` is always false in JS, so without this default the period
      // never activates and the limit is silently ignored forever —
      // SetChargingProfile gets Accepted but never curtails.
      const startPeriod = period.startPeriod ?? 0;
      if (startPeriod <= elapsedS) {
        activePeriod = period;
      } else {
        break;
      }
    }
    return activePeriod;
  }

  // ─── Test-only introspection helpers ────────────────────────────────────

  /** Returns true if there is a pending period timer for vcnId. */
  _hasPeriodTimer(vcnId: string): boolean {
    return this.periodTimers.has(vcnId);
  }

  /** Returns the raw profileStore entry count for vcnId (0 when cleared). */
  _profileStoreSize(vcnId: string): number {
    const m = this.profileStore.get(vcnId);
    if (!m) return 0;
    let count = 0;
    for (const [, stackMap] of m) count += stackMap.size;
    return count;
  }

  /** Returns true if profileIndex has any entry for vcnId. */
  _profileIndexHas(vcnId: string): boolean {
    const m = this.profileIndex.get(vcnId);
    return !!m && m.size > 0;
  }

  /** Returns true if transactionStartTime has entry for vcnId. */
  _transactionStartTimeHas(vcnId: string): boolean {
    return this.transactionStartTime.has(vcnId);
  }
}
