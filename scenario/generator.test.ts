// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for scenario/generator.js — staggered_enroll_all generator.
 *
 * Covers the new generator type introduced to support the real-world boot
 * sequence (staggered BootNotification before any charging begins). The
 * existing generators (program_enroll_all, staggered_control_sessions) are
 * exercised indirectly via the 1000-VCN scenario; these tests focus on
 * staggered_enroll_all behaviour that has no other automated coverage.
 */

import { describe, it, expect } from 'vitest';
import { expandGenerators } from './generator.js';

/**
 * `expandGenerators` is declared as returning Record<string, unknown> because its
 * early-return path hands back the input scenario untouched (generator.js:5), which
 * may have no timeline. Every fixture in this file goes through the expansion path,
 * so asserting here is accurate — and catches it loudly if that ever stops being true.
 */
 
// untyped JS; `any` at this boundary is truthful, a precise type here would not be.
function timelineOf(r: Record<string, unknown>): Array<Record<string, any>> {
  const tl = r['timeline'];
  if (!Array.isArray(tl)) {
    throw new Error('expected expandGenerators to return an expanded timeline');
  }
  return tl as Array<Record<string, any>>;
}

const BASE_SCENARIO = {
  name: 'test',
  version: '1.0.0',
  vcn_cohort: { count: 4 },
};

function makeScenario(generators: unknown[]) {
  return { ...BASE_SCENARIO, generators };
}

describe('staggered_enroll_all generator', () => {
  it('emits one program.enroll event per VCN', () => {
    const result = expandGenerators(
      makeScenario([{ type: 'staggered_enroll_all', enroll_window_ms: [0, 3000] }]),
    );
    const enrolls = timelineOf(result).filter((e: any) => e.action === 'program.enroll');
    expect(enrolls).toHaveLength(4);
  });

  it('each event targets a distinct VCN (vcn_0..vcn_N-1)', () => {
    const result = expandGenerators(
      makeScenario([{ type: 'staggered_enroll_all', enroll_window_ms: [0, 3000] }]),
    );
    const enrolls = timelineOf(result).filter((e: any) => e.action === 'program.enroll');
    const targets = enrolls.map((e: any) => e.target);
    expect(targets).toContain('vcn_0');
    expect(targets).toContain('vcn_3');
    expect(new Set(targets).size).toBe(4);
  });

  it('offsets are spread linearly across enroll_window_ms', () => {
    const result = expandGenerators(
      makeScenario([{ type: 'staggered_enroll_all', enroll_window_ms: [1000, 4000] }]),
    );
    const enrolls = timelineOf(result)
      .filter((e: any) => e.action === 'program.enroll')
      .sort((a: any, b: any) => a.offset_ms - b.offset_ms);

    expect(enrolls[0].offset_ms).toBe(1000);
    expect(enrolls[enrolls.length - 1].offset_ms).toBe(4000);
    // Each step should be equal (linear spread)
    const steps = enrolls.slice(1).map((e: any, i: number) => e.offset_ms - enrolls[i].offset_ms);
    const firstStep = steps[0];
    for (const step of steps) {
      expect(step).toBe(firstStep);
    }
  });

  it('enroll_window_ms [N, N] sets all offsets to N (sync boot — same semantics as program_enroll_all)', () => {
    const result = expandGenerators(
      makeScenario([{ type: 'staggered_enroll_all', enroll_window_ms: [5000, 5000] }]),
    );
    const enrolls = timelineOf(result).filter((e: any) => e.action === 'program.enroll');
    expect(enrolls.every((e: any) => e.offset_ms === 5000)).toBe(true);
  });

  it('enroll_offsets_ms explicit array overrides enroll_window_ms', () => {
    const result = expandGenerators(
      makeScenario([{
        type: 'staggered_enroll_all',
        enroll_offsets_ms: [100, 200, 300, 400],
        enroll_window_ms: [0, 99999],
      }]),
    );
    const offsets = timelineOf(result)
      .filter((e: any) => e.action === 'program.enroll')
      .sort((a: any, b: any) => a.offset_ms - b.offset_ms)
      .map((e: any) => e.offset_ms);
    expect(offsets).toEqual([100, 200, 300, 400]);
  });

  it('does not interfere with staggered_control_sessions in the same scenario', () => {
    const result = expandGenerators(
      makeScenario([
        { type: 'staggered_enroll_all', enroll_window_ms: [0, 3000] },
        {
          type: 'staggered_control_sessions',
          start_window_ms: [10000, 10000],
          stop_window_ms: [70000, 70000],
        },
        { type: 'program_unenroll_all', at_ms: 80000 },
      ]),
    );
    const enrolls = timelineOf(result).filter((e: any) => e.action === 'program.enroll');
    const starts = timelineOf(result).filter((e: any) => e.action === 'control.session.start');
    const stops = timelineOf(result).filter((e: any) => e.action === 'control.session.stop');
    const unenrolls = timelineOf(result).filter((e: any) => e.action === 'program.unenroll');

    expect(enrolls).toHaveLength(4);
    expect(starts).toHaveLength(4);
    expect(stops).toHaveLength(4);
    expect(unenrolls).toHaveLength(1);

    // All enrolls finish before first start
    const lastEnrollMs = Math.max(...enrolls.map((e: any) => e.offset_ms));
    const firstStartMs = Math.min(...starts.map((e: any) => e.offset_ms));
    expect(lastEnrollMs).toBeLessThan(firstStartMs);
  });
});

