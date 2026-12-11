// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CBID-02: charge box identity resolution.
 *
 * `getChargeBoxIdentity` is the single resolver for the string a VCN presents to
 * the CSMS. It feeds the WebSocket URL path and all three BootNotification call
 * sites, so if the precedence here is wrong, a fleet connects under the wrong
 * names and a CSMS that pre-registers stations rejects it.
 *
 * Precedence, highest first:
 *   1. cbid_overrides[vcn_<index>]   (v1.6, CBID-01)
 *   2. charge_box_identity           (cohort-wide constant)
 *   3. cbid_prefix + _%03d
 *   4. vcn.id
 *
 * Each level is exercised on its own AND in the presence of every lower level,
 * because a precedence bug only shows when two are set at once.
 */
import { describe, it, expect } from 'vitest';
import { OcppMessaging, type VcnLike } from './ocpp_messaging.js';

const CSMS = 'ws://localhost:9999';

function messaging(opts: Record<string, unknown>) {
  return new OcppMessaging({ csmsUrl: CSMS, ...opts });
}

function vcn(index: number, id = `vcn_hash${index}`): VcnLike {
  return { id, config: { index } };
}

describe('getChargeBoxIdentity precedence', () => {
  it('4. falls back to vcn.id when nothing is configured', () => {
    const m = messaging({});
    expect(m.getChargeBoxIdentity(vcn(7, 'vcn_a3f2c1d9'))).toBe('vcn_a3f2c1d9');
  });

  it('3. cbid_prefix derives PREFIX_%03d from the VCN index', () => {
    const m = messaging({ cbidPrefix: 'VCN-BENCH' });
    expect(m.getChargeBoxIdentity(vcn(0))).toBe('VCN-BENCH_000');
    expect(m.getChargeBoxIdentity(vcn(7))).toBe('VCN-BENCH_007');
    expect(m.getChargeBoxIdentity(vcn(999))).toBe('VCN-BENCH_999');
  });

  it('3. pads to three digits but does not truncate beyond them', () => {
    const m = messaging({ cbidPrefix: 'P' });
    expect(m.getChargeBoxIdentity(vcn(1000))).toBe('P_1000');
  });

  it('2. charge_box_identity beats cbid_prefix, and is the same for every VCN', () => {
    const m = messaging({ chargeBoxIdentity: 'EXACT-ID', cbidPrefix: 'VCN-BENCH' });
    expect(m.getChargeBoxIdentity(vcn(0))).toBe('EXACT-ID');
    expect(m.getChargeBoxIdentity(vcn(5))).toBe('EXACT-ID');
  });

  it('1. cbid_overrides beats charge_box_identity AND cbid_prefix', () => {
    const m = messaging({
      cbidOverrides: { vcn_3: 'ACME-CHARGER-XYZ' },
      chargeBoxIdentity: 'EXACT-ID',
      cbidPrefix: 'VCN-BENCH',
    });
    expect(m.getChargeBoxIdentity(vcn(3))).toBe('ACME-CHARGER-XYZ');
  });

  it('1. is sparse — an un-overridden VCN still uses the prefix', () => {
    const m = messaging({
      cbidOverrides: { vcn_0: 'ACME-001', vcn_3: 'ACME-XYZ' },
      cbidPrefix: 'VCN-BENCH',
    });
    expect(m.getChargeBoxIdentity(vcn(0))).toBe('ACME-001');
    expect(m.getChargeBoxIdentity(vcn(1))).toBe('VCN-BENCH_001');
    expect(m.getChargeBoxIdentity(vcn(2))).toBe('VCN-BENCH_002');
    expect(m.getChargeBoxIdentity(vcn(3))).toBe('ACME-XYZ');
  });

  it('1. falls through to the next level for an un-overridden VCN with no prefix', () => {
    const m = messaging({ cbidOverrides: { vcn_0: 'ACME-001' } });
    expect(m.getChargeBoxIdentity(vcn(1, 'vcn_deadbeef'))).toBe('vcn_deadbeef');
  });
});

describe('getChargeBoxIdentity override guard', () => {
  // Mirrors the ev_model_overrides guard in scenario/generator.js: only a
  // non-empty string counts. An empty override must not produce an empty URL
  // path, which would connect the VCN to the CSMS root.
  it.each([
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['an object', { nope: true }],
  ])('ignores a %s override and falls through to the prefix', (_label, bad) => {
    const m = messaging({
      cbidOverrides: { vcn_0: bad } as Record<string, string>,
      cbidPrefix: 'VCN-BENCH',
    });
    expect(m.getChargeBoxIdentity(vcn(0))).toBe('VCN-BENCH_000');
  });

  it('ignores an override keyed by something other than vcn_<index>', () => {
    const m = messaging({
      // A raw runtime id, not the ordinal key — a plausible authoring mistake.
      cbidOverrides: { vcn_a3f2c1d9: 'WRONG-KEY' },
      cbidPrefix: 'VCN-BENCH',
    });
    expect(m.getChargeBoxIdentity(vcn(0, 'vcn_a3f2c1d9'))).toBe('VCN-BENCH_000');
  });

  it('treats a VCN with no config.index as index 0', () => {
    const m = messaging({ cbidOverrides: { vcn_0: 'ACME-001' } });
    expect(m.getChargeBoxIdentity({ id: 'vcn_x' })).toBe('ACME-001');
  });

  it('does not inherit overrides across instances', () => {
    const withOverride = messaging({ cbidOverrides: { vcn_0: 'A' }, cbidPrefix: 'P' });
    const without = messaging({ cbidPrefix: 'P' });
    expect(withOverride.getChargeBoxIdentity(vcn(0))).toBe('A');
    expect(without.getChargeBoxIdentity(vcn(0))).toBe('P_000');
  });
});
