# EV Models: Creation, Validation, and Runtime Usage

## Overview

VCN-BENCH simulates real EV charging behavior using physics-based models validated against actual charging data from the ChargeX Vehicle Assessment Testing program (PWM Test). Each model captures six key dynamics in a per-VCN physics simulator (`EvPhysicsSimulator`):

1. **Dead band filter** -- minimum setpoint change for the EV to respond, direction-dependent (up/down thresholds); changes below the dead band are ignored
2. **Per-setpoint offset table** -- piecewise-linear interpolation of steady-state current offset as a function of setpoint, derived from precision and latency CSVs (10-48 calibration points per model)
3. **Direction-dependent response latency** -- delay before the EV responds to setpoint changes, measured independently for ramp-up and ramp-down (most EVs: 0.7-1.3s symmetric; outliers like Smart ED and BMW i4: 3.4-3.8s up / 0.7-0.8s down)
4. **Asymmetric ramp rates** -- EVs ramp up and down at different speeds, with independently optimized scale factors (e.g., Bolt: 2.79 A/s up, 71.83 A/s down)
5. **Quantization snap** -- discrete current resolution of the EV's onboard charger; current is rounded to the nearest step size
6. **Noise injection** -- Gaussian measurement noise at steady state from a seeded PRNG for deterministic output

Charge profile generation also applies **SOC-dependent derating** -- current tapers linearly above 80% SOC (topping-off).

## Vehicle Inventory

Data exists for 25 vehicles spanning 2013-2025 model years, 20 BEVs and 5 PHEVs:

| Year | Make | Model | Battery (kWh) | Max Current (A) | Max Power (kW) | Type | Notes |
|------|------|-------|:-------------:|:---------------:|:--------------:|:----:|-------|
| 2019 | Audi | E-Tron | 95.0 | 46.79 | 11.01 | BEV | |
| 2024 | BMW | i4 M50 | 83.9 | 46.27 | 11.00 | BEV | |
| 2017 | Chevrolet | Bolt EV | 60.0 | 31.92 | 7.62 | BEV | |
| 2023 | Chevrolet | BrightDrop Zevo | 121.0 | 48.59 | 11.52 | BEV | Commercial van; Standard battery |
| 2022 | Chrysler | Pacifica PHEV | 16.0 | 24.28 | 5.77 | PHEV | |
| 2018 | Fiat | 500e | 24.0 | 27.60 | 6.60 | BEV | |
| 2023 | Fisker | Ocean | 113.0 | 48.00 | 11.52 | BEV | |
| 2022 | Ford | F-150 Lightning | 131.0 | 48.00 | 11.52 | BEV | |
| 2023 | Genesis | GV60 | 77.4 | 46.45 | 10.95 | BEV | |
| 2024 | Honda | Prologue | 85.0 | 46.94 | 11.11 | BEV | |
| 2021 | Hyundai | Kona Electric | 64.0 | 30.57 | 7.23 | BEV | |
| 2023 | Jeep | Wrangler 4xe | 17.0 | 31.40 | 7.43 | PHEV | |
| 2024 | Kia | EV9 | 99.8 | 46.41 | 10.85 | BEV | |
| 2023 | Mazda | CX-90 PHEV | 17.8 | 30.85 | 7.35 | PHEV | |
| 2024 | Mercedes-Benz | EQB 300 | 66.5 | 40.29 | 9.63 | BEV | |
| 2013 | Nissan | Leaf | 24.0 | 27.25 | 6.38 | BEV | |
| 2025 | Polestar | 3 | 107.0 | 46.53 | 10.99 | BEV | |
| 2022 | Porsche | Taycan 4 Cross Turismo | 93.4 | 38.76 | 9.17 | BEV | |
| 2022 | Rivian | R1T | 135.0 | 46.99 | 11.18 | BEV | Large pack |
| 2018 | Smart | ED | 17.6 | 31.40 | 7.46 | BEV | |
| 2023 | Subaru | Solterra | 71.4 | 29.95 | 7.11 | BEV | |
| 2024 | Tesla | Cybertruck | 123.0 | 48.41 | 11.44 | BEV | |
| 2024 | Toyota | Prius Prime | 13.6 | 15.06 | 3.58 | PHEV | |
| 2023 | Volkswagen | ID.4 | 82.0 | 47.53 | 11.28 | BEV | |
| 2023 | Volvo | XC60 Recharge | 18.8 | 14.87 | 3.55 | PHEV | |

