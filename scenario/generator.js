// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Template Generator for VCN-BENCH
 * Expands template scenarios with generators into explicit timelines
 */

import { CanonicalActions } from './actions.js';
import { computeChargeProfile } from '../vcn_runtime/ev_models.js';

export function expandGenerators(templateScenario, options = {}) {
  const { seed } = options;

  if (!templateScenario.generators || !Array.isArray(templateScenario.generators)) {
    return templateScenario;
  }

  const cohorts = parseCohorts(templateScenario);

  const existingTimeline = templateScenario.timeline && Array.isArray(templateScenario.timeline)
    ? [...templateScenario.timeline]
    : [];

  // Collect per-VCN energy targets and EV model params from ev_charge_profile generators
  const vcnEnergyTargets = new Map();
  const vcnEvModelParams = new Map();

  const generatedEvents = [];
  for (const generator of templateScenario.generators) {
    // F110: normalise the two return shapes to one before reading anything.
    // The old code pushed events INSIDE `if (result.energyTargets)`, and its
    // array fallback required BOTH optional maps to be absent — so a generator
    // returning `{events, evModelParamsMap}` with no energy targets had every
    // one of its events silently dropped while its params were still collected.
    // No generator does that today (both object-returning expanders always set
    // energyTargets), so this was latent rather than live — but the next one
    // added would have hit it, and the failure is silent.
    const { events, energyTargets, evModelParamsMap } =
      normalizeGeneratorResult(expandGenerator(generator, cohorts, { seed }));

    generatedEvents.push(...events);
    for (const [vcnTarget, kwh] of energyTargets) vcnEnergyTargets.set(vcnTarget, kwh);
    for (const [vcnTarget, params] of evModelParamsMap) vcnEvModelParams.set(vcnTarget, params);
  }

  const timeline = [...existingTimeline, ...generatedEvents];
  timeline.sort((a, b) => a.offset_ms - b.offset_ms);

  // Post-processing: attach energy targets and EV model params to matching session start events
  if (vcnEnergyTargets.size > 0 || vcnEvModelParams.size > 0) {
    for (const event of timeline) {
      if (event.action === CanonicalActions.CONTROL_SESSION_START ||
          event.action === CanonicalActions.PROGRAM_ENROLL_THEN_SESSION) {
        event.params = event.params || {};
        if (vcnEnergyTargets.has(event.target)) {
          event.params.target_energy_kwh = vcnEnergyTargets.get(event.target);
        }
        if (vcnEvModelParams.has(event.target)) {
          event.params.ev_model_params = vcnEvModelParams.get(event.target);
        }
      }
    }
  }

  return {
    ...templateScenario,
    timeline,
    _template_expanded: true,
    _generator_count: templateScenario.generators.length
  };
}

function parseCohorts(scenario) {
  const cohorts = {};
  
  if (scenario.fleet && scenario.fleet.cohorts) {
    for (const cohort of scenario.fleet.cohorts) {
      cohorts[cohort.name] = {
        name: cohort.name,
        count: cohort.count || 1,
        config: cohort.config || {}
      };
    }
  }
  
  if (scenario.vcn_cohort) {
    cohorts['default'] = {
      name: 'default',
      count: scenario.vcn_cohort.count || 1,
      config: scenario.vcn_cohort.config || {}
    };
  }
  
  return cohorts;
}

/**
 * Collapse the two shapes `expandGenerator` can return into one (F110).
 *
 * Expanders return either a bare array of events, or
 * `{ events, energyTargets, evModelParamsMap }`. Reading those two shapes at the
 * call site is what let events go missing, so the branching lives here and
 * callers get exactly one shape with no optional members.
 *
 * @param {Array|{events?: Array, energyTargets?: Map, evModelParamsMap?: Map}} result
 * @returns {{events: Array, energyTargets: Map, evModelParamsMap: Map}}
 */
function normalizeGeneratorResult(result) {
  if (Array.isArray(result)) {
    return { events: result, energyTargets: new Map(), evModelParamsMap: new Map() };
  }
  return {
    events: result?.events ?? [],
    energyTargets: result?.energyTargets ?? new Map(),
    evModelParamsMap: result?.evModelParamsMap ?? new Map(),
  };
}

