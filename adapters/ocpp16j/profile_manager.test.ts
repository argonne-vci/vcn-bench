// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ProfileManager unit tests
 *
 * Covers:
 *  - Profile storage (store, remove, priority resolution)
 *  - Effective limit computation (single purpose, multiple purposes, no profiles)
 *  - clearAll (FOUND-06 fix) — all 7 Maps flushed, idempotent
 *  - Unit conversion (Amps → kW, Watts → kW)
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { ProfileManager } from './profile_manager.js';
import type { ChargingProfile, VcnLike } from './profile_manager.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeProfile(overrides: Partial<ChargingProfile> = {}): ChargingProfile {
  return {
    chargingProfileId: 1,
    stackLevel: 0,
    chargingProfilePurpose: 'TxProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: {
      chargingRateUnit: 'W',
      chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000 }],
    },
    ...overrides,
  };
}

function makeManager(
  overrides: { voltageV?: number; phases?: number; applySmartCharging?: boolean; getNow?: () => number } = {}
) {
  return new ProfileManager({
    // 240 V NA L2 split-phase is the platform default. 230 V is a REGRESSION
    // marker here: server/bridge.ts rejects it outright, so A→kW arithmetic
    // validated at 230 V is validated at a voltage no run can use (F074).
    voltageV: overrides.voltageV ?? 240,
    phases: overrides.phases ?? 1,
    applySmartCharging: overrides.applySmartCharging ?? true,
    getNow: overrides.getNow ?? (() => 0),
  });
}

// ─── Profile Storage ─────────────────────────────────────────────────────────

describe('ProfileManager — storage', () => {
  let pm: ProfileManager;

  beforeEach(() => {
    pm = makeManager();
  });

  it('stores a ChargePointMaxProfile and retrieves it as effective profile', () => {
    const vcnId = 'vcn-1';
    const profile = makeProfile({
      chargingProfileId: 10,
      stackLevel: 0,
      chargingProfilePurpose: 'ChargePointMaxProfile',
    });
    pm.storeProfile(vcnId, profile);
    expect(pm.getEffectiveProfile(vcnId, 'ChargePointMaxProfile')).toEqual(profile);
  });

  it('resolves the highest stack-level profile as effective', () => {
    const vcnId = 'vcn-1';
    const lowProfile = makeProfile({ chargingProfileId: 1, stackLevel: 0 });
    const highProfile = makeProfile({
      chargingProfileId: 2,
      stackLevel: 3,
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 5000 }],
      },
    });
    pm.storeProfile(vcnId, lowProfile);
    pm.storeProfile(vcnId, highProfile);
    expect(pm.getEffectiveProfile(vcnId, 'TxProfile')).toEqual(highProfile);
  });

  it('removeProfile cleans up profileStore and profileIndex', () => {
    const vcnId = 'vcn-1';
    const profile = makeProfile({ chargingProfileId: 42 });
    pm.storeProfile(vcnId, profile);

    expect(pm.getEffectiveProfile(vcnId, 'TxProfile')).not.toBeNull();
    pm.removeProfile(vcnId, { id: 42 });
    expect(pm.getEffectiveProfile(vcnId, 'TxProfile')).toBeNull();
  });

  it('removeProfile by purpose removes all stack levels for that purpose', () => {
    const vcnId = 'vcn-1';
    pm.storeProfile(vcnId, makeProfile({ chargingProfileId: 1, stackLevel: 0, chargingProfilePurpose: 'TxProfile' }));
    pm.storeProfile(vcnId, makeProfile({ chargingProfileId: 2, stackLevel: 1, chargingProfilePurpose: 'TxProfile' }));
    pm.storeProfile(vcnId, makeProfile({ chargingProfileId: 3, stackLevel: 0, chargingProfilePurpose: 'TxDefaultProfile' }));

    pm.removeProfile(vcnId, { chargingProfilePurpose: 'TxProfile' });

    expect(pm.getEffectiveProfile(vcnId, 'TxProfile')).toBeNull();
    // TxDefaultProfile remains
    expect(pm.getEffectiveProfile(vcnId, 'TxDefaultProfile')).not.toBeNull();
  });

  it('hasProfile returns false when no profiles stored', () => {
    expect(pm.hasProfile('vcn-new')).toBe(false);
  });

  it('hasProfile returns true after storing a profile', () => {
    pm.storeProfile('vcn-1', makeProfile());
    expect(pm.hasProfile('vcn-1')).toBe(true);
  });

  it('getEffectiveProfile returns null when no profiles for that vcnId', () => {
    expect(pm.getEffectiveProfile('none', 'TxProfile')).toBeNull();
  });
});