Max Current and Max Power are the 99th-percentile observed values from latency and resolution test CSVs. Power equals Current x line voltage (~237V median across tests). Battery capacity is the total (gross) pack size.

## Data Layout

```
data/ev_charging/
  latency/          25 CSVs -- step-response tests (setpoint change -> current response)
  precision/        25 CSVs -- steady-state accuracy (commanded vs actual at fixed setpoints)
  resolution/       25 CSVs -- minimum step-change granularity (smallest current increment)
```

Each CSV has the same 12-column header:

```
Epoch Time, Duty Cycle Setpoint, Actual Duty Cycle, Current Setpoint, Current,
Voltage, Real Power, Reactive Power, Apparent Power, Power Factor, Frequency, Energy
```

Files are named `<Make>_<Model>_<Year>.csv` matching the directory names from the ChargeX PWM Test program.

## Fitted Models (Active)

All 25 models have completed high-fidelity parameter fitting and are active in the runtime. Keys are canonical CSV filename stems; the registry also supports legacy short names (Bolt, GV60, etc.) as aliases.

**Fleet-wide: Mean RMSE = 1.41A, all models r > 0.95**

| Model | Max (A) | Ramp Up (A/s) | Ramp Down (A/s) | Latency Up/Down (s) | Offsets | RMSE (A) | r |
|-------|---------|---------------|-----------------|:-------------------:|:-------:|:--------:|:---:|
| Audi_E-Tron_2019 | 46.80 | 215.94 | 93.97 | 0.90 / 0.80 | 44 pts | 1.39 | 0.994 |
| BMW_i4-M50_2024 | 47.06 | 10.18 | 124.15 | 3.81 / 0.81 | 42 pts | 3.27 | 0.970 |
| Chevy_Bolt_2017 | 31.94 | 2.79 | 71.83 | 0.94 / 0.70 | 30 pts | 0.84 | 0.995 |
| Chevy_BrightDrop_2023 | 48.63 | 9.94 | 10.75 | 1.26 / 1.30 | 35 pts | 0.91 | 0.998 |
| Chrysler_Pacifica_2022 | 24.30 | 2.52 | 10.95 | 1.05 / 0.89 | 20 pts | 0.97 | 0.989 |
| Fiat_500e_2018 | 27.64 | 10.98 | 14.77 | 1.59 / 1.69 | 25 pts | 1.12 | 0.987 |
| Fisker_Ocean_2023 | 30.00 | 30.37 | 35.50 | 0.92 / 0.42 | 25 pts | 1.58 | 0.982 |
| Ford_F-150 Lightning_2022 | 28.65 | 1.05 | 32.55 | 0.81 / 0.50 | 25 pts | 1.50 | 0.969 |
| Genesis_GV60_2023 | 46.49 | 28.63 | 46.08 | 0.72 / 0.69 | 48 pts | 0.75 | 0.998 |
| Honda_Prologue_2024 | 46.97 | 10.92 | 10.29 | 1.20 / 1.29 | 42 pts | 0.91 | 0.998 |
| Hyundai_Kona_2021 | 30.62 | 17.03 | 41.69 | 0.80 / 0.42 | 27 pts | 0.94 | 0.995 |
| Jeep_Wrangler-4xe_2023 | 31.51 | 3.96 | 83.19 | 1.04 / 0.90 | 28 pts | 1.83 | 0.985 |
| Kia_EV9_2024 | 46.42 | 39.27 | 96.58 | 0.80 / 0.65 | 42 pts | 2.44 | 0.985 |
| Mazda_CX-90_2023 | 30.87 | 93.83 | 284.01 | 0.80 / 0.80 | 26 pts | 1.22 | 0.990 |
| Mercedes-Benz_EQB 300_2024 | 40.75 | 15.59 | 111.90 | 0.80 / 0.80 | 36 pts | 1.72 | 0.991 |
| Nissan_Leaf_2013 | 27.31 | 22.96 | 23.24 | 0.81 / 0.80 | 22 pts | 0.83 | 0.994 |
| Polestar_3_2025 | 46.78 | 15.92 | 7.36 | 0.95 / 0.90 | 46 pts | 0.64 | 0.999 |
| Porche_Taycan_2022 | 38.78 | 50.14 | 346.87 | 0.90 / 0.83 | 34 pts | 1.64 | 0.990 |
| Rivian_R1T_2022 | 47.05 | 1.65 | 55.58 | 1.20 / 0.79 | 44 pts | 1.36 | 0.993 |
| Smart_ED_2018 | 31.71 | 7.58 | 172.98 | 3.40 / 0.71 | 26 pts | 2.77 | 0.955 |
| Subaru_Solterra_2023 | 29.96 | 3.77 | 7.37 | 0.80 / 0.80 | 26 pts | 1.16 | 0.990 |
| Tesla_Cybertruck_2024 | 48.46 | 182.53 | 165.27 | 1.10 / 0.70 | 43 pts | 2.01 | 0.991 |
| Toyota_Prius-Prime_2024 | 15.07 | 9.86 | 2.62 | 0.81 / 0.82 | 10 pts | 0.96 | 0.965 |
| Volkswagen_ID4_2023 | 47.56 | 24.31 | 308.43 | 1.30 / 1.30 | 42 pts | 2.23 | 0.988 |
| Volvo_XC60-Recharge_2023 | 14.88 | 5.41 | 6.34 | 0.89 / 0.84 | 11 pts | 0.34 | 0.992 |