function expandGenerator(generator, cohorts, options = {}) {
  const { type } = generator;
  
  switch (type) {
    case 'program_enroll_all':
      return expandProgramEnrollAll(generator, cohorts);

    case 'staggered_enroll_all':
      return expandStaggeredEnrollAll(generator, cohorts, options);

    case 'staggered_enroll_then_session':
      return expandStaggeredEnrollThenSession(generator, cohorts, options);

    case 'program_unenroll_all':
      return expandProgramUnenrollAll(generator, cohorts);
    
    case 'staggered_control_sessions':
      return expandStaggeredControlSessions(generator, cohorts, options);
    
    case 'setpoint_sequence':
      return expandSetpointSequence(generator, cohorts);

    case 'ev_charge_profile':
      return expandEvChargeProfile(generator, cohorts, options);

    default:
      console.warn(`Unknown generator type: ${type}`);
      return [];
  }
}

function resolveTarget(target, cohorts) {
  if (target === 'all') {
    return { type: 'all', cohort: null };
  }
  
  if (target && target.startsWith('cohort:')) {
    const cohortName = target.substring(7);
    return { type: 'cohort', cohort: cohorts[cohortName] || null, name: cohortName };
  }
  
  return { type: 'vcn', vcnId: target };
}

function expandProgramEnrollAll(generator, cohorts) {
  const { at_ms, target = 'all', description } = generator;
  const resolved = resolveTarget(target, cohorts);
  
  return [{
    offset_ms: at_ms,
    action: CanonicalActions.PROGRAM_ENROLL,
    target: resolved.type === 'cohort' ? `cohort:${resolved.name}` : 'all',
    description: description || 'Enroll all VCNs in program'
  }];
}

function expandStaggeredEnrollAll(generator, cohorts, options = {}) {
  const {
    target = 'all',
    enroll_offsets_ms,
    enroll_window_ms,
    description_prefix = 'VCN'
  } = generator;

  const resolved = resolveTarget(target, cohorts);

  let vcnCount = 1;
  if (resolved.type === 'all') {
    vcnCount = Object.values(cohorts).reduce((sum, c) => sum + c.count, 0);
  } else if (resolved.type === 'cohort' && resolved.cohort) {
    vcnCount = resolved.cohort.count;
  }

  const offsets = enroll_offsets_ms || generateOffsets(vcnCount, enroll_window_ms);

  const events = [];
  for (let i = 0; i < vcnCount; i++) {
    events.push({
      offset_ms: offsets[i] ?? offsets[0],
      action: CanonicalActions.PROGRAM_ENROLL,
      target: `vcn_${i}`,
      description: `${description_prefix} ${i} boots and enrolls`
    });
  }
  return events;
}

// Emits one program.enroll_then_session event per VCN at its staggered boot offset.
// The VCN boots (BootNotification → CSMS ack), then immediately starts its charging
// session without any fixed-clock dependency. session_duration_ms and ev_model_params
// are embedded in params so vcn.js can chain stop after the session completes.
function expandStaggeredEnrollThenSession(generator, cohorts, options = {}) {
  const {
    target = 'all',
    enroll_offsets_ms,
    enroll_window_ms,
    session_duration_ms,
    session_id_prefix = 'sess_',
    ev_model = 'random',
    ev_model_overrides = {},
    evse_type = 'L2-240-32',
    initial_soc = 0.2,
    target_soc = 0.95,
    description_prefix = 'VCN'
  } = generator;

  if (!session_duration_ms) {
    console.warn('staggered_enroll_then_session: session_duration_ms is required');
  }

  const resolved = resolveTarget(target, cohorts);
  let vcnCount = 1;
  if (resolved.type === 'all') {
    vcnCount = Object.values(cohorts).reduce((sum, c) => sum + c.count, 0);
  } else if (resolved.type === 'cohort' && resolved.cohort) {
    vcnCount = resolved.cohort.count;
  }

  const offsets = enroll_offsets_ms || generateOffsets(vcnCount, enroll_window_ms);
  const energyTargets = new Map();
  const evModelParamsMap = new Map();

  const events = [];
  for (let i = 0; i < vcnCount; i++) {
    const vcnTarget = `vcn_${i}`;

    // Resolve per-VCN model: ev_model_overrides[vcnTarget] wins if it is a non-empty string;
    // otherwise fall back to the block-level ev_model (which may still be 'random').
    const perVcnModel = (ev_model_overrides && typeof ev_model_overrides[vcnTarget] === 'string' && ev_model_overrides[vcnTarget])
      ? ev_model_overrides[vcnTarget]
      : ev_model;

    // Compute per-VCN EV model params so physics simulation is accurate
    let evModelParams = null;
    try {
      const profile = computeChargeProfile({
        ev_model: perVcnModel,
        evse_type,
        initial_soc,
        target_soc,
        sample_interval_ms: 10000,
        session_duration_ms: session_duration_ms || 600000,
        seed: options.seed || 0,
        vcn_index: i,
      });
      energyTargets.set(vcnTarget, profile.target_energy_kwh);
      const rampRates = profile.model.ramp_rate_a_per_s;
      evModelParams = {
        capacity_kwh: profile.model.capacity_kwh,
        max_charge_a: profile.effective_max_charge_a,
        voltage_v: profile.voltage_v,
        min_current_a: 6,
        initial_soc,
        target_soc,
        ramp_rate_up_a_per_s: typeof rampRates === 'object' ? rampRates.up : rampRates,
        ramp_rate_down_a_per_s: typeof rampRates === 'object' ? rampRates.down : rampRates,
        response_latency_s: profile.model.response_latency_s || 0,
        offset_table: profile.model.offset_table || [],
        resolution: profile.model.resolution || {},
      };
      evModelParamsMap.set(vcnTarget, evModelParams);
    } catch (_) {
      // ev_models not available — proceed without physics params
    }

    events.push({
      offset_ms: offsets[i] ?? offsets[0],
      action: CanonicalActions.PROGRAM_ENROLL_THEN_SESSION,
      target: vcnTarget,
      params: {
        session_id: `${session_id_prefix}${String(i).padStart(3, '0')}`,
        session_duration_ms: session_duration_ms || 600000,
        ...(evModelParams ? { ev_model_params: evModelParams } : {}),
      },
      description: `${description_prefix} ${i} boots then starts session`
    });
  }

  return { events, energyTargets, evModelParamsMap };
}

