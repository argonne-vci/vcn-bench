// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * GetCompositeSchedule handler tests (F020).
 *
 * The repo had ZERO tests for this handler. The F020 fix was covered only at
 * the ProfileManager level plus a test that RE-IMPLEMENTED the index.ts loop
 * inside the test file — which is the F013 anti-pattern: a test that models the
 * reader instead of the writer. Deleting the `, t` argument in index.ts would
 * not have failed it.
 *
 * These drive the real `_handleInboundCall` and assert on the real response
 * payload, so the wiring itself is covered.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Ocpp16jAdapter } from './index.js';

const VCN_ID = 'vcn-1';

interface CapturedResponse {
  action: string;
  type: number;
  payload: Record<string, unknown>;
}

/** Minimal VcnLike: enough for the envelope apply that SetChargingProfile triggers. */
function makeVcn() {
  return {
    id: VCN_ID,
    config: { max_power_kw: 22 },
    currentPowerKw: 0,
    setEnvelope: () => {},
  };
}

/**
 * Build an adapter with its wire layer stubbed, so inbound CALLs can be handed
 * straight to the real handler and its CALLRESULT captured. No WebSocket.
 */
function makeAdapter() {
  const adapter = new Ocpp16jAdapter({ voltage_v: 240, phases: 1 });
  const sent: CapturedResponse[] = [];
  (adapter as any).ocppMessaging.sendResponse = (
    _vcn: unknown,
    _uniqueId: string,
    action: string,
    type: number,
    payload: Record<string, unknown>,
  ) => {
    sent.push({ action, type, payload });
  };
  return { adapter, sent };
}

/** Feed one inbound CSMS CALL through the real dispatch path. */
function inbound(
  adapter: Ocpp16jAdapter,
  action: string,
  payload: Record<string, unknown>,
): void {
  (adapter as any)._handleInboundCall(makeVcn(), `uid-${action}`, action, payload);
}

/** 11 kW for the first 30 minutes, then 7 kW. */
const TWO_PERIOD_PROFILE = {
  chargingProfileId: 1,
  stackLevel: 0,
  chargingProfilePurpose: 'TxProfile',
  chargingProfileKind: 'Absolute',
  chargingSchedule: {
    chargingRateUnit: 'W',
    chargingSchedulePeriod: [
      { startPeriod: 0, limit: 11000 },
      { startPeriod: 1800, limit: 7000 },
    ],
  },
};

function scheduleOf(resp: Record<string, unknown>) {
  return resp.chargingSchedule as {
    duration: number;
    chargingRateUnit: string;
    chargingSchedulePeriod: Array<{ startPeriod: number; limit: number }>;
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  // SetChargingProfile arms a period-transition timer; clearAll disposes it so
  // the suite does not hold the event loop open.
  cleanup?.();
  cleanup = null;
});

describe('GetCompositeSchedule (F020)', () => {
  it('reports BOTH periods of a stepped profile, not one flat period', () => {
    // The defect: the loop asked for the limit without passing `t`, so every
    // iteration returned the live value and only one period was ever pushed.
    const { adapter, sent } = makeAdapter();
    cleanup = () => (adapter as any).profileManager.clearAll(VCN_ID);

    inbound(adapter, 'SetChargingProfile', { csChargingProfiles: TWO_PERIOD_PROFILE });
    inbound(adapter, 'GetCompositeSchedule', { duration: 3600, chargingRateUnit: 'W' });

    const resp = sent.find((r) => r.action === 'GetCompositeSchedule')!.payload;
    expect(resp.status).toBe('Accepted');
    expect(scheduleOf(resp).chargingSchedulePeriod).toEqual([
      { startPeriod: 0, limit: 11000 },
      { startPeriod: 1800, limit: 7000 },
    ]);
  });

  it('converts the reported limits to Amps on request', () => {
    // 240 V, 1 phase. 11 kW = 45.83 A, 7 kW = 29.17 A. A→kW paths are a known
    // regression area in this repo (the 230 V-vs-240 V policy), so the
    // conversion is asserted rather than assumed.
    const { adapter, sent } = makeAdapter();
    cleanup = () => (adapter as any).profileManager.clearAll(VCN_ID);

    inbound(adapter, 'SetChargingProfile', { csChargingProfiles: TWO_PERIOD_PROFILE });
    inbound(adapter, 'GetCompositeSchedule', { duration: 3600, chargingRateUnit: 'A' });

    const sched = scheduleOf(sent.find((r) => r.action === 'GetCompositeSchedule')!.payload);
    expect(sched.chargingRateUnit).toBe('A');
    expect(sched.chargingSchedulePeriod[0].limit).toBeCloseTo(45.83, 1);
    expect(sched.chargingSchedulePeriod[1].limit).toBeCloseTo(29.17, 1);
  });

  it('defaults the output rate unit to W when the request omits it', () => {
    const { adapter, sent } = makeAdapter();
    cleanup = () => (adapter as any).profileManager.clearAll(VCN_ID);

    inbound(adapter, 'SetChargingProfile', { csChargingProfiles: TWO_PERIOD_PROFILE });
    inbound(adapter, 'GetCompositeSchedule', { duration: 600 });

    const sched = scheduleOf(sent.find((r) => r.action === 'GetCompositeSchedule')!.payload);
    expect(sched.chargingRateUnit).toBe('W');
    expect(sched.duration).toBe(600);
  });

  it('emits ONE period for a genuinely flat profile', () => {
    // Guards the other direction: the fix must not invent transitions.
    const { adapter, sent } = makeAdapter();
    cleanup = () => (adapter as any).profileManager.clearAll(VCN_ID);

    inbound(adapter, 'SetChargingProfile', {
      csChargingProfiles: {
        ...TWO_PERIOD_PROFILE,
        chargingSchedule: {
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: 11000 }],
        },
      },
    });
    inbound(adapter, 'GetCompositeSchedule', { duration: 3600, chargingRateUnit: 'W' });

    const sched = scheduleOf(sent.find((r) => r.action === 'GetCompositeSchedule')!.payload);
    expect(sched.chargingSchedulePeriod).toEqual([{ startPeriod: 0, limit: 11000 }]);
  });

  it('rejects when the VCN has no stored profiles', () => {
    const { adapter, sent } = makeAdapter();
    inbound(adapter, 'GetCompositeSchedule', { duration: 3600 });

    const resp = sent.find((r) => r.action === 'GetCompositeSchedule')!.payload;
    expect(resp.status).toBe('Rejected');
  });
});
