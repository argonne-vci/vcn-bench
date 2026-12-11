// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * EV Model Registry and Charge Profile Generator
 *
 * Loads extracted EV model data (from build_ev_data.js) and provides
 * computeChargeProfile() to pre-compute setpoint timelines for scenario
 * generators. All EV/battery physics live here — VCN stays hardware-agnostic.
 *
 * Reference: SimPy regd-simulation ev_model.py, config.py, utils.py
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load extracted CSV data (max_charge_a, ramp_rate_a_per_s per model)
const evModelsData = JSON.parse(
  readFileSync(join(__dirname, 'ev_models_data.json'), 'utf-8')
);

// Static model capacities (kWh) from docs/ev_models.md vehicle inventory
// Keys are canonical CSV filename stems (e.g., Chevy_Bolt_2017)
const EV_MODEL_CAPACITY_KWH = {
  'Audi_E-Tron_2019': 95.0,
  'BMW_i4-M50_2024': 83.9,
  'Chevy_Bolt_2017': 60.0,
  'Chevy_BrightDrop_2023': 121.0,
  'Chrysler_Pacifica_2022': 16.0,
  'Fiat_500e_2018': 24.0,
  'Fisker_Ocean_2023': 113.0,
  'Ford_F-150 Lightning_2022': 131.0,
  'Genesis_GV60_2023': 77.4,
  'Honda_Prologue_2024': 85.0,
  'Hyundai_Kona_2021': 64.0,
  'Jeep_Wrangler-4xe_2023': 17.0,
  'Kia_EV9_2024': 99.8,
  'Mazda_CX-90_2023': 17.8,
  'Mercedes-Benz_EQB 300_2024': 66.5,
  'Nissan_Leaf_2013': 24.0,
  'Polestar_3_2025': 107.0,
  'Porche_Taycan_2022': 93.4,
  'Rivian_R1T_2022': 135.0,
  'Smart_ED_2018': 17.6,
  'Subaru_Solterra_2023': 71.4,
  'Tesla_Cybertruck_2024': 123.0,
  'Toyota_Prius-Prime_2024': 13.6,
  'Volkswagen_ID4_2023': 82.0,
  'Volvo_XC60-Recharge_2023': 18.8,
};

// EVSE types from SimPy config.py:10-17
const EVSE_TYPES = {
  'L1-12':     { voltage_v: 120.0, max_current_a: 12.0 },
  'L1-15':     { voltage_v: 120.0, max_current_a: 15.0 },
  'L2-208-32': { voltage_v: 208.0, max_current_a: 32.0 },
  'L2-240-32': { voltage_v: 240.0, max_current_a: 32.0 },
  'L2-208-50': { voltage_v: 208.0, max_current_a: 50.0 },
  'L2-240-50': { voltage_v: 240.0, max_current_a: 50.0 },
  'L2-240-80': { voltage_v: 240.0, max_current_a: 80.0 },
};

// Charging physics constants from SimPy config.py / utils.py
const ENERGY_SOC_CONVERSION_EFFICIENCY = 0.9;
const TOPPING_OFF_SOC = 0.8;
const MIN_CURRENT_A_REAL = 6.0;

// Build full model registry merging static + extracted data
const EV_MODELS = {};
for (const [name, extracted] of Object.entries(evModelsData)) {
  if (!(name in EV_MODEL_CAPACITY_KWH)) continue;
  EV_MODELS[name] = {
    name,
    capacity_kwh: EV_MODEL_CAPACITY_KWH[name],
    max_charge_a: extracted.max_charge_a,
    ramp_rate_a_per_s: extracted.ramp_rate_a_per_s,
    response_latency_s: extracted.response_latency_s || { up: 0, down: 0 },
    offset_table: extracted.offset_table || [],
    resolution: extracted.resolution || {},
  };
}

// Legacy aliases: old 7-key names -> canonical CSV filename stems.
// Allows existing scenario YAMLs using short names to keep working.
const LEGACY_ALIASES = {
  '2019_Etron':      'Audi_E-Tron_2019',
  '2023_ID4':        'Volkswagen_ID4_2023',
  '2024_Cybertruck': 'Tesla_Cybertruck_2024',
  '2024_Prologue':   'Honda_Prologue_2024',
  'Bolt':            'Chevy_Bolt_2017',
  'GV60':            'Genesis_GV60_2023',
  'Polestar3':       'Polestar_3_2025',
};

// Register aliases so EV_MODELS['Bolt'] resolves to EV_MODELS['Chevy_Bolt_2017']
for (const [alias, canonical] of Object.entries(LEGACY_ALIASES)) {
  if (canonical in EV_MODELS && !(alias in EV_MODELS)) {
    EV_MODELS[alias] = EV_MODELS[canonical];
  }
}

export { EV_MODELS, EVSE_TYPES, LEGACY_ALIASES };

/**
 * Simple seeded PRNG (mulberry32) for deterministic model selection.
 */
function seededRandom(seed) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Resolve model name — "random" picks one deterministically from seed+index.
 */