// ─── Effective Limit Computation ─────────────────────────────────────────────

describe('ProfileManager — computeEffectiveLimitKw', () => {
  it('returns null when no profiles are stored', () => {
    const pm = makeManager();
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeNull();
  });

  it('returns limit in kW for a single TxProfile with rate unit W', () => {
    // getNow returns 0 so startPeriod 0 is always the active period
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(7, 2);
  });

  it('returns minimum kW when ChargePointMaxProfile and TxProfile both present', () => {
    const pm = makeManager({ getNow: () => 0 });
    // ChargePointMaxProfile: 5 kW
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'ChargePointMaxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 5000 }],
      },
    }));
    // TxProfile: 7 kW
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 2,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 7000 }],
      },
    }));
    // Effective = min(5, 7) = 5 kW
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(5, 2);
  });
});

// ─── OCPP 1.6 §3.13 profile precedence (F019) ────────────────────────────────
//
// Verified against the OCPP 1.6 edition 2 spec, section 3.13 (p.25-26):
//
//   §3.13.1  "If a transaction-specific profile with purpose TxProfile is
//             present, it SHALL overrule the default charging profile with
//             purpose TxDefaultProfile for the duration of the current
//             transaction only."
//   §3.13.1  "The final schedule constraints ... are determined by merging the
//             profiles with purposes ChargePointMaxProfile with the profile
//             TxProfile or the TxDefaultProfile in case no profile of purpose
//             TxProfile is provided."
//   §3.13.3  "This Composite Schedule is calculated by taking the minimum value
//             for each time interval."
//
// So: min over TWO inputs — ChargePointMaxProfile, and (TxProfile ELSE
// TxDefaultProfile). The implementation took min over all THREE, which turned
// TxDefaultProfile into a second ceiling and made "overrule" impossible.
//
// Not one pre-existing test placed TxDefaultProfile and TxProfile on the same
// VCN, which is why this survived. All conversions below are 240 V / 1 phase:
// 16 A = 3.84 kW, 32 A = 7.68 kW.
// ─────────────────────────────────────────────────────────────────────────────

describe('ProfileManager — §3.13 precedence (F019)', () => {
  type Purpose = NonNullable<ChargingProfile['chargingProfilePurpose']>;

  /** Amp-denominated profile at `limitA`, active from t=0. */
  function ampProfile(id: number, purpose: Purpose, limitA: number): ChargingProfile {
    return makeProfile({
      chargingProfileId: id,
      chargingProfilePurpose: purpose,
      chargingSchedule: {
        chargingRateUnit: 'A',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: limitA, numberPhases: 1 }],
      },
    });
  }

  function wattProfile(id: number, purpose: Purpose, limitW: number): ChargingProfile {
    return makeProfile({
      chargingProfileId: id,
      chargingProfilePurpose: purpose,
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: limitW }],
      },
    });
  }

  it('TxProfile overrules TxDefaultProfile when it RAISES the limit', () => {
    // The headline defect. Before the fix this returned min(3.84, 7.68) = 3.84:
    // a CSMS lifting a transaction above the site default was silently ignored.
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', ampProfile(1, 'TxDefaultProfile', 16));
    pm.storeProfile('vcn-1', ampProfile(2, 'TxProfile', 32));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(7.68, 2);
  });

  it('TxProfile overrules TxDefaultProfile when it LOWERS the limit', () => {
    // Curtailment. min() happened to give the right answer here, which is why
    // every real curtailment run still behaved correctly and the bug hid.
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', ampProfile(1, 'TxDefaultProfile', 32));
    pm.storeProfile('vcn-1', ampProfile(2, 'TxProfile', 16));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(3.84, 2);
  });

  it('ChargePointMaxProfile is a hard ceiling over TxProfile', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', wattProfile(1, 'ChargePointMaxProfile', 5000));
    pm.storeProfile('vcn-1', wattProfile(2, 'TxProfile', 7000));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(5, 2);
  });

  it('ChargePointMaxProfile caps TxDefaultProfile when no TxProfile exists', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', wattProfile(1, 'ChargePointMaxProfile', 3000));
    pm.storeProfile('vcn-1', wattProfile(2, 'TxDefaultProfile', 7000));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(3, 2);
  });

  it('all three at once: the ceiling applies, the default does not', () => {
    // CPMax 20 kW, TxDefault 4 kW, TxProfile 11 kW.
    // Spec: min(20, 11) = 11. Old behaviour: min(20, 4, 11) = 4.
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', wattProfile(1, 'ChargePointMaxProfile', 20000));
    pm.storeProfile('vcn-1', wattProfile(2, 'TxDefaultProfile', 4000));
    pm.storeProfile('vcn-1', wattProfile(3, 'TxProfile', 11000));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(11, 2);
  });

  it('falls back to TxDefaultProfile when TxProfile has no period active yet', () => {
    // "Overrule" is scoped to when the TxProfile actually yields a limit. Its
    // first period starts at t=1800, so at t=0 the default still governs.
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', wattProfile(1, 'TxDefaultProfile', 4000));
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 2,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 1800, limit: 11000 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(4, 2);
  });

  it('highest stackLevel still wins WITHIN a purpose (§3.13.2)', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', { ...wattProfile(1, 'TxProfile', 4000), stackLevel: 0 });
    pm.storeProfile('vcn-1', { ...wattProfile(2, 'TxProfile', 11000), stackLevel: 3 });
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(11, 2);
  });
});