function expandProgramUnenrollAll(generator, cohorts) {
  const { at_ms, target = 'all', description } = generator;
  const resolved = resolveTarget(target, cohorts);
  
  return [{
    offset_ms: at_ms,
    action: CanonicalActions.PROGRAM_UNENROLL,
    target: resolved.type === 'cohort' ? `cohort:${resolved.name}` : 'all',
    description: description || 'Unenroll all VCNs from program'
  }];
}

function expandStaggeredControlSessions(generator, cohorts, options = {}) {
  const {
    target = 'all',
    start_offsets_ms,
    start_window_ms,
    stop_offsets_ms,
    stop_window_ms,
    session_id_prefix = 'sess_'
  } = generator;
  
  const resolved = resolveTarget(target, cohorts);
  const events = [];
  
  let vcnCount = 1;
  if (resolved.type === 'all') {
    vcnCount = Object.values(cohorts).reduce((sum, c) => sum + c.count, 0);
  } else if (resolved.type === 'cohort' && resolved.cohort) {
    vcnCount = resolved.cohort.count;
  }
  
  const startOffsets = start_offsets_ms || generateOffsets(vcnCount, start_window_ms);
  const stopOffsets = stop_offsets_ms || generateOffsets(vcnCount, stop_window_ms);
  
  for (let i = 0; i < vcnCount; i++) {
    const vcnTarget = `vcn_${i}`;
    const sessionId = `${session_id_prefix}${String(i).padStart(3, '0')}`;
    
    events.push({
      offset_ms: startOffsets[i] || startOffsets[0],
      action: CanonicalActions.CONTROL_SESSION_START,
      target: vcnTarget,
      params: {
        session_id: sessionId
      },
      description: `VCN ${i} starts control session`
    });
    
    events.push({
      offset_ms: stopOffsets[i] || stopOffsets[0],
      action: CanonicalActions.CONTROL_SESSION_STOP,
      target: vcnTarget,
      description: `VCN ${i} stops control session`
    });
  }
  
  return events;
}

/**
 * Spread `count` events evenly across `window` = [minMs, maxMs].
 *
 * F110: this used to take a third `seed` parameter and never read it, while all
 * four call sites passed `options.seed` — which advertised jitter that does not
 * exist. The spacing is exactly uniform and always has been.
 *
 * The parameter is REMOVED rather than implemented. Adding real jitter would
 * change the offsets every existing scenario produces, and those offsets are
 * baked into committed run evidence — a reproducibility break dressed up as a
 * bug fix. If staggered jitter is ever wanted, it belongs in a new generator
 * option with its own name, not retrofitted into this one.
 *
 * @param {number} count
 * @param {[number, number]|undefined} window
 * @returns {number[]} `count` offsets in ms, all 0 when no window is given
 */
function generateOffsets(count, window) {
  if (!window || window.length !== 2) {
    return Array(count).fill(0);
  }
  
  const [min, max] = window;
  const offsets = [];
  const step = (max - min) / Math.max(count - 1, 1);
  
  for (let i = 0; i < count; i++) {
    offsets.push(Math.round(min + i * step));
  }
  
  return offsets;
}

