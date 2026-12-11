// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared scenario-timeline readers (F045) + the drift guard that keeps them shared.
 *
 * `extractPowerSamples` and `extractSetpointWindows` lived as file-private copies
 * in BOTH metrics/energy.ts and metrics/fleet_performance.ts. energy.ts even
 * carried a comment asserting the two were "kept in lockstep". They were not:
 * fleet_performance gained the F013 `runStartLogicalS` rebase and energy's copy
 * did not, for eight months, silently biasing `control_signal_resolution_kw`
 * toward PASS.
 *
 * A comment cannot enforce lockstep. One function can — and the source guard at
 * the bottom of this file is what stops a private copy reappearing.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPowerSamples, extractSetpointWindows, percentile, median } from './types.js';
import type { TelemetryEvent } from './types.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function powerEvent(vcnId: string, logicalS: number, powerKw: number): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

describe('extractPowerSamples', () => {
  it('keeps only model.power_output and flattens it', () => {
    const events: TelemetryEvent[] = [
      powerEvent('vcn_0', 10, 5),
      { event_type: 'model.meter_sample', vcn_id: 'vcn_0', ts: { logical_s: 11 }, payload: { power_kw: 99 } },
      powerEvent('vcn_1', 12, 7),
    ];
    expect(extractPowerSamples(events)).toEqual([
      { logicalS: 10, powerKw: 5, vcnId: 'vcn_0' },
      { logicalS: 12, powerKw: 7, vcnId: 'vcn_1' },
    ]);
  });

  it('defaults a missing power_kw to 0 rather than NaN', () => {
    const e: TelemetryEvent = {
      event_type: 'model.power_output',
      vcn_id: 'vcn_0',
      ts: { logical_s: 1 },
      payload: {},
    };
    expect(extractPowerSamples([e])[0].powerKw).toBe(0);
  });
});