Ramp rates are post-optimization (baseline x scale factor). Latency is direction-dependent (up/down). Offsets column shows per-setpoint calibration points. RMSE and correlation measured against actual Level 2 charging data. Plots in `tools/plots/`.

## File Layout

```
vcn_runtime/
  ev_models_data.json      Validated parameters per model (the source of truth)
  ev_models.js             Runtime registry; loads JSON, exports computeChargeProfile()
  vcn.js                   VCN state machine; setPhysicsUpdater(), updatePowerModel() (delegates to injected EvPhysicsSimulator)

adapters/ocpp16j/
  ev_physics_simulator.js  Per-VCN real-time physics simulator (EvPhysicsSimulator class)

tools/
  validate_ev_models.py    Fits models against real charging CSVs, writes ev_models_data.json
  ev_model_validation_e2e.py  End-to-end validation: Python sim vs VCN JavaScript output
  ev_physics_simulation_test.py   Visual simulation demo (matplotlib plots)
  mock_csms_ocpp16j.js     Mock CSMS that replays CSV setpoint profiles (used by E2E tests)
  build_ev_data.js         One-time extraction from latency + resolution CSVs
  plots/                   E2E validation plots for all 25 models

data/ev_charging/
  latency/                 Raw latency test CSVs (25 models)
  precision/               Raw precision test CSVs (25 models)
  resolution/              Raw resolution test CSVs (25 models)

scenario/examples/
  (EV-model validation is driven by tools/validate_ev_models.py, not a scenario file)

docs/
  ev_model_validation_report.md   Detailed validation results and methodology
```

## How Models Are Created

### 1. Raw data extraction

The CSV files capture real EV charging sessions as timestamped setpoint and actual current measurements at sub-second resolution. They live in the repo under `data/ev_charging/`.

