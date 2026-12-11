/** Declaration file for vcn_runtime/ev_models.js (JS module, no source types). */

/** Asymmetric rate: charging up behaves differently from backing down. */
export interface UpDown {
  up: number;
  down: number;
}

/** Measurement-response parameters extracted from the ChargeX PWM test data. */
export interface EvModelResolution {
  /**
   * Always the `{up, down}` form — unlike `ramp_rate_a_per_s`, no consumer
   * branches on a scalar arm (`ev_physics_simulator.ts:18` declares it as an
   * object outright, `server/routes.ts:1083` dereferences `.up` unguarded).
   * Optional because `ev_models.js:79` defaults `resolution` to `{}`.
   */
  dead_band_a?: UpDown;
  quantization_step_a?: number;
  noise_std_a?: number;
}

export interface EvModel {
  name: string;
  capacity_kwh: number;
  max_charge_a: number;
  /**
   * Every model in the shipped `ev_models_data.json` uses the `{up, down}` form
   * — verified across the full registry. The scalar arm is kept because four
   * consumers (`server/bridge.ts:73`, `scenario/generator.js:242,437`,
   * `server/routes.ts:1072`) branch on it defensively for hand-authored models.
   */
  ramp_rate_a_per_s: number | UpDown;
  /** Same as `ramp_rate_a_per_s`: object in the shipped data, scalar arm defensive. */
  response_latency_s: number | UpDown;
  offset_table: unknown[];
  resolution: EvModelResolution;
}

export interface EvseType {
  voltage_v: number;
  max_current_a: number;
}

/** Canonical EV model registry — keyed by CSV filename stem (e.g. 'Chevy_Bolt_2017'). */
export const EV_MODELS: Record<string, EvModel>;

/** EVSE type registry — keyed by type string (e.g. 'L2-240-32'). */
export const EVSE_TYPES: Record<string, EvseType>;

/** Legacy short-name aliases — keyed by alias, value is canonical key. */
export const LEGACY_ALIASES: Record<string, string>;

export function computeChargeProfile(options: {
  ev_model?: string;
  evse_type?: string;
  initial_soc?: number;
  target_soc?: number;
  sample_interval_ms?: number;
  session_duration_ms?: number;
  seed?: number;
  vcn_index?: number;
}): {
  events: Array<{ offset_ms: number; setpoint_kw: number }>;
  model: EvModel;
  evse: EvseType & { name: string };
  effective_max_charge_a: number;
  voltage_v: number;
  target_energy_kwh: number;
  initial_soc: number;
  target_soc: number;
};