function expandSetpointSequence(generator, cohorts) {
  const {
    target = 'all',
    setpoints,
    description_prefix = 'Set power to'
  } = generator;
  
  if (!setpoints || !Array.isArray(setpoints)) {
    console.warn('setpoint_sequence generator requires setpoints array');
    return [];
  }
  
  const resolved = resolveTarget(target, cohorts);
  const events = [];
  
  for (const sp of setpoints) {
    const { at_ms, setpoint_kw } = sp;
    
    events.push({
      offset_ms: at_ms,
      action: CanonicalActions.CONTROL_SETPOINT,
      target: resolved.type === 'cohort' ? `cohort:${resolved.name}` : 'all',
      params: {
        setpoint_kw: setpoint_kw
      },
      description: `${description_prefix} ${setpoint_kw}kW`
    });
  }
  
  return events;
}

function expandEvChargeProfile(generator, cohorts, options = {}) {
  const {
    target = 'all',
    ev_model = 'random',
    ev_model_overrides = {},
    evse_type = 'L2-240-32',
    initial_soc = 0.2,
    target_soc = 0.95,
    sample_interval_ms = 60000,
    base_offset_ms = 0,
  } = generator;

  const resolved = resolveTarget(target, cohorts);
  const events = [];

  let vcnCount = 1;
  if (resolved.type === 'all') {
    vcnCount = Object.values(cohorts).reduce((sum, c) => sum + c.count, 0);
  } else if (resolved.type === 'cohort' && resolved.cohort) {
    vcnCount = resolved.cohort.count;
  }

  // Find session duration from staggered_control_sessions stop times if not explicit
  // Default to 12h if not determinable
  const sessionDurationMs = generator.session_duration_ms || 43200000;

  const energyTargets = new Map();
  const evModelParamsMap = new Map();

  for (let i = 0; i < vcnCount; i++) {
    const vcnTarget = `vcn_${i}`;

    // Resolve per-VCN model: ev_model_overrides[vcnTarget] wins if it is a non-empty string;
    // otherwise fall back to the block-level ev_model (which may still be 'random').
    const perVcnModel = (ev_model_overrides && typeof ev_model_overrides[vcnTarget] === 'string' && ev_model_overrides[vcnTarget])
      ? ev_model_overrides[vcnTarget]
      : ev_model;

    const result = computeChargeProfile({
      ev_model: perVcnModel,
      evse_type,
      initial_soc,
      target_soc,
      sample_interval_ms,
      session_duration_ms: sessionDurationMs,
      seed: options.seed || 0,
      vcn_index: i,
    });
    energyTargets.set(vcnTarget, result.target_energy_kwh);

    // Store per-VCN EV model params for runtime physics simulation
    // Ramp rates from ev_models_data.json are {up, down} objects for asymmetric behavior
    const rampRates = result.model.ramp_rate_a_per_s;
    const rampUpAPerS = typeof rampRates === 'object' ? rampRates.up : rampRates;
    const rampDownAPerS = typeof rampRates === 'object' ? rampRates.down : rampRates;

    evModelParamsMap.set(vcnTarget, {
      capacity_kwh: result.model.capacity_kwh,
      max_charge_a: result.effective_max_charge_a,
      voltage_v: result.voltage_v,
      min_current_a: 6,  // MIN_CURRENT_A_REAL from ev_models.js
      initial_soc,
      target_soc,
      // Asymmetric ramp rates from validated EV charging data
      ramp_rate_up_a_per_s: rampUpAPerS || 10,
      ramp_rate_down_a_per_s: rampDownAPerS || 10,
      // Response latency: delay before EV responds to setpoint changes
      response_latency_s: result.model.response_latency_s || 0,
      // Per-setpoint offset table for systematic EV bias
      offset_table: result.model.offset_table || [],
      // Resolution parameters: dead band, quantization, noise
      resolution: result.model.resolution || {},
    });

    for (const point of result.events) {
      events.push({
        offset_ms: base_offset_ms + point.offset_ms,
        action: CanonicalActions.CONTROL_SETPOINT,
        target: vcnTarget,
        params: {
          setpoint_kw: point.setpoint_kw,
        },
        description: `EV charge profile setpoint ${point.setpoint_kw}kW`,
      });
    }
  }

  return { events, energyTargets, evModelParamsMap };
}

export function isTemplateScenario(scenario) {
  return !!(scenario.generators && Array.isArray(scenario.generators) && scenario.generators.length > 0);
}