describe('extractSetpointWindows', () => {
  it('reads the PRODUCED shape (action + offset_ms + params.setpoint_kw)', () => {
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 7 } },
      ],
    };
    const w = extractSetpointWindows(scenario);
    expect(w).toHaveLength(1);
    expect(w[0].tStartS).toBe(10);
    expect(w[0].targetKw).toBe(7);
  });

  it('reads the LEGACY shape (type + t_s + data.limit_kw)', () => {
    const scenario = {
      timeline: [{ type: 'session.setpoint', t_s: 10, data: { limit_kw: 7 } }],
    };
    const w = extractSetpointWindows(scenario);
    expect(w).toHaveLength(1);
    expect(w[0].targetKw).toBe(7);
  });

  it('collapses N per-VCN setpoints at one offset into ONE fleet window', () => {
    // The produced shape emits one event PER VCN. Treating them as N windows
    // makes every window zero-length and every downstream metric undefined.
    const scenario = {
      timeline: Array.from({ length: 20 }, (_, i) => ({
        action: 'control.setpoint',
        target: `vcn_${i}`,
        offset_ms: 15_000,
        params: { setpoint_kw: 7.68 },
      })),
    };
    const w = extractSetpointWindows(scenario);
    expect(w).toHaveLength(1);
    expect(w[0].tEndS).toBeNull();
  });

  it('uses the MEAN setpoint for a heterogeneous fleet', () => {
    // Consumers compute the fleet target as targetKw * vcnCount, so the mean
    // is what reconstructs the true fleet sum.
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 4 } },
        { action: 'control.setpoint', target: 'vcn_1', offset_ms: 10_000, params: { setpoint_kw: 8 } },
      ],
    };
    expect(extractSetpointWindows(scenario)[0].targetKw).toBe(6);
  });

  it('rebases onto absolute sample time when given a run start (F013)', () => {
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 15_000, params: { setpoint_kw: 7 } },
      ],
    };
    expect(extractSetpointWindows(scenario, 1_700_000_000)[0].tStartS).toBe(1_700_000_015);
  });

  it('chains tEndS to the next window and leaves the last one open', () => {
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 7 } },
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 60_000, params: { setpoint_kw: 9 } },
      ],
    };
    const w = extractSetpointWindows(scenario);
    expect(w[0].tEndS).toBe(60);
    expect(w[1].tEndS).toBeNull();
  });

  it('falls back to positional window IDs — the only path real data takes', () => {
    // Measured: 0 of 6,361 stored setpoint events carry event_window_id.
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 7 } },
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 60_000, params: { setpoint_kw: 9 } },
      ],
    };
    expect(extractSetpointWindows(scenario).map((w) => w.id)).toEqual(['window_1', 'window_2']);
  });

  it('defaults complianceThresholdPct to 5 when the scenario omits it', () => {
    const scenario = {
      timeline: [
        { action: 'control.setpoint', target: 'vcn_0', offset_ms: 10_000, params: { setpoint_kw: 7 } },
      ],
    };
    expect(extractSetpointWindows(scenario)[0].complianceThresholdPct).toBe(5);
  });

  it('returns [] for a null, non-object, or timeline-less scenario', () => {
    expect(extractSetpointWindows(undefined)).toEqual([]);
    expect(extractSetpointWindows('nope')).toEqual([]);
    expect(extractSetpointWindows({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// F045 drift guard
// ---------------------------------------------------------------------------

describe('F045 — the shared readers must stay shared', () => {
  const CONSUMERS = ['energy.ts', 'fleet_performance.ts'];

  it.each(CONSUMERS)('%s defines no private copy of the readers', (file) => {
    // This is the whole point of F045. Both files previously declared their own
    // `extractPowerSamples` (byte-identical) and `extractSetpointWindows`
    // (differing by one field), so a fix to one never reached the other. If this
    // test fails, someone re-inlined a copy and the drift can start again.
    const src = readFileSync(join(HERE, file), 'utf8');
    expect(src).not.toMatch(/^\s*(export\s+)?function extractPowerSamples\b/m);
    expect(src).not.toMatch(/^\s*(export\s+)?function extractSetpointWindows\b/m);
  });

  it.each(CONSUMERS)('%s imports both readers from ./types.js', (file) => {
    const src = readFileSync(join(HERE, file), 'utf8');
    expect(src).toMatch(/import \{[^}]*extractPowerSamples[^}]*\} from '\.\/types\.js'/s);
    expect(src).toMatch(/import \{[^}]*extractSetpointWindows[^}]*\} from '\.\/types\.js'/s);
  });
});

// ---------------------------------------------------------------------------
// F046 / F047 — the two p50s
// ---------------------------------------------------------------------------

describe('F046 — percentile and median are deliberately different', () => {
  it('disagrees on an even-length input, and that is the point', () => {
    // The exact divergence F046 was filed about. energy.ts used to carry its own
    // private `median`, so nothing in the repo stated that these two answers to
    // "the middle value" differ. If someone ever "unifies" them, this fails and
    // they have to read why that regrades control_signal_resolution_kw.
    expect(median([10, 20])).toBe(15);          // interpolated
    expect(percentile([10, 20], 50)).toBe(10);  // an observed value
  });

  it('agrees on an odd-length input', () => {
    expect(median([10, 20, 30])).toBe(20);
    expect(percentile([10, 20, 30], 50)).toBe(20);
  });

  it('median sorts its input; percentile requires a sorted one', () => {
    expect(median([30, 10, 20])).toBe(20);
  });

  it('the grading case from the F046 decision: 0.4 and 0.6 kW steps', () => {
    // WARN under median (>= 0.5), PASS under nearest-rank (< 0.5). This is the
    // concrete reason unifying them was rejected — it silently regrades runs.
    expect(median([0.4, 0.6])).toBe(0.5);
    expect(percentile([0.4, 0.6], 50)).toBe(0.4);
  });

});

describe('F047 — percentile refuses an empty array', () => {
  it('throws rather than returning a fabricated 0', () => {
    // A published `p95 = 0 ms` reads as an excellent run. Returning 0 from no
    // data would put that on a compliance artifact.
    expect(() => percentile([], 95)).toThrow(RangeError);
    expect(() => percentile([], 50)).toThrow(/empty array/);
  });

  it('still handles a single-element array', () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 99)).toBe(7);
  });

  it('median on an empty array stays 0 — its caller treats 0 as "no data"', () => {
    // energy.ts only calls median() after `vcnMinSteps.size === 0` has already
    // returned early, so this branch is unreachable there too; left as-is so
    // this change touches exactly one function's contract.
    expect(median([])).toBe(0);
  });
});