Three test types are collected per vehicle:

- **Latency tests** -- Large step changes in setpoint; measures response delay and ramp dynamics
- **Precision tests** -- Hold at fixed setpoints; measures steady-state accuracy and noise
- **Resolution tests** -- Small incremental step changes; measures minimum controllable increment

### 2. Parameter fitting (`validate_ev_models.py`)

The validation script performs a high-fidelity 4-pass pipeline per model:

**Pass 1 -- Baseline ramp rates:** Computes the 99th percentile of `|delta_current / delta_time|` from the latency CSV, split by direction (up vs down). These are raw physical maximums that tend to be too aggressive (RMSE ~8A average if used directly).

**Pass 2 -- Direction-dependent response latency:** Measures the median time delay between setpoint changes and actual current response, computed independently for ramp-up and ramp-down transitions. Most EVs have roughly symmetric latency (0.7-1.3s), but some have extreme asymmetry: Smart ED (3.40s up / 0.71s down, 4.8x ratio) and BMW i4 (3.81s up / 0.81s down, 4.7x ratio).

**Pass 2b -- Per-setpoint offset table:** Extracts steady-state segments from both precision and latency CSVs. At each setpoint level, computes the mean offset between commanded and actual current. Produces a piecewise-linear interpolation table (10-48 calibration points per model) capturing setpoint-dependent bias. This table corrects for EVs that draw more or less than the commanded current, since the offset shifts with setpoint level.

**Pass 3 -- Independent up/down scale factor optimization:** Two-phase 2D grid search over independent up and down scale factors applied to the baseline ramp rates. Phase 1: coarse grid (0.1 steps, 10x10 = 100 evaluations). Phase 2: fine grid (0.02 steps, 11x11 = 121 evaluations) centered on the coarse optimum. Selects the factor pair that minimizes RMSE against actual latency data with offset correction and direction-dependent latency applied. Most models optimize around 0.2x (the raw 99th percentile overstates real ramp speed).

```bash
# Fit all 25 models with verbose output and plots
python3 tools/validate_ev_models.py --verbose --plot

# Fit a single model
python3 tools/validate_ev_models.py --model Chevy_Bolt_2017 --plot --verbose

# Dry run (no JSON output)
python3 tools/validate_ev_models.py --dry-run --verbose
```

### 3. Output: `ev_models_data.json`

Each model entry contains:

```json
{
  "Chevy_Bolt_2017": {
    "max_charge_a": 31.937,
    "ramp_rate_a_per_s": { "up": 2.79, "down": 71.83 },
    "response_latency_s": { "up": 0.944, "down": 0.701 },
    "steady_state_offset_a": -0.784,
    "offset_table": [
      [6.0, -0.938], [8.0, -1.875], [10.0, -1.311], "...(30 points)..."
    ],
    "resolution": {
      "dead_band_a": { "up": 0.5, "down": 0.5 },
      "quantization_step_a": 0.0794,
      "noise_std_a": 0.0288
    },
    "_validation": {
      "original_ramp_up": 15.48,
      "original_ramp_down": 143.65,
      "scale_factor_up": 0.18,
      "scale_factor_down": 0.5,
      "basic_rmse_a": 3.5451,
      "optimized_rmse_a": 0.8407,
      "optimized_correlation": 0.9946,
      "offset_table_points": 30,
      "latency_ratio": 1.35
    }
  }
}
```

- `max_charge_a` -- 99th-percentile observed current from latency/resolution CSVs
- `ramp_rate_a_per_s` -- post-optimization rates (baseline x scale factor), independent up/down
- `response_latency_s` -- direction-dependent delay `{up, down}` in seconds
- `steady_state_offset_a` -- mean offset across all setpoints (backward compat)
- `offset_table` -- `[[setpoint_a, offset_a], ...]` for piecewise-linear interpolation
- `resolution.dead_band_a` -- minimum setpoint change for observable response `{up, down}` in amps
- `resolution.quantization_step_a` -- discrete current resolution in amps
- `resolution.noise_std_a` -- steady-state measurement noise standard deviation in amps
- `_validation` -- preserves original (unscaled) rates, scale factors, and fit quality for auditability