// ─── Forward-in-time schedule evaluation (F020) ──────────────────────────────

describe('ProfileManager — schedule walked forward in time (F020)', () => {
  /** 11 kW for the first 30 min, then 7 kW. */
  function twoPeriodTxProfile(): ChargingProfile {
    return makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 11000 },
          { startPeriod: 1800, limit: 7000 },
        ],
      },
    });
  }

  it('atOffsetS selects the period in force at that time', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', twoPeriodTxProfile());
    expect(pm.computeEffectiveLimitKw('vcn-1', 0)).toBeCloseTo(11, 2);
    expect(pm.computeEffectiveLimitKw('vcn-1', 1799)).toBeCloseTo(11, 2);
    expect(pm.computeEffectiveLimitKw('vcn-1', 1800)).toBeCloseTo(7, 2);
    expect(pm.computeEffectiveLimitKw('vcn-1', 3600)).toBeCloseTo(7, 2);
  });

  it('defaults to the live limit, so existing callers are unchanged', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', twoPeriodTxProfile());
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBe(pm.computeEffectiveLimitKw('vcn-1', 0));
  });

  // The composite-schedule loop itself is covered END TO END in
  // get_composite_schedule.test.ts, which drives the real _handleInboundCall.
  // A test that RE-IMPLEMENTED that loop used to live here; it was deleted
  // because it modelled the reader rather than the writer (the F013 anti-
  // pattern) and stayed green when the `, t` argument was removed from
  // index.ts. The new test fails on exactly that mutation.
});

// ─── Unit Conversion ─────────────────────────────────────────────────────────

describe('ProfileManager — unit conversion', () => {
  it('converts Amps to kW using configured voltage and phases', () => {
    // 240 V, 1 phase, 32 A → 7.68 kW
    const pm = makeManager({ voltageV: 240, phases: 1, getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'A',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 32, numberPhases: 1 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(7.68, 2);
  });

  it('converts Watts to kW (divides by 1000)', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 11000 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(11, 2);
  });

  it('uses profile numberPhases when provided in period', () => {
    // 480 V, 3 phases, 32 A → 46.08 kW. Was 400 V — also outside
    // VALID_NOMINAL_VOLTAGES, same defect class as F074.
    const pm = makeManager({ voltageV: 480, phases: 1, getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'A',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 32, numberPhases: 3 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(46.08, 2);
  });

  it('clamps profile numberPhases to what a single-phase voltage can carry', () => {
    // A CSMS may send numberPhases: 3 on every SetChargingProfile regardless
    // of the station it's talking to. 240 V is NA L2 split-phase (one
    // circuit), so a claimed 3 phases must be clamped to 1: 6 A * 240 V =
    // 1.44 kW, not 6 A * 240 V * 3 = 4.32 kW.
    const pm = makeManager({ voltageV: 240, phases: 1, getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'A',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 6, numberPhases: 3 }],
      },
    }));
    expect(pm.computeEffectiveLimitKw('vcn-1')).toBeCloseTo(1.44, 2);
  });
});

// ─── clearAll (FOUND-06 fix) ──────────────────────────────────────────────────

