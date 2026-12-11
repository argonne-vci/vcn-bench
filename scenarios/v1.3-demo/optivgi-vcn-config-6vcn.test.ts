// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Design-property guard for optivgi-vcn-config-6vcn.yaml (Phase 45, OPTI-03), NOT a
 * generator test.
 *
 * `scenario/generator.test.ts` and `scenario/examples/local_optivgi_smoke.test.ts` already
 * cover whether the generator pipeline resolves correctly in general. This file exists
 * because a scenario that resolves perfectly well can still be structurally incapable of
 * demonstrating OPTI-03: if every VCN shares one EV model, the per-VCN overlay is uniform
 * and the wired run cannot look different from the uniform-default baseline; if the fleet's
 * aggregate power ceiling sits below the site cap, Opti-VGI grants every EV full power in
 * both runs and the per-VCN energy targets change nothing. Both failure modes resolve
 * cleanly and produce a scenario that "passes" every other test while being unable to show
 * the thing OPTI-03 needs shown. These assertions pin the two load-bearing properties
 * (heterogeneous energy targets, a binding site cap) plus the CBID-prefix precondition
 * (45-RESEARCH.md Pitfall 1 / Pattern 3) so a future edit cannot silently reintroduce either
 * failure mode.
 */
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
// @ts-expect-error — JS module without type declarations (F094)
import { loadScenario, resolveScenario } from '../../scenario/loader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCENARIO_PATH = resolvePath(__dirname, 'optivgi-vcn-config-6vcn.yaml');

const FIXED_SEED = 42;

interface EvModelParams {
  max_charge_a: number;
  voltage_v: number;
  [key: string]: unknown;
}

interface TimelineEvent {
  action: string;
  target: string;
  params?: {
    target_energy_kwh?: number;
    ev_model_params?: EvModelParams;
    [key: string]: unknown;
  };
}

function loadResolved(): Record<string, unknown> {
  const scenario = loadScenario(SCENARIO_PATH);
  return resolveScenario(scenario, { seed: FIXED_SEED, startTime: '2026-01-01T00:00:00.000Z' });
}

function sessionStartEvents(resolved: Record<string, unknown>): TimelineEvent[] {
  const timeline = resolved['timeline'];
  if (!Array.isArray(timeline)) {
    throw new Error('expected resolveScenario to produce a resolved timeline');
  }
  return (timeline as TimelineEvent[]).filter((e) => e.action === 'control.session.start');
}

describe('optivgi-vcn-config-6vcn.yaml (Phase 45 OPTI-03 design-property guard)', () => {
  it('resolves to exactly 6 control.session.start events', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    expect(starts).toHaveLength(6);
  });

  it('every control.session.start event carries a finite numeric target_energy_kwh', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    for (const event of starts) {
      const value = event.params?.target_energy_kwh;
      expect(typeof value, `${event.target} must carry target_energy_kwh`).toBe('number');
      expect(Number.isFinite(value as number), `${event.target}'s target_energy_kwh must be finite`).toBe(true);
    }
  });

  it('the six target_energy_kwh values are pairwise distinct (heterogeneity, SC3)', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    const values = starts.map((e) => e.params?.target_energy_kwh as number);
    expect(new Set(values).size).toBe(6);
  });

  it('every target_energy_kwh differs from the uniform 30 kWh default by more than 1 kWh (SC3)', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    for (const event of starts) {
      const value = event.params?.target_energy_kwh as number;
      expect(
        Math.abs(value - 30),
        `${event.target}'s target_energy_kwh (${value}) must differ from 30 by more than 1 kWh`,
      ).toBeGreaterThan(1);
    }
  });

  it('every control.session.start event carries ev_model_params with numeric max_charge_a and voltage_v', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    for (const event of starts) {
      const params = event.params?.ev_model_params;
      expect(params, `${event.target} must carry ev_model_params`).toBeDefined();
      expect(typeof params?.max_charge_a).toBe('number');
      expect(Number.isFinite(params?.max_charge_a)).toBe(true);
      expect(typeof params?.voltage_v).toBe('number');
    }
  });

  it('voltage_v is 240 for all six VCNs (NA split-phase default)', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    for (const event of starts) {
      expect(event.params?.ev_model_params?.voltage_v).toBe(240);
    }
  });

  it('the summed fleet power ceiling exceeds the scenario site_limit_schedule[0].kw (binding cap)', () => {
    const resolved = loadResolved();
    const starts = sessionStartEvents(resolved);
    const totalKw = starts.reduce((sum, event) => {
      const p = event.params?.ev_model_params as EvModelParams;
      return sum + (p.max_charge_a * p.voltage_v) / 1000;
    }, 0);

    const siteLimitSchedule = resolved['site_limit_schedule'] as Array<{ offset_s: number; kw: number }>;
    expect(Array.isArray(siteLimitSchedule), 'site_limit_schedule must be present').toBe(true);
    expect(siteLimitSchedule.length).toBeGreaterThan(0);

    expect(
      totalKw,
      `fleet ceiling ${totalKw} kW must exceed the site cap ${siteLimitSchedule[0].kw} kW`,
    ).toBeGreaterThan(siteLimitSchedule[0].kw);
  });

  it('adapter.options.cbid_prefix is exactly "VCN-BENCH" (matches optivgi-register-vcns.sh default)', () => {
    const resolved = loadResolved();
    const adapter = resolved['adapter'] as { options?: { cbid_prefix?: string } };
    expect(adapter?.options?.cbid_prefix).toBe('VCN-BENCH');
  });
});