function resolveModel(modelName, seed, vcnIndex) {
  if (modelName === 'random') {
    const rng = seededRandom((seed || 0) + vcnIndex);
    const names = Object.keys(EV_MODELS);
    return EV_MODELS[names[Math.floor(rng() * names.length)]];
  }
  if (!(modelName in EV_MODELS)) {
    throw new Error(`Unknown EV model: ${modelName}. Available: ${Object.keys(EV_MODELS).join(', ')}`);
  }
  return EV_MODELS[modelName];
}

/**
 * Resolve EVSE type — "random" picks one deterministically.
 */
function resolveEvse(evseType, seed, vcnIndex) {
  if (evseType === 'random') {
    const rng = seededRandom((seed || 0) + vcnIndex + 7919);
    const names = Object.keys(EVSE_TYPES);
    const idx = Math.floor(rng() * names.length);
    return { name: names[idx], ...EVSE_TYPES[names[idx]] };
  }
  if (!(evseType in EVSE_TYPES)) {
    throw new Error(`Unknown EVSE type: ${evseType}. Available: ${Object.keys(EVSE_TYPES).join(', ')}`);
  }
  return { name: evseType, ...EVSE_TYPES[evseType] };
}

/**
 * SOC-dependent topping-off derating factor.
 * Returns 1.0 below TOPPING_OFF_SOC, linearly decreases toward min_by_max above it.
 * Matches SimPy ev_model.py top_off_factor().
 */
function topOffFactor(soc, minByMax) {
  if (soc >= TOPPING_OFF_SOC) {
    return 1 - (1 - minByMax) * (soc - TOPPING_OFF_SOC) / (1 - TOPPING_OFF_SOC);
  }
  return 1.0;
}

/**
 * Maximum current the EV can accept at a given SOC.
 */
function evMaxCurrentA(soc, maxChargeA) {
  const minByMax = MIN_CURRENT_A_REAL / maxChargeA;
  const derating = topOffFactor(soc, minByMax);
  return Math.max(MIN_CURRENT_A_REAL, maxChargeA * derating);
}

/**
 * Compute a charge profile for a VCN.
 *
 * Simulates a CC-CV charge session and returns setpoint events at
 * sample_interval_ms intervals. The profile applies SOC-dependent
 * topping-off derating above 80% SOC.
 *
 * @param {object} options
 * @param {string} options.ev_model - Model name or 'random'
 * @param {string} options.evse_type - EVSE type or 'random'
 * @param {number} options.initial_soc - Starting SOC (0-1)
 * @param {number} options.target_soc - Target SOC (0-1)
 * @param {number} options.sample_interval_ms - Interval between setpoint events
 * @param {number} options.session_duration_ms - Maximum session duration
 * @param {number} options.seed - Random seed
 * @param {number} options.vcn_index - VCN index for deterministic selection
 * @returns {object} Profile with events, model info, and energy target
 */
export function computeChargeProfile(options) {
  const {
    ev_model = 'random',
    evse_type = 'L2-240-32',
    initial_soc = 0.2,
    target_soc = 0.95,
    sample_interval_ms = 60000,
    session_duration_ms = 43200000,
    seed = 0,
    vcn_index = 0,
  } = options;

  const model = resolveModel(ev_model, seed, vcn_index);
  const evse = resolveEvse(evse_type, seed, vcn_index);

  const effectiveMaxChargeA = Math.min(model.max_charge_a, evse.max_current_a);
  const voltageV = evse.voltage_v;

  // Target energy to deliver
  const targetEnergyKwh = (target_soc - initial_soc) * model.capacity_kwh / ENERGY_SOC_CONVERSION_EFFICIENCY;

  // Simulate the charge session producing setpoint events
  const events = [];
  const dtMs = sample_interval_ms;
  const dtS = dtMs / 1000;

  let soc = initial_soc;
  let offsetMs = 0;
  let lastSetpointKw = null;

  while (soc < target_soc && offsetMs < session_duration_ms) {
    // Max current the EV can accept at this SOC
    const maxCurrentAtSoc = evMaxCurrentA(soc, model.max_charge_a);
    // Effective current: min of EV max at SOC and EVSE max
    const effectiveCurrentA = Math.min(maxCurrentAtSoc, effectiveMaxChargeA);
    const setpointKw = Math.round((effectiveCurrentA * voltageV / 1000) * 1000) / 1000;

    // Only emit event if setpoint changed (or first event)
    if (lastSetpointKw === null || Math.abs(setpointKw - lastSetpointKw) > 0.01) {
      events.push({
        offset_ms: offsetMs,
        setpoint_kw: setpointKw,
      });
      lastSetpointKw = setpointKw;
    }

    // Update SOC
    const powerKw = effectiveCurrentA * voltageV / 1000;
    const energyKwh = powerKw * (dtS / 3600);
    const socDelta = energyKwh / model.capacity_kwh * ENERGY_SOC_CONVERSION_EFFICIENCY;
    soc = Math.min(target_soc, soc + socDelta);

    offsetMs += dtMs;
  }

  return {
    events,
    model,
    evse,
    effective_max_charge_a: effectiveMaxChargeA,
    voltage_v: voltageV,
    target_energy_kwh: Math.round(targetEnergyKwh * 1000) / 1000,
    initial_soc,
    target_soc,
  };
}