describe('staggered_enroll_then_session ev_model_overrides', () => {
  it('uses ev_model_overrides[vcn_1] in place of block-level ev_model for vcn_1 (RED test 1)', () => {
    const result = expandGenerators(
      makeScenario([{
        type: 'staggered_enroll_then_session',
        session_duration_ms: 600000,
        enroll_window_ms: [0, 1000],
        ev_model: 'Chevy_Bolt_2017',
        ev_model_overrides: { vcn_1: 'Volkswagen_ID4_2023' },
      }]),
    );
    const sessions = timelineOf(result).filter((e: any) => e.action === 'program.enroll_then_session');
    expect(sessions).toHaveLength(4);
    const vcn0 = sessions.find((e: any) => e.target === 'vcn_0');
    const vcn1 = sessions.find((e: any) => e.target === 'vcn_1');
    expect(vcn0?.params?.ev_model_params?.capacity_kwh).toBe(60); // Chevy_Bolt_2017
    expect(vcn1?.params?.ev_model_params?.capacity_kwh).toBe(82); // Volkswagen_ID4_2023
  });

  it('falls back to ev_model when ev_model_overrides is absent (RED test 3)', () => {
    const result = expandGenerators(
      makeScenario([{
        type: 'staggered_enroll_then_session',
        session_duration_ms: 600000,
        enroll_window_ms: [0, 1000],
        ev_model: 'Chevy_Bolt_2017',
      }]),
    );
    const sessions = timelineOf(result).filter((e: any) => e.action === 'program.enroll_then_session');
    for (const s of sessions) {
      expect(s.params?.ev_model_params?.capacity_kwh).toBe(60); // all Chevy_Bolt_2017
    }
  });

  it('null override and empty overrides fall through to ev_model without throwing (RED test 4)', () => {
    // null value override
    expect(() =>
      expandGenerators(
        makeScenario([{
          type: 'staggered_enroll_then_session',
          session_duration_ms: 600000,
          enroll_window_ms: [0, 1000],
          ev_model: 'Chevy_Bolt_2017',
          ev_model_overrides: { vcn_0: null },
        }]),
      )
    ).not.toThrow();

    // empty overrides
    const result = expandGenerators(
      makeScenario([{
        type: 'staggered_enroll_then_session',
        session_duration_ms: 600000,
        enroll_window_ms: [0, 1000],
        ev_model: 'Chevy_Bolt_2017',
        ev_model_overrides: {},
      }]),
    );
    const vcn0 = timelineOf(result).find((e: any) => e.action === 'program.enroll_then_session' && e.target === 'vcn_0');
    expect(vcn0?.params?.ev_model_params?.capacity_kwh).toBe(60);
  });

  it('concrete override wins when block-level ev_model is random (RED test 5)', () => {
    const result = expandGenerators(
      makeScenario([{
        type: 'staggered_enroll_then_session',
        session_duration_ms: 600000,
        enroll_window_ms: [0, 1000],
        ev_model: 'random',
        ev_model_overrides: { vcn_2: 'Chevy_Bolt_2017' },
      }]),
    );
    const vcn2 = timelineOf(result).find((e: any) => e.action === 'program.enroll_then_session' && e.target === 'vcn_2');
    // vcn_2 must use Bolt (60 kWh), NOT the random path
    expect(vcn2?.params?.ev_model_params?.capacity_kwh).toBe(60);
  });
});