describe('ProfileManager — clearAll (FOUND-06)', () => {
  let pm: ProfileManager;
  // Fixed logical time so multi-period schedules are in the future
  const FIXED_NOW_MS = 1_000; // 1 second after epoch — first period active, second at 3600s is future

  beforeEach(() => {
    vi.useFakeTimers();
    pm = new ProfileManager({
      voltageV: 240,
      phases: 1,
      applySmartCharging: true,
      getNow: () => FIXED_NOW_MS,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears all owned Maps for the given vcnId after clearAll', () => {
    const vcnId = 'vcn-leak';
    // profileStore + profileIndex
    pm.storeProfile(vcnId, makeProfile({ chargingProfileId: 1 }));
    // transactionStartTime
    pm.setTransactionStartTime(vcnId, FIXED_NOW_MS);

    // periodTimers — schedule a transition (needs a vcn with matching id)
    const vcn: VcnLike = { id: vcnId };
    // Store a multi-period profile so scheduleNextPeriodTransition actually sets a timer.
    // startSchedule = epoch (0ms), getNow() = 1000ms → elapsed = 1s.
    // Second period starts at 3600s → still in future → timer is set.
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 2,
      chargingProfileKind: 'Absolute',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [
          { startPeriod: 0, limit: 7000 },
          { startPeriod: 3600, limit: 5000 },
        ],
        startSchedule: new Date(0).toISOString(), // reference = epoch 0ms
      },
    }));
    pm.scheduleNextPeriodTransition(vcnId, vcn, () => {});
    expect(pm._hasPeriodTimer(vcnId)).toBe(true);

    // Now clearAll
    pm.clearAll(vcnId);

    // All Maps must be empty for vcnId
    expect(pm._profileStoreSize(vcnId)).toBe(0);
    expect(pm._profileIndexHas(vcnId)).toBe(false);
    expect(pm._transactionStartTimeHas(vcnId)).toBe(false);
    expect(pm._hasPeriodTimer(vcnId)).toBe(false);
  });

  it('clearAll is idempotent — calling twice does not throw', () => {
    const vcnId = 'vcn-idempotent';
    pm.storeProfile(vcnId, makeProfile());
    pm.clearAll(vcnId);
    // Second call on already-cleared vcnId must not throw
    expect(() => pm.clearAll(vcnId)).not.toThrow();
  });

  it('clearAll on an unknown vcnId does not throw', () => {
    expect(() => pm.clearAll('vcn-nonexistent')).not.toThrow();
  });

  it('clearAll does not affect other vcnIds', () => {
    const vcnA = 'vcn-a';
    const vcnB = 'vcn-b';
    pm.storeProfile(vcnA, makeProfile({ chargingProfileId: 1 }));
    pm.storeProfile(vcnB, makeProfile({ chargingProfileId: 2 }));

    pm.clearAll(vcnA);

    // vcnA cleared
    expect(pm._profileStoreSize(vcnA)).toBe(0);
    // vcnB untouched
    expect(pm._profileStoreSize(vcnB)).toBe(1);
  });
});

// ─── storeProfile eviction ────────────────────────────────────────────────────

