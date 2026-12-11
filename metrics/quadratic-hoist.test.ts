// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F103 — two per-command scans were hoisted out of their loops:
 *   - reliability.ts   `setpointReceived.some(...)` per dispatch.command_sent
 *   - responsiveness.ts `.filter().sort()` over every power sample, per command
 *
 * A hoist is only safe if it is EXACTLY equivalent, so these are differential
 * tests: the naive O(n x m) logic the code used to run is re-implemented here
 * and asserted to agree with the shipped result on a fixture built to break a
 * careless rewrite — interleaved VCNs, a setpoint before its command, a
 * setpoint landing exactly on the command timestamp, out-of-order power
 * samples, and a VCN with commands but no setpoints at all.
 */

import { describe, it, expect } from 'vitest';
import { computeReliability } from './reliability.js';
import { computeResponsiveness } from './responsiveness.js';
import type { TelemetryEvent } from './types.js';

const RAMP_TARGET_PCT = 0.9;

function cmd(vcnId: string, logicalS: number, targetKw: number): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { target_kw: targetKw, command_id: `c-${vcnId}-${logicalS}`, is_curtailment: false },
  };
}

function setpoint(vcnId: string, logicalS: number): TelemetryEvent {
  return {
    event_type: 'control.setpoint_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { setpoint_kw: 5 },
  };
}

function power(vcnId: string, logicalS: number, powerKw: number): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

/**
 * The fixture. Deliberately NOT sorted by timestamp — the old responsiveness
 * code sorted per command, so a hoist that forgets to sort would pass on tidy
 * input and silently pick the wrong first sample here.
 */
const EVENTS: TelemetryEvent[] = [
  // v1: setpoint AFTER the command → confirmed.
  cmd('v1', 10, 10),
  setpoint('v1', 12),
  // v2: a setpoint BEFORE the command AND one after. This is the case that
  // separates "keep the first setpoint per VCN" from "keep the last" — with a
  // single setpoint per VCN the two are identical and the test proves nothing.
  setpoint('v2', 5),
  cmd('v2', 20, 10),
  setpoint('v2', 25),
  // v3: setpoint EXACTLY at cmdTs → confirmed (the comparison is >=).
  cmd('v3', 30, 10),
  setpoint('v3', 30),
  // v4: a command and no setpoint anywhere → NOT confirmed.
  cmd('v4', 40, 10),

  // Power samples, shuffled. v1 crosses 90% of 10 kW at t=15, but a later
  // sample (t=13, below target) is listed first and an earlier-but-higher
  // sample at t=11 must be skipped because 8 < 9.
  power('v1', 18, 9.9),
  power('v1', 11, 8.0),
  power('v1', 15, 9.5),
  power('v1', 13, 8.5),
  // v2 never reaches target → contributes no ramp time.
  power('v2', 25, 1.0),
  power('v2', 22, 2.0),
  // v3 has a qualifying sample BEFORE its command that must be ignored;
  // its real ramp is 32 - 30 = 2 s, distinct from v1's 5 s.
  power('v3', 5, 10.0),
  power('v3', 32, 9.2),
];

/** The pre-F103 reliability logic, verbatim in shape. */
function naiveConfirmedCount(events: TelemetryEvent[]): number {
  const commandsSent = events.filter((e) => e.event_type === 'dispatch.command_sent');
  const setpointReceived = events.filter((e) => e.event_type === 'control.setpoint_received');
  let confirmed = 0;
  for (const c of commandsSent) {
    if (setpointReceived.some((e) => e.vcn_id === c.vcn_id && e.ts.logical_s >= c.ts.logical_s)) {
      confirmed++;
    }
  }
  return confirmed;
}

/** The pre-F103 responsiveness logic, verbatim in shape. */
function naiveRampTimes(events: TelemetryEvent[]): number[] {
  const powerOutputEvents = events.filter((e) => e.event_type === 'model.power_output');
  const out: number[] = [];
  for (const e of events) {
    if (e.event_type !== 'dispatch.command_sent') continue;
    const cmdTs = e.ts.logical_s;
    const targetKw = e.payload['target_kw'] as number | undefined;
    const vcnId = e.vcn_id;
    if (!targetKw || targetKw === 0) continue;
    if (vcnId == null) continue;
    const vcnPower = powerOutputEvents
      .filter((p) => p.vcn_id === vcnId && p.ts.logical_s >= cmdTs)
      .sort((a, b) => a.ts.logical_s - b.ts.logical_s);
    for (const p of vcnPower) {
      if ((p.payload['power_kw'] as number) >= targetKw * RAMP_TARGET_PCT) {
        out.push(p.ts.logical_s - cmdTs);
        break;
      }
    }
  }
  return out;
}

describe('F103 — reliability confirmation hoist is equivalent', () => {
  it('matches the naive per-command scan', () => {
    const result = computeReliability(EVENTS, {});
    expect(result.commands_sent).toBe(4);
    expect(result.commands_confirmed).toBe(naiveConfirmedCount(EVENTS));
  });

  it('gets the fixture right on its own terms: v1, v2 and v3 confirm, v4 does not', () => {
    // Spelled out so a future change that breaks BOTH implementations the same
    // way still fails here. A differential test alone cannot catch that.
    const result = computeReliability(EVENTS, {});
    // v2 confirms only via its LATE setpoint (t=25 >= cmd t=20). Keeping the
    // first setpoint instead would give 2 / 50 here.
    expect(result.commands_confirmed).toBe(3);
    expect(result.event_reliability_pct).toBe(75);
  });

  it('a setpoint exactly on the command timestamp counts as confirmed', () => {
    const only = [cmd('x', 100, 10), setpoint('x', 100)];
    expect(computeReliability(only, {}).commands_confirmed).toBe(1);
  });

  it('a setpoint one tick before the command does not', () => {
    const only = [cmd('x', 100, 10), setpoint('x', 99.9)];
    expect(computeReliability(only, {}).commands_confirmed).toBe(0);
  });
});

describe('F103 — responsiveness ramp-time hoist is equivalent', () => {
  it('matches the naive per-command filter+sort', () => {
    const result = computeResponsiveness(EVENTS, {});
    const naive = naiveRampTimes(EVENTS).sort((a, b) => a - b);
    expect(naive).toEqual([2, 5]); // v3 then v1 — the fixture must exercise both
    expect(result.ramp_time_p50_s).toBeCloseTo(2, 6);
    expect(result.ramp_time_p95_s).toBeCloseTo(5, 6);
  });

  it('picks the first qualifying sample in TIME order, not input order', () => {
    // v1's samples are given as 18, 11, 15, 13. In time order the first at or
    // above 9 kW is t=15 (9.5) → 5 s. Scanning input order takes t=18 (9.9) → 8 s.
    // p95 is what separates them: [2,5] vs [2,8]. p50 is 2 either way, which is
    // why asserting p50 alone let a missing sort through.
    const result = computeResponsiveness(EVENTS, {});
    expect(result.ramp_time_p95_s).toBeCloseTo(5, 6);
    expect(result.ramp_time_p95_s).not.toBeCloseTo(8, 6);
  });

  it('ignores a qualifying power sample that predates the command', () => {
    // v3 hits 10 kW at t=5, but its command is at t=30, so only t=32 can match.
    // Counting t=5 would give a negative ramp time.
    const result = computeResponsiveness(EVENTS, {});
    expect(result.ramp_time_p50_s).toBeGreaterThan(0);
    expect(result.ramp_time_p50_s).toBeCloseTo(2, 6);
  });
});