describe('ev_charge_profile ev_model_overrides', () => {
  it('uses ev_model_overrides for ev_charge_profile per VCN (RED test 2)', () => {
    const result = expandGenerators(
      makeScenario([{
        type: 'ev_charge_profile',
        ev_model: 'Chevy_Bolt_2017',
        ev_model_overrides: { vcn_1: 'Volkswagen_ID4_2023' },
        session_duration_ms: 600000,
        sample_interval_ms: 60000,
      }]),
    );
    // vcn_1's evModelParamsMap entry should have capacity_kwh === 82 (ID4)
    // The params are stored in the timeline via post-processing
    // ev_charge_profile sets energyTargets and evModelParamsMap so we can check setpoint events
    // Actually for ev_charge_profile there's no session event — only setpoint events
    // We verify via the evModelParamsMap indirectly: check that vcn_1 setpoints exist
    const vcn1Setpoints = timelineOf(result).filter(
      (e: any) => e.action === 'control.setpoint' && e.target === 'vcn_1'
    );
    expect(vcn1Setpoints.length).toBeGreaterThan(0);
    // The evModelParamsMap is attached to session events during post-processing
    // We must check what's available — capacity_kwh for ID4 is 82
    // Since ev_charge_profile emits setpoints with params.setpoint_kw, the model distinction
    // shows up in the evModelParamsMap attached to any PROGRAM_ENROLL_THEN_SESSION/CONTROL_SESSION_START
    // events. With ev_charge_profile only, there are no session events so we check the scenario
    // by running with a companion staggered_control_sessions generator.
    const scenarioWithSessions = expandGenerators(
      makeScenario([
        {
          type: 'staggered_control_sessions',
          start_window_ms: [0, 1000],
          stop_window_ms: [600000, 600000],
        },
        {
          type: 'ev_charge_profile',
          ev_model: 'Chevy_Bolt_2017',
          ev_model_overrides: { vcn_1: 'Volkswagen_ID4_2023' },
          session_duration_ms: 600000,
          sample_interval_ms: 60000,
        },
      ]),
    );
    const sessionVcn1 = timelineOf(scenarioWithSessions).find(
      (e: any) => e.action === 'control.session.start' && e.target === 'vcn_1'
    );
    expect(sessionVcn1?.params?.ev_model_params?.capacity_kwh).toBe(82); // ID4
  });

  it('ev_charge_profile falls back to ev_model when overrides absent', () => {
    const result = expandGenerators(
      makeScenario([
        {
          type: 'staggered_control_sessions',
          start_window_ms: [0, 1000],
          stop_window_ms: [600000, 600000],
        },
        {
          type: 'ev_charge_profile',
          ev_model: 'Chevy_Bolt_2017',
          session_duration_ms: 600000,
          sample_interval_ms: 60000,
        },
      ]),
    );
    const sessions = timelineOf(result).filter((e: any) => e.action === 'control.session.start');
    for (const s of sessions) {
      expect(s.params?.ev_model_params?.capacity_kwh).toBe(60); // all Bolt
    }
  });

  it('ev_charge_profile null override and empty map fall through to ev_model without throwing', () => {
    expect(() =>
      expandGenerators(
        makeScenario([{
          type: 'ev_charge_profile',
          ev_model: 'Chevy_Bolt_2017',
          ev_model_overrides: { vcn_0: null },
          session_duration_ms: 600000,
          sample_interval_ms: 60000,
        }]),
      )
    ).not.toThrow();

    expect(() =>
      expandGenerators(
        makeScenario([{
          type: 'ev_charge_profile',
          ev_model: 'Chevy_Bolt_2017',
          ev_model_overrides: {},
          session_duration_ms: 600000,
          sample_interval_ms: 60000,
        }]),
      )
    ).not.toThrow();
  });

  it('ev_charge_profile: concrete override wins when block-level ev_model is random', () => {
    const result = expandGenerators(
      makeScenario([
        {
          type: 'staggered_control_sessions',
          start_window_ms: [0, 1000],
          stop_window_ms: [600000, 600000],
        },
        {
          type: 'ev_charge_profile',
          ev_model: 'random',
          ev_model_overrides: { vcn_2: 'Chevy_Bolt_2017' },
          session_duration_ms: 600000,
          sample_interval_ms: 60000,
        },
      ]),
    );
    const vcn2Session = timelineOf(result).find(
      (e: any) => e.action === 'control.session.start' && e.target === 'vcn_2'
    );
    expect(vcn2Session?.params?.ev_model_params?.capacity_kwh).toBe(60); // Bolt
  });
});

