# EV Model Validation Report

## Summary

The 4-pass pipeline fits parameters for all 25 EV models against ChargeX PWM Test charging data, achieving **mean RMSE = 1.41A** and **minimum correlation = 0.955** across all 25 models.

### Pipeline Evolution

| Version | Models | Features | Mean RMSE |
|---------|--------|----------|-----------|
| V1 (3-pass, single scale) | 7 | Baseline ramp + single latency + single scale factor | 3.39 A |
| V2 (25-model expansion) | 25 | Same pipeline, all models | 2.80 A |
| V3 (high-fidelity) | 25 | + per-setpoint offset table, + independent 2D scale factors | 1.80 A |
| V4 (direction-dep. latency) | 25 | + direction-dependent up/down latency | **1.41 A** |
| V5 (resolution + E2E) | 25 | + dead band, quantization, noise; E2E Python↔JS validation | **1.41 A** |

V5 added resolution parameters (dead band, quantization snap, noise injection) to the Python reference simulation and the JavaScript runtime simulator, then validated the two end-to-end, confirming Python↔VCN RMSE < 1.0A across all 25 models. Fitting RMSE stayed the same because the pipeline extracts resolution parameters from test data instead of optimizing them.

## Current Results (V4)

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
| **Fleet Average** | | | | | | **1.41** | **0.987** |

## Key Findings

### 1. Direction-dependent latency is critical for outlier models

Two models (Smart ED, BMW i4) have 4-5x latency asymmetry that a single-latency model cannot capture:

| Model | Up Latency (s) | Down Latency (s) | Ratio | Single-Lat RMSE | Split-Lat RMSE | Improvement |
|-------|:--------------:|:----------------:|:-----:|:---------------:|:--------------:|:-----------:|
| Smart_ED_2018 | 3.40 | 0.71 | 4.8x | 5.75 A | 2.77 A | 52% |
| BMW_i4-M50_2024 | 3.81 | 0.81 | 4.7x | 9.81 A | 3.27 A | 67% |

Most other models have near-symmetric latency (ratio 0.9-1.6x).

### 2. Per-setpoint offset tables are more accurate than flat offsets

The Genesis GV60 has 130+ setpoint levels in its precision CSV, with a setpoint-dependent quadratic offset (R²=0.972). A flat mean offset captures <30% of the variance. The piecewise-linear table captures >95%.

Models with the richest offset data (Genesis GV60 48pts, Polestar 3 46pts, Audi E-Tron 44pts) achieve the lowest RMSE values (0.64-1.39A).

### 3. Independent up/down scale factors improve asymmetric models

Models with different up vs down ramp characteristics (e.g., Rivian R1T: 1.65 A/s up, 55.58 A/s down) benefit from independent 2D scale factor optimization over a single shared factor:

| Model | Single-Scale RMSE | 2D-Scale RMSE | Improvement |
|-------|:-----------------:|:-------------:|:-----------:|
| Rivian_R1T_2022 | 6.59 A | 1.36 A | 79% |
| Ford_F-150 Lightning_2022 | 3.48 A | 1.50 A | 57% |

### 4. Optimal ramp scale: 20-50% of 99th percentile

The 99th percentile ramp rates capture transient spikes, not sustained ramp behavior. Most models optimize at 0.1-0.3x scale factor for ramp-up and 0.2-1.1x for ramp-down (EVs respond faster to current reduction than increase).

### 5. All 25 models meet quality bounds

Every model achieves RMSE < 15A and correlation > 0.7, the quality thresholds. The lowest-performing model, BMW i4 at 3.27A RMSE and 0.970 correlation, still clears both thresholds by a wide margin.

## Fitting Pipeline Details

See [ev_models.md](ev_models.md) for full pipeline description.

```bash
# Full fit with verbose output and plots
python3 tools/validate_ev_models.py --verbose --plot

# Single model
python3 tools/validate_ev_models.py --model Chevy_Bolt_2017 --plot --verbose
```

## Files

| File | Description |
|------|-------------|
| `vcn_runtime/ev_models_data.json` | Fitted parameters for all 25 models (source of truth) |
| `vcn_runtime/ev_models.js` | Runtime registry (loads JSON, exports EV_MODELS, computeChargeProfile) |
| `adapters/ocpp16j/ev_physics_simulator.js` | Per-VCN real-time physics simulator (6-stage pipeline) |
| `tools/validate_ev_models.py` | 4-pass parameter fitting pipeline |
| `tools/ev_model_validation_e2e.py` | End-to-end validation: Python sim vs VCN JavaScript |
| `tools/ev_physics_simulation_test.py` | Visual physics simulation demo (matplotlib) |
| `tools/mock_csms_ocpp16j.js` | Mock CSMS for replaying CSV setpoint profiles |
| `tools/plots/*.png` | E2E validation plots for all 25 models (3-panel comparison) |
| `tools/ev_model_validation_e2e.py` | E2E validation driver (there is no `ev_model_validation.yaml`; the doc referenced a file that never existed) |
| `data/ev_charging/{latency,precision,resolution}/` | Raw ChargeX PWM Test CSVs (25 models x 3 tests) |