## How Models Are Used at Runtime

### Scenario generation (pre-compute setpoints)

When a scenario YAML uses `ev_charge_profile`, the generator calls `computeChargeProfile()` in `vcn_runtime/ev_models.js` which:

1. Resolves the model name (e.g., `"Bolt"`) to parameters from `ev_models_data.json`
2. Simulates SOC progression with topping-off derating above 80%
3. Emits `control.setpoint` events at `sample_interval_ms` (typically 60s)
4. Packages the full model parameters (ramp rates, latency, offset table, resolution) into `ev_model_params` attached to the `control.session.start` event

### VCN initialization (session start)

When the OCPP adapter processes `control.session.start`, it instantiates an `EvPhysicsSimulator` (`adapters/ocpp16j/ev_physics_simulator.ts`): with `ev_model_params` when provided, or with default parameters (50 kW/s symmetric ramp, no latency/dead band) otherwise.

```javascript
const sim = new EvPhysicsSimulator(evModelParams, voltageV, seed);
// sim is stored per-VCN in PhysicsIntegration AND injected into the VCN
// via vcn.setPhysicsUpdater() so the scheduler uses the same simulator
```

The simulator is injected into the VCN as a `physicsUpdater` closure. Because of this, the scheduler's 50ms power sampling loop and the adapter's MeterValues loop both use the **same** physics model: one source of truth for `vcn.currentPowerKw`.

The simulator stores all physics parameters internally:

- **Ramp rates** -- `rampRateUpKwPerS` / `rampRateDownKwPerS` (A/s converted to kW/s via voltage)
- **Latency** -- `latencyUpS` / `latencyDownS` (direction-dependent delay in seconds)
- **Offset table** -- `[[setpoint_a, offset_a], ...]` for piecewise-linear interpolation
- **Resolution** -- dead band (up/down), quantization step, noise std
- **PRNG** -- seeded mulberry32 for deterministic noise generation

### Power model updates (every 50ms via scheduler)

The scheduler calls `vcn.updatePowerModel(logicalS, deltaS)` every 50ms. When a `physicsUpdater` is injected (OCPP adapter path), it delegates to `sim.update(logicalS, deltaS, rawTargetKw)`. Each tick applies a 6-stage physics pipeline:

1. **Dead band filter** -- In the amp domain, reject setpoint changes smaller than `dead_band_a` (direction-dependent up/down thresholds). The EV won't respond to changes below its resolution.
2. **Per-setpoint offset** -- Apply `interpolateOffset(setpointA)` to compute the target the EV actually settles to. Uses binary-search piecewise-linear interpolation over the offset table.
3. **Direction-dependent latency** -- Queue the new target with a delay of `latencyUpS` (for increasing targets) or `latencyDownS` (for decreasing targets). The EV doesn't start ramping until the latency window expires.
4. **Asymmetric ramp** -- Once latency expires, `currentPowerKw` ramps toward the active target at `rampRateUpKwPerS` (if increasing) or `rampRateDownKwPerS` (if decreasing).
5. **Quantization snap** -- Round current to the nearest `quantization_step_a` (in the amp domain), simulating the EV's discrete current control resolution.
6. **Noise injection** -- Add Gaussian noise (`noise_std_a` standard deviation) via Box-Muller transform from a seeded PRNG, simulating measurement jitter at steady state.

### MeterValues reporting