describe('validator recognises staggered_enroll_all', () => {
  it('validate-scenario CLI exits 0 for a scenario using staggered_enroll_all', async () => {
    // Import inline to avoid circular deps with CLI tools
    // @ts-expect-error — JS module without type declarations (F094)
    const { validateScenario } = await import('./validator.js');
    const result = validateScenario({
      name: 'test',
      version: '1.0.0',
      vcn_cohort: { count: 10 },
      generators: [
        { type: 'staggered_enroll_all', enroll_window_ms: [0, 9000] },
        { type: 'staggered_control_sessions', start_window_ms: [30000, 39000], stop_window_ms: [90000, 99000] },
        { type: 'program_unenroll_all', at_ms: 110000 },
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('validator rejects staggered_enroll_all missing both enroll fields', async () => {
    // @ts-expect-error — JS module without type declarations (F094)
    const { validateScenario } = await import('./validator.js');
    const result = validateScenario({
      name: 'test',
      version: '1.0.0',
      vcn_cohort: { count: 4 },
      generators: [{ type: 'staggered_enroll_all' }],
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e: string) => e.includes('enroll_offsets_ms or enroll_window_ms'))).toBe(true);
  });
});

/**
 * F110 — `expandGenerators` reads the result of each expander, and expanders
 * return one of two shapes: a bare array, or
 * `{ events, energyTargets, evModelParamsMap }`.
 *
 * The old reader pushed events INSIDE `if (result.energyTargets)`, and its
 * array fallback required BOTH optional maps to be absent. A generator
 * returning `{events, evModelParamsMap}` with no energy targets therefore had
 * every event silently dropped while its params were still collected — no
 * throw, no warning, just a short timeline.
 *
 * No shipped generator returns that combination today, so this was latent. These
 * pin the normalisation so it stays that way.
 */
describe('F110: generator result normalisation', () => {
  it('keeps events from a generator that emits array-shaped results', () => {
    const r = expandGenerators({
      vcn_cohort: { count: 3 },
      generators: [{ type: 'staggered_enroll_all', enroll_window_ms: [0, 1000] }],
    });
    expect(timelineOf(r)).toHaveLength(3);
  });

  it('keeps events AND params from an object-shaped result', () => {
    // ev_charge_profile is the object-shaped expander: it returns
    // { events, energyTargets, evModelParamsMap }. On its own it emits setpoint
    // events ONLY — evModelParams attach during post-processing to session-start
    // events, so a session generator has to be present for that half to show up.
    const r = expandGenerators({
      vcn_cohort: { count: 2 },
      generators: [
        { type: 'staggered_control_sessions', start_window_ms: [0, 1000], stop_window_ms: [60_000, 60_000] },
        { type: 'ev_charge_profile', session_duration_ms: 60_000, sample_interval_ms: 20_000, ev_model: 'Chevy_Bolt_2017' },
      ],
    });
    const tl = timelineOf(r);

    // The half the bug would have eaten: the profile's own setpoint events.
    expect(tl.filter((e) => e.action === 'control.setpoint').length).toBeGreaterThan(0);
    // The half that always worked, asserted so a fix to one cannot break the other.
    expect(tl.filter((e) => e.params?.ev_model_params).length).toBeGreaterThan(0);
  });

  it('does not drop events when several generators are combined', () => {
    // The dropped-events bug was per-generator, so a mixed list is the shape
    // most likely to lose one silently.
    const r = expandGenerators({
      vcn_cohort: { count: 2 },
      generators: [
        { type: 'program_enroll_all', at_ms: 0 },
        { type: 'staggered_enroll_all', enroll_window_ms: [0, 500] },
        {
          type: 'ev_charge_profile',
          enroll_window_ms: [0, 500],
          session_duration_ms: 60_000,
          ev_model: 'Chevy_Bolt_2017',
        },
      ],
    });
    const tl = timelineOf(r);
    // 1 enroll-all + 2 staggered enrolls + at least 2 from the charge profile.
    expect(tl.length).toBeGreaterThanOrEqual(5);
    expect(tl.some((e) => e.action === 'program.enroll')).toBe(true);
  });

  it('drops nothing for an unknown generator type', () => {
    // The default branch returns a bare [], which normalisation must accept.
    const r = expandGenerators({
      vcn_cohort: { count: 2 },
      generators: [
        { type: 'no_such_generator' },
        { type: 'staggered_enroll_all', enroll_window_ms: [0, 500] },
      ],
    });
    expect(timelineOf(r)).toHaveLength(2);
  });
});

describe('F110: generateOffsets spacing is uniform', () => {
  it('spreads offsets evenly across the window with no jitter', () => {
    // generateOffsets used to take a `seed` it never read, so every call site
    // passed one and implied a randomness that does not exist. The parameter is
    // gone; this pins the actual, exactly-uniform behaviour.
    const r = expandGenerators({
      vcn_cohort: { count: 5 },
      generators: [{ type: 'staggered_enroll_all', enroll_window_ms: [0, 4000] }],
    });
    const offsets = timelineOf(r).map((e) => e.offset_ms).sort((a, b) => a - b);
    expect(offsets).toEqual([0, 1000, 2000, 3000, 4000]);
  });

  it('produces identical offsets regardless of the scenario seed', () => {
    const build = (seed: number) => expandGenerators(
      {
        vcn_cohort: { count: 4 },
        generators: [{ type: 'staggered_enroll_all', enroll_window_ms: [0, 3000] }],
      },
      { seed },
    );
    expect(timelineOf(build(1)).map((e) => e.offset_ms))
      .toEqual(timelineOf(build(999)).map((e) => e.offset_ms));
  });
});