describe('ProfileManager — storeProfile eviction', () => {
  let pm: ProfileManager;

  beforeEach(() => {
    pm = makeManager();
  });

  it('stores up to MAX_PROFILES_PER_PURPOSE profiles without eviction', () => {
    const vcnId = 'vcn-evict';
    for (let i = 0; i < 20; i++) {
      pm.storeProfile(vcnId, makeProfile({
        chargingProfileId: i,
        stackLevel: i,
        chargingProfilePurpose: 'TxProfile',
      }));
    }
    // Exactly 20 stored — no eviction
    expect(pm._profileStoreSize(vcnId)).toBe(20);
  });

  it('evicts the lowest stack-level profile when 21st profile is stored for same purpose', () => {
    const vcnId = 'vcn-evict';
    // Store 20 profiles with stackLevel 0..19, profileId 0..19
    for (let i = 0; i < 20; i++) {
      pm.storeProfile(vcnId, makeProfile({
        chargingProfileId: i,
        stackLevel: i,
        chargingProfilePurpose: 'TxProfile',
      }));
    }
    // Store 21st — should evict stackLevel=0 (lowest)
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 20,
      stackLevel: 20,
      chargingProfilePurpose: 'TxProfile',
    }));
    // Still exactly 20 profiles
    expect(pm._profileStoreSize(vcnId)).toBe(20);
    // stackLevel 0 should be evicted — effective profile is now highest stack level (20)
    expect(pm.getEffectiveProfile(vcnId, 'TxProfile')!.stackLevel).toBe(20);
  });

  it('evicted profile is removed from profileIndex', () => {
    const vcnId = 'vcn-evict-index';
    // profileId=0, stackLevel=0 is the lowest — will be evicted on 21st insert
    for (let i = 0; i < 20; i++) {
      pm.storeProfile(vcnId, makeProfile({
        chargingProfileId: i,
        stackLevel: i,
        chargingProfilePurpose: 'TxProfile',
      }));
    }
    // Store 21st to trigger eviction of profileId=0, stackLevel=0
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 20,
      stackLevel: 20,
      chargingProfilePurpose: 'TxProfile',
    }));
    // profileId=0 should be gone from index — removing it should return 0 (not found)
    const removed = pm.removeProfile(vcnId, { id: 0 });
    expect(removed).toBe(0);
  });

  it('eviction at the depth limit leaves no orphaned state behind', () => {
    const vcnId = 'vcn-evict-time';
    for (let i = 0; i < 20; i++) {
      pm.storeProfile(vcnId, makeProfile({
        chargingProfileId: i,
        stackLevel: i,
        chargingProfilePurpose: 'TxProfile',
      }));
    }
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 20,
      stackLevel: 20,
      chargingProfilePurpose: 'TxProfile',
    }));
    // After eviction of profileId=0 the store holds the 20 most recent profiles.
    expect(pm._profileStoreSize(vcnId)).toBe(20);
    // Calling clearAll should succeed (no orphaned entries)
    expect(() => pm.clearAll(vcnId)).not.toThrow();
  });

  it('profiles of different purposes are not affected by eviction in another purpose', () => {
    const vcnId = 'vcn-evict-purpose';
    // Fill TxProfile to 20
    for (let i = 0; i < 20; i++) {
      pm.storeProfile(vcnId, makeProfile({
        chargingProfileId: 100 + i,
        stackLevel: i,
        chargingProfilePurpose: 'TxProfile',
      }));
    }
    // Store a ChargePointMaxProfile (different purpose)
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 200,
      stackLevel: 0,
      chargingProfilePurpose: 'ChargePointMaxProfile',
    }));
    // Trigger eviction in TxProfile by adding 21st
    pm.storeProfile(vcnId, makeProfile({
      chargingProfileId: 120,
      stackLevel: 20,
      chargingProfilePurpose: 'TxProfile',
    }));
    // TxProfile still has 20, ChargePointMaxProfile still has 1
    expect(pm.getEffectiveProfile(vcnId, 'ChargePointMaxProfile')).not.toBeNull();
    expect(pm.getEffectiveProfile(vcnId, 'ChargePointMaxProfile')!.chargingProfileId).toBe(200);
  });
});

// ─── applyEffectiveEnvelope ───────────────────────────────────────────────────

describe('ProfileManager — applyEffectiveEnvelope', () => {
  it('calls vcn.setEnvelope with computed max_kw when profile present', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingProfileId: 1,
      chargingProfilePurpose: 'TxProfile',
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 5000 }],
      },
    }));
    const envelopeSpy = vi.fn();
    const vcn: VcnLike = { id: 'vcn-1', setEnvelope: envelopeSpy };
    pm.applyEffectiveEnvelope('vcn-1', vcn);
    expect(envelopeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ min_kw: 0, max_kw: 5 })
    );
  });

  it('falls back to vcn.executeAction when setEnvelope is absent', () => {
    const pm = makeManager({ getNow: () => 0 });
    pm.storeProfile('vcn-1', makeProfile({
      chargingSchedule: {
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 3000 }],
      },
    }));
    const executeActionSpy = vi.fn();
    const vcn: VcnLike = { id: 'vcn-1', executeAction: executeActionSpy };
    pm.applyEffectiveEnvelope('vcn-1', vcn);
    expect(executeActionSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ min_kw: 0, max_kw: 3 })
    );
  });

  it('uses default max when no profiles stored (voltage × 32A)', () => {
    // 240 V × 32 A / 1000 = 7.68 kW
    const pm = new ProfileManager({ voltageV: 240, phases: 1, getNow: () => 0 });
    const envelopeSpy = vi.fn();
    const vcn: VcnLike = { id: 'vcn-1', setEnvelope: envelopeSpy };
    pm.applyEffectiveEnvelope('vcn-1', vcn);
    expect(envelopeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ max_kw: expect.closeTo(7.68, 2) })
    );
  });
});