MeterValues reads `vcn.currentPowerKw`, which the scheduler updates through its call to `vcn.updatePowerModel()`: both paths use the same `EvPhysicsSimulator` instance. `getEffectiveTarget()` already folds the envelope into the ramp target. During the brief latency window, MeterValues reports actual current (the EV hasn't responded yet), matching real EVSE metering behavior per J1772.

Because both paths share the simulator, the Physics chart (from `model.power_output` events) and the MeterValues chart (from `model.meter_sample` events) show consistent power curves.

## Example: SetChargingProfile(16A) on a Bolt at 32A

```
T=0.0s  CSMS sends SetChargingProfile -> envelope set to 3.84 kW (16A)
T=0.0s  getEffectiveTarget() now returns 3.84 kW
T=0.0s  pendingTarget queued with appliesAtS = now + 0.70s (down latency)
        currentPowerKw still 7.665 kW (EV hasn't responded)

T=0.7s  Down-latency expires -> activeTargetKw = 3.84 kW
T=0.7s  Ramp begins at 71.83 A/s (17.24 kW/s) downward
T=0.9s  Ramp complete -> currentPowerKw = 3.84 kW (16A)
        Total transition: ~0.9 seconds
```

For ramp-up (ClearChargingProfile restoring 32A):

```
T=0.0s  Envelope cleared -> getEffectiveTarget() returns 7.665 kW
T=0.0s  pendingTarget queued with appliesAtS = now + 0.94s (up latency)
T=0.94s Up-latency expires -> activeTargetKw = 7.665 kW
T=0.94s Ramp begins at 2.79 A/s (0.670 kW/s) upward
T=6.7s  Ramp complete -> currentPowerKw = 7.665 kW (32A)
        Total transition: ~6.7 seconds (visible across multiple MeterValues)
```

## Testing

### Parameter fitting validation

Validates fitted model parameters against actual ChargeX charging data:

```bash
# Fit and validate all 25 models with plots
python3 tools/validate_ev_models.py --verbose --plot

# Validate a single model
python3 tools/validate_ev_models.py --model Chevy_Bolt_2017 --plot --verbose

# Dry run (no JSON output)
python3 tools/validate_ev_models.py --dry-run --verbose
```

### End-to-end validation (Python sim vs VCN JavaScript)

Validates that the VCN JavaScript physics simulator (`EvPhysicsSimulator`) produces output matching the Python reference simulation. For each model, the E2E test:

1. Loads the latency CSV and extracts an OCPP setpoint timeline
2. Runs the Python reference simulation using fitted parameters
3. Starts a mock CSMS (`mock_csms_ocpp16j.js`) that replays the CSV setpoint profile
4. Runs `vcn-bench` with the `ev_model_validation` scenario template
5. Extracts MeterValues current from VCN telemetry (`events.jsonl`)
6. Time-aligns both traces using the OCPP Relative profile reference (StartTransaction send time)
7. Computes RMSE after skipping the startup transient (OCPP handshake + initial ramp)
8. Passes if Python↔VCN RMSE < 1.0A

```bash
# E2E validate all 25 models with comparison plots
python3 tools/ev_model_validation_e2e.py --all --plot --verbose

# E2E validate a single model
python3 tools/ev_model_validation_e2e.py --model Chevy_Bolt_2017 --plot --verbose
```

The startup transient skip is dynamically calculated per model:
```
skip_s = max(5, 5 + (initial_setpoint / ramp_up_rate) + 2)
```
Slow-ramping models need more time to reach the initial setpoint (e.g., Ford F-150 Lightning at 1.05 A/s), so the formula scales the skip window to match.

Comparison plots are saved to `tools/plots/<Model>_e2e_validation.png` with three panels:
- **Top:** Setpoint + actual vehicle + Python sim + VCN output
- **Middle:** Python - VCN residual
- **Bottom:** VCN - Actual vehicle residual

### Visual physics demo

Standalone matplotlib demo of EV physics dynamics (ramp, latency, SOC derating):

```bash
python3 tools/ev_physics_simulation_test.py --short-demo --plot
```

## Adding a New EV Model

1. Place latency, precision, and resolution CSVs in `data/ev_charging/{latency,precision,resolution}/`
   - Filename format: `<Make>_<Model>_<Year>.csv` (this becomes the canonical key)
2. Add the canonical key to `ALL_MODELS` in both:
   - `tools/validate_ev_models.py` (parameter fitting pipeline)
   - `tools/ev_model_validation_e2e.py` (E2E validation)
3. Add the battery capacity to `EV_MODEL_CAPACITY_KWH` in `vcn_runtime/ev_models.js`
4. Optionally add a legacy alias to `LEGACY_ALIASES` in `ev_models.js` for backward compat
5. Run `python3 tools/validate_ev_models.py --model <name> --plot --verbose` to fit parameters
6. The script updates `vcn_runtime/ev_models_data.json` automatically
7. Run `python3 tools/ev_model_validation_e2e.py --model <name> --plot --verbose` to verify E2E consistency
8. The model is immediately available in scenario YAML files via `ev_model: "<canonical_key>"`

---

## Implemented: Precision Integration (Per-Setpoint Offset Tables)

The fitting pipeline fully integrates precision data. The `offset_table` field in `ev_models_data.json` provides piecewise-linear interpolation of steady-state current offset as a function of setpoint level, derived from both precision and latency CSVs.

### How Offset Tables Are Built

1. Extract steady-state segments from precision CSVs (primary) and latency CSVs (supplementary): windows where setpoint is constant for >40 rows with skip of initial transient
2. Group by setpoint level (0.5A bins), compute weighted-mean offset per bin (weighted by sample count, penalized by high std)
3. Produce sorted `[[setpoint, offset], ...]` table for np.interp-style interpolation
4. During simulation, each timestep applies `interpolate_offset(offset_table, current_setpoint)` to the target, so the simulated current tracks the actual steady-state behavior at every setpoint level

Models have 10-48 calibration points depending on how many setpoint levels were tested. The Genesis GV60 has the richest table (48 points, 130+ setpoint levels in precision CSV) with a clear setpoint-dependent quadratic offset pattern.

## Implemented: Resolution Integration (Dead Band, Quantization, Noise)

The runtime physics simulator (`EvPhysicsSimulator`) fully integrates resolution test data. The fitting pipeline extracts three resolution parameters per model from the resolution CSVs:

**Dead band filter** (`dead_band_a.up`, `dead_band_a.down`) -- Direction-dependent minimum setpoint change for the EV to respond. The simulator rejects setpoint changes smaller than the dead band:
```
if |newSetpoint - lastAcceptedSetpoint| < dead_band_a:
    ignore the setpoint change (EV won't respond)
```

**Quantization snap** (`quantization_step_a`) -- Discrete current resolution of the EV's onboard charger. After ramp completion, the simulator snaps current to the nearest step:
```
actualCurrent = round(rampedCurrent / quantization_step_a) * quantization_step_a
```

**Noise injection** (`noise_std_a`) -- Gaussian measurement noise at steady state, generated via Box-Muller transform from a seeded PRNG (mulberry32) for deterministic output:
```
reportedCurrent = actualCurrent + gaussian(0, noise_std_a)
```

### Physics Pipeline (All 6 Stages Implemented)

```
setpoint change arrives
    |
    v
[1. Dead band filter]        -- skip if change too small (resolution)
    |
    v
[2. Per-setpoint offset]     -- add interpolated offset from offset_table
    |
    v
[3. Direction-dep. latency]  -- wait latency_up_s or latency_down_s
    |
    v
[4. Asymmetric ramp]         -- ramp at optimized A/s up or down
    |
    v
[5. Quantization snap]       -- round to nearest step (resolution)
    |
    v
[6. Noise injection]         -- add Gaussian jitter (seeded PRNG)
    |
    v
currentPowerKw (reported in MeterValues)
```

The Python reference simulation (`ev_model_validation_e2e.py`) and the JavaScript runtime simulator (`ev_physics_simulator.js`) run the same pipeline, validated to RMSE < 1.0A across all 25 models.