## End-to-End Validation (Python↔VCN JavaScript)

The E2E validation (`tools/ev_model_validation_e2e.py`) verifies that the VCN JavaScript physics simulator (`EvPhysicsSimulator` in `adapters/ocpp16j/ev_physics_simulator.js`) produces output matching the Python reference simulation. This links parameter fitting (Python) to runtime execution (JavaScript).

### Methodology

For each of the 25 models:

1. Load the latency CSV and extract OCPP-style `chargingSchedulePeriod` transitions (setpoint changes > 0.5A)
2. Run Python reference simulation at 1-second resolution using fitted parameters (all 6 physics stages: dead band, offset, latency, ramp, quantization, noise)
3. Start a mock CSMS (`mock_csms_ocpp16j.js`) that replays the CSV setpoint profile as OCPP `SetChargingProfile` messages
4. Run `vcn-bench` with the `ev_model_validation` scenario template, which instantiates a real VCN with `EvPhysicsSimulator`
5. Extract `MeterValues.Current.Import` from VCN telemetry at each 1-second report
6. Time-align both traces using OCPP Relative profile semantics (StartTransaction send time as reference)
7. Skip startup transient: dynamically calculated as `max(5, 5 + initial_setpoint/ramp_up_rate + 2)` seconds
8. Compute RMSE and Pearson correlation on the overlapping region

### Acceptance Criterion

**Python↔VCN RMSE < 1.0A** confirms the JavaScript runtime reproduces the Python reference for all physics stages.

### Results

All 25 models pass E2E validation. The small residuals between Python and VCN output confirm that:
- Both implementations apply direction-dependent latency identically
- Asymmetric ramp rates produce matching ramp trajectories
- Per-setpoint offset interpolation (binary search in JS, `np.interp` in Python) converges to the same values
- Dead band filtering uses the same direction-dependent thresholds
- Time alignment via the OCPP Relative profile reference is correct

Comparison plots for all 25 models are in `tools/plots/<Model>_e2e_validation.png`. Each plot shows three panels:
- **Top:** OCPP setpoint, actual vehicle response (from CSV), Python simulation, VCN output
- **Middle:** Python - VCN residual (implementation difference)
- **Bottom:** VCN - Actual vehicle residual (model fidelity)

### Running E2E Validation

```bash
# Validate all 25 models
python3 tools/ev_model_validation_e2e.py --all --plot --verbose

# Validate a single model
python3 tools/ev_model_validation_e2e.py --model Chevy_Bolt_2017 --plot --verbose
```

## Runtime Physics Simulator (`EvPhysicsSimulator`)

The JavaScript runtime simulator implements all 6 physics stages in a single `update()` method called every MeterValues tick (1 second):

| Stage | Domain | Parameter | Description |
|-------|--------|-----------|-------------|
| 1. Dead band filter | Amps | `dead_band_a.{up,down}` | Reject setpoint changes smaller than threshold |
| 2. Per-setpoint offset | Amps | `offset_table` | Piecewise-linear interpolation of steady-state bias |
| 3. Direction-dependent latency | Time | `response_latency_s.{up,down}` | Queue target with direction-specific delay |
| 4. Asymmetric ramp | kW/s | `ramp_rate_a_per_s.{up,down}` | Ramp toward active target at direction-specific rate |
| 5. Quantization snap | Amps | `quantization_step_a` | Round to nearest discrete step |
| 6. Noise injection | Amps | `noise_std_a` | Gaussian noise via Box-Muller (seeded PRNG) |

The simulator operates in the kW domain internally, converting A↔kW via EVSE voltage, but all physics parameters appear in the amp domain in `ev_models_data.json`, for direct correspondence with the ChargeX test data.

## Top-Off Derating Validation

The top-off derating function passed all validation tests:

- Below 80% SOC: Factor = 1.0 (no derating)
- At 80% SOC: Factor = 1.0 (boundary)
- At 100% SOC: Factor = minByMaxFactor (maximum derating)
- Monotonicity: Factor decreases linearly between 80-100% SOC
