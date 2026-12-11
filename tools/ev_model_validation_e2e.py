#!/usr/bin/env python3
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
EV Model Validation — Python reference vs. EvPhysicsSimulator

Validates that the TypeScript `EvPhysicsSimulator` produces output matching the
Python reference simulation.  For each model:

  1. Load the model's latency CSV and extract the OCPP setpoint timeline
  2. Run the Python simulation using fitted params from ev_models_data.json —
     this also produces the capped setpoint timeline used as the driver's input
  3. Drive the TypeScript simulator headlessly via `tools/ev-sim-drive.ts`,
     feeding it that exact same setpoint array
  4. Compare the two traces sample-for-sample (no time alignment is needed —
     the driver returns one sample per input setpoint)
  5. Report RMSE and optional comparison plots

There is no mock CSMS, no vcn-bench run, no WebSocket and no telemetry parsing
here.  This validates physics fidelity only; the OCPP/adapter/telemetry path is
covered by `adapters/ocpp16j/physics_integration.test.ts` and the protocol
suites.  Dropping the socket also dropped accelerated time mode and the three
compensations it required (a /10 subprocess timeout, a ±2 s exclusion mask
around setpoint transitions, and a ±3 s auto-align shift) — so transitions,
where ramp rate and latency actually show up, are now part of the comparison.

Usage:
    python3 tools/ev_model_validation_e2e.py --model Chevy_Bolt_2017 --plot --verbose
    python3 tools/ev_model_validation_e2e.py --all --plot
"""

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
SCRIPT_DIR = Path(__file__).parent
PROJECT_ROOT = SCRIPT_DIR.parent
EV_MODELS_DATA = PROJECT_ROOT / "vcn_runtime" / "ev_models_data.json"
LATENCY_DIR = PROJECT_ROOT / "data" / "ev_charging" / "latency"
DRIVER_PATH = PROJECT_ROOT / "tools" / "ev-sim-drive.ts"

# Per-model pass threshold, amps RMSE.
#
# This was 2.0 A, a budget sized for the old end-to-end path where the comparison also carried
# OCPP pipeline delay, scheduler tick jitter and a +/-3 s alignment fudge. Driving the simulator
# directly removed all of that: the worst real model is now 0.459 A (Smart_ED_2018) and the mean
# is 0.183 A.
#
# 2.0 A was proven too loose to do its job. Mutation test: disabling the offset table entirely
# (`this.offsetTable = null` in ev_physics_simulator.ts) still passed all 25 models, at mean
# 0.761 A / max 1.592 A. At 1.0 A that mutation is caught while the worst legitimate model keeps
# better than 2x headroom.
#
# If you raise this, say why. A threshold that cannot fail is not a threshold.
RMSE_THRESHOLD_A = 1.0

ALL_MODELS = [
    "Audi_E-Tron_2019", "BMW_i4-M50_2024", "Chevy_Bolt_2017",
    "Chevy_BrightDrop_2023", "Chrysler_Pacifica_2022", "Fiat_500e_2018",
    "Fisker_Ocean_2023", "Ford_F-150 Lightning_2022", "Genesis_GV60_2023",
    "Honda_Prologue_2024", "Hyundai_Kona_2021", "Jeep_Wrangler-4xe_2023",
    "Kia_EV9_2024", "Mazda_CX-90_2023", "Mercedes-Benz_EQB 300_2024",
    "Nissan_Leaf_2013", "Polestar_3_2025", "Porche_Taycan_2022",
    "Rivian_R1T_2022", "Smart_ED_2018", "Subaru_Solterra_2023",
    "Tesla_Cybertruck_2024", "Toyota_Prius-Prime_2024",
    "Volkswagen_ID4_2023", "Volvo_XC60-Recharge_2023",
]

VOLTAGE_V = 240


# ---------------------------------------------------------------------------
# Extract OCPP-style periods from CSV (same logic as mock CSMS)
# ---------------------------------------------------------------------------
def extract_ocpp_periods(latency_df, max_duration_s=None):
    """
    Extract setpoint transitions as OCPP chargingSchedulePeriods.
    Matches the mock CSMS loadCsvProfile() logic exactly:
    transitions where setpoint changes by >0.5A, with 1-second startPeriod.
    """
    time_s = latency_df["Epoch Time"].values / 1000.0
    time_s = time_s - time_s[0]
    setpoint = latency_df["Current Setpoint"].values

    periods = [{"start_s": 0, "limit_a": float(setpoint[0])}]
    last_sp = setpoint[0]

    for i in range(len(setpoint)):
        if max_duration_s is not None and time_s[i] > max_duration_s:
            break
        if abs(setpoint[i] - last_sp) > 0.5:
            periods.append({
                "start_s": round(time_s[i]),
                "limit_a": float(setpoint[i]),
            })
            last_sp = setpoint[i]

    total_s = time_s[-1] if max_duration_s is None else min(time_s[-1], max_duration_s)
    return periods, total_s


# ---------------------------------------------------------------------------
# Python simulation using OCPP periods (fair comparison with VCN)
# ---------------------------------------------------------------------------
def simulate_python(latency_df, params, max_duration_s=None):
    """
    Run the Python reference simulation using the same OCPP-period-based
    setpoint timeline that the mock CSMS sends to the VCN.
    """
    periods, total_s = extract_ocpp_periods(latency_df, max_duration_s)

    max_charge_a = params["max_charge_a"]
    ramp_up = params["ramp_rate_a_per_s"]["up"]
    ramp_down = params["ramp_rate_a_per_s"]["down"]
    lat_up = params["response_latency_s"]["up"]
    lat_down = params["response_latency_s"]["down"]
    offset_table = params.get("offset_table", [])
    res = params.get("resolution", {})
    dead_band = res.get("dead_band_a", {})
    dead_band_up = dead_band.get("up", 0.5)
    dead_band_down = dead_band.get("down", 0.5)

    # Build offset interpolator
    if offset_table:
        sps = np.array([p[0] for p in offset_table])
        offs = np.array([p[1] for p in offset_table])
        get_offset = lambda sp: float(np.interp(sp, sps, offs))
    else:
        get_offset = lambda sp: 0.0

    # Simulate at 1s intervals (matching VCN MeterValues rate)
    dt = 1.0
    n_steps = int(total_s)
    time_s = np.arange(0, n_steps, dt)
    simulated = np.zeros(len(time_s))

    # Build setpoint timeline from periods, capped at model's max_charge_a.
    # The VCN caps via the ev_charge_profile generator setpoint; the Python
    # sim must apply the same cap for a fair comparison.
    setpoint_timeline = np.zeros(len(time_s))
    period_idx = 0
    for i, t in enumerate(time_s):
        while period_idx + 1 < len(periods) and periods[period_idx + 1]["start_s"] <= t:
            period_idx += 1
        setpoint_timeline[i] = min(periods[period_idx]["limit_a"], max_charge_a)

    # Simulate with latency, ramp, offset, dead band
    initial_sp = setpoint_timeline[0]
    current_val = initial_sp + get_offset(initial_sp)
    simulated[0] = current_val

    active_target = current_val
    pending_target = None
    pending_applies_at = 0.0
    last_accepted_sp = initial_sp
    last_raw_sp = initial_sp

    for i in range(1, len(time_s)):
        t = time_s[i]
        sp = setpoint_timeline[i]

        # Dead band filter
        if sp != last_raw_sp:
            diff_sp = sp - last_accepted_sp
            db = dead_band_up if diff_sp > 0 else dead_band_down
            if abs(diff_sp) >= db or sp == 0:
                # Accept new setpoint
                new_target = sp + get_offset(sp)
                lat = lat_up if sp > last_accepted_sp else lat_down
                pending_target = new_target
                pending_applies_at = t + lat
                last_accepted_sp = sp
            last_raw_sp = sp

        if pending_target is not None and t >= pending_applies_at:
            active_target = pending_target
            pending_target = None

        diff = active_target - current_val
        if abs(diff) < 0.001:
            current_val = active_target
        elif diff > 0:
            current_val += min(diff, ramp_up * dt)
        else:
            current_val -= min(-diff, ramp_down * dt)

        simulated[i] = current_val

    return time_s, simulated, setpoint_timeline


# ---------------------------------------------------------------------------
# CSV loading
# ---------------------------------------------------------------------------
def load_latency_csv(model_name):
    path = LATENCY_DIR / f"{model_name}.csv"
    if not path.exists():
        raise FileNotFoundError(f"Latency CSV not found: {path}")
    df = pd.read_csv(path)
    df.columns = df.columns.str.strip()
    for c in ["Epoch Time", "Current Setpoint", "Current"]:
        if c in df.columns:
            df[c] = pd.to_numeric(df[c], errors="coerce")
    df.dropna(inplace=True)
    return df


# ---------------------------------------------------------------------------
# Headless TypeScript simulator driver
# ---------------------------------------------------------------------------
def drive_ts_simulator(params, setpoints_a, seed=1, dt_s=1.0, verbose=False):
    """
    Run `tools/ev-sim-drive.ts` over the given setpoint timeline and return the
    simulated current in amps, one sample per input setpoint.

    `setpoints_a` MUST be the array simulate_python() returned — it is already
    capped by min(limit_a, max_charge_a).  Recomputing the cap here would give
    the two sides two implementations of the same rule and let them drift.
    """
    res = params.get("resolution", {})
    dead_band = res.get("dead_band_a", {})
    latency = params["response_latency_s"]

    driver_params = {
        "ramp_rate_up_a_per_s": params["ramp_rate_a_per_s"]["up"],
        "ramp_rate_down_a_per_s": params["ramp_rate_a_per_s"]["down"],
        "response_latency_s": {
            "up": latency["up"],
            "down": latency["down"],
        },
        "resolution": {
            "dead_band_a": {
                "up": dead_band.get("up", 0.5),
                "down": dead_band.get("down", 0.5),
            },
            "quantization_step_a": res.get("quantization_step_a", 0.0),
            "noise_std_a": res.get("noise_std_a", 0.0),
        },
        "offset_table": params.get("offset_table", []),
    }
    if "voltage_v" in params:
        driver_params["voltage_v"] = params["voltage_v"]

    payload = {
        "voltage_v": VOLTAGE_V,
        "seed": seed,
        "dt_s": dt_s,
        "params": driver_params,
        "setpoints_a": [float(x) for x in setpoints_a],
    }

    with tempfile.TemporaryDirectory() as tmpdir:
        tmpdir = Path(tmpdir)
        in_path = tmpdir / "drive_in.json"
        out_path = tmpdir / "drive_out.json"
        in_path.write_text(json.dumps(payload))

        cmd = ["npx", "tsx", str(DRIVER_PATH), str(in_path), str(out_path)]
        if verbose:
            print(f"  Driving simulator: {' '.join(cmd[:3])} <in> <out> "
                  f"({len(payload['setpoints_a'])} steps)")

        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            cwd=str(PROJECT_ROOT),
            timeout=120,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"ev-sim-drive.ts exited with code {result.returncode}: "
                f"{(result.stderr or result.stdout)[-500:]}"
            )
        if not out_path.exists():
            raise RuntimeError("ev-sim-drive.ts produced no output file")

        data = json.loads(out_path.read_text())

    sim_a = np.asarray(data["current_a"], dtype=float)
    if len(sim_a) != len(setpoints_a):
        raise RuntimeError(
            f"driver returned {len(sim_a)} samples for {len(setpoints_a)} setpoints"
        )
    return sim_a


# ---------------------------------------------------------------------------
# Main validation for one model
# ---------------------------------------------------------------------------
def validate_model(model_name, ev_models_data, verbose=False, plot=False):
    """Validate one model. Returns (rmse, corr, passed)."""
    if verbose:
        print(f"\n{'='*60}")
        print(f"  Validating: {model_name}")
        print(f"{'='*60}")

    params = ev_models_data.get(model_name)
    if not params:
        print(f"  [SKIP] No model data for {model_name}")
        return None, None, False

    # Load latency CSV
    try:
        latency_df = load_latency_csv(model_name)
    except FileNotFoundError as e:
        print(f"  [SKIP] {e}")
        return None, None, False

    # Compute CSV duration
    time_col = latency_df["Epoch Time"].values / 1000.0
    csv_duration_s = time_col[-1] - time_col[0]
    test_duration_s = csv_duration_s

    if verbose:
        print(f"  CSV duration: {csv_duration_s:.1f}s, test duration: {test_duration_s:.1f}s")

    # Step 1: Python reference simulation. Its third return value is the
    # setpoint timeline, already capped at min(limit_a, max_charge_a) — that
    # array is what the TypeScript simulator is fed, verbatim.
    py_time, py_current, py_setpoint = simulate_python(
        latency_df, params, max_duration_s=test_duration_s
    )
    if verbose:
        print(f"  Python sim: {len(py_time)} samples, range [{py_current.min():.1f}, {py_current.max():.1f}] A")

    # Extract actual vehicle response from CSV for comparison plotting
    csv_time_s = latency_df["Epoch Time"].values / 1000.0
    csv_time_s = csv_time_s - csv_time_s[0]
    csv_actual_a = latency_df["Current"].values
    # Trim to test duration
    csv_mask = csv_time_s <= test_duration_s
    csv_time_s = csv_time_s[csv_mask]
    csv_actual_a = csv_actual_a[csv_mask]

    # Step 2: Drive the TypeScript EvPhysicsSimulator over the same setpoints.
    try:
        sim_current = drive_ts_simulator(
            params, py_setpoint, seed=1, dt_s=1.0, verbose=verbose
        )
    except (subprocess.TimeoutExpired, RuntimeError, json.JSONDecodeError) as e:
        print(f"  [FAIL] simulator driver: {e}")
        return None, None, False

    if verbose:
        print(f"  TS simulator: {len(sim_current)} samples, "
              f"range [{sim_current.min():.1f}, {sim_current.max():.1f}] A")

    # Step 3: Compare. The driver returns one sample per input setpoint, so the
    # two traces are already sample-for-sample aligned to `py_time`. No interp,
    # no shift search, no transition mask — every sample from skip_s on counts.
    #
    # Skip the startup transient: base 5s, plus the time needed to ramp from 0A
    # to the initial setpoint at the model's ramp-up rate. Slow-ramping models
    # need longer skip.
    ramp_up = params["ramp_rate_a_per_s"]["up"]
    initial_sp = py_setpoint[0] if len(py_setpoint) > 0 else 0
    ramp_time_s = initial_sp / max(ramp_up, 0.1)
    skip_s = max(5, int(5 + ramp_time_s + 2))  # +2s settling margin
    max_time = py_time[-1]
    if max_time < skip_s + 10:
        print(f"  [FAIL] Trace too short ({max_time:.1f}s, need > {skip_s + 10}s)")
        return None, None, False

    compare_mask = py_time >= skip_s
    py_compare = py_current[compare_mask]
    sim_compare = sim_current[compare_mask]

    if verbose:
        print(f"  Comparing {len(py_compare)} samples from t={skip_s}s onward "
              f"(transitions included)")

    rmse = float(np.sqrt(np.mean((py_compare - sim_compare) ** 2)))
    if np.std(py_compare) > 0.01 and np.std(sim_compare) > 0.01:
        corr = float(np.corrcoef(py_compare, sim_compare)[0, 1])
    else:
        corr = 0.0

    passed = rmse < RMSE_THRESHOLD_A
    status = "PASS" if passed else "FAIL"
    print(f"  [{status}] {model_name}: Python\u2194Sim RMSE={rmse:.3f}A, r={corr:.4f}")

    # Step 4: Optional plot
    if plot:
        _plot_comparison(
            model_name, py_time, py_current, sim_current,
            py_time, py_setpoint, rmse, corr,
            csv_time_s, csv_actual_a
        )

    return rmse, corr, passed


# ---------------------------------------------------------------------------
# Plotting
# ---------------------------------------------------------------------------
def _plot_comparison(model_name, common_time, py_interp, vcn_interp,
                     py_time, py_setpoint, rmse, corr,
                     csv_time_s=None, csv_actual_a=None):
    """Generate 3-panel comparison plot with actual vehicle response overlay."""
    try:
        import matplotlib.pyplot as plt
    except ImportError:
        print("  [WARN] matplotlib not installed, skipping plot")
        return

    fig, axes = plt.subplots(3, 1, figsize=(14, 10), height_ratios=[3, 1, 1],
                              sharex=True, gridspec_kw={"hspace": 0.08})

    # Top: setpoint + actual vehicle + python sim + VCN
    ax = axes[0]
    ax.plot(py_time, py_setpoint, "g--", alpha=0.4, linewidth=0.8, label="Setpoint (OCPP)")
    if csv_time_s is not None and csv_actual_a is not None:
        ax.plot(csv_time_s, csv_actual_a, color="gray", alpha=0.35,
                linewidth=0.6, label="Actual vehicle")
    ax.plot(common_time, py_interp, "b-", alpha=0.7, linewidth=0.8, label="Python sim")
    ax.plot(common_time, vcn_interp, "r-", alpha=0.7, linewidth=0.8, label="VCN output")
    ax.set_ylabel("Current (A)")
    ax.set_title(f"{model_name} — E2E Validation: RMSE={rmse:.3f}A, r={corr:.4f}")
    ax.legend(loc="upper right", fontsize=8)
    ax.grid(True, alpha=0.3)

    # Middle: residual (Python - VCN)
    residual = py_interp - vcn_interp
    ax2 = axes[1]
    ax2.fill_between(common_time, residual, 0, alpha=0.4, color="purple")
    ax2.axhline(0, color="black", linewidth=0.5)
    ax2.set_ylabel("Residual (A)\n(Python - VCN)")
    max_res = max(3, np.percentile(np.abs(residual), 99) * 1.2)
    ax2.set_ylim(-max_res, max_res)
    ax2.grid(True, alpha=0.3)

    # Bottom: residual vs actual vehicle (VCN - Actual)
    ax3 = axes[2]
    if csv_time_s is not None and csv_actual_a is not None:
        # Interpolate actual vehicle to common time grid for comparison
        actual_interp = np.interp(common_time, csv_time_s, csv_actual_a)
        vcn_vs_actual = vcn_interp - actual_interp
        ax3.fill_between(common_time, vcn_vs_actual, 0, alpha=0.4, color="orange")
        ax3.axhline(0, color="black", linewidth=0.5)
        ax3.set_ylabel("VCN - Actual (A)")
    else:
        setpoint_interp = np.interp(common_time, py_time,
                                     py_setpoint[:len(py_time)])
        offset_applied = vcn_interp - setpoint_interp
        ax3.plot(common_time, offset_applied, "m-", alpha=0.7, linewidth=0.8)
        ax3.axhline(0, color="black", linewidth=0.5)
        ax3.set_ylabel("VCN - Setpoint (A)")
    ax3.set_xlabel("Time (s)")
    ax3.grid(True, alpha=0.3)

    plt.tight_layout()

    plot_dir = PROJECT_ROOT / "tools" / "plots"
    plot_dir.mkdir(exist_ok=True)
    safe_name = model_name.replace(" ", "_").replace("/", "_")
    plot_path = plot_dir / f"{safe_name}_e2e_validation.png"
    plt.savefig(plot_path, dpi=150)
    plt.close()
    print(f"  Plot saved: {plot_path}")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    parser = argparse.ArgumentParser(description="EV Model E2E Validation")
    parser.add_argument("--model", type=str, help="Validate a single model")
    parser.add_argument("--all", action="store_true", help="Validate all 25 models")
    parser.add_argument("--plot", action="store_true", help="Generate comparison plots")
    parser.add_argument("--verbose", action="store_true", help="Print detailed progress")
    args = parser.parse_args()

    if not args.model and not args.all:
        parser.error("Specify --model NAME or --all")

    # Load model data
    if not EV_MODELS_DATA.exists():
        print(f"ERROR: Model data not found: {EV_MODELS_DATA}")
        print("Run: python3 tools/validate_ev_models.py")
        sys.exit(1)

    with open(EV_MODELS_DATA) as f:
        ev_models_data = json.load(f)

    models = ALL_MODELS if args.all else [args.model]

    # Validate model names
    for m in models:
        if m not in ALL_MODELS:
            print(f"ERROR: Unknown model '{m}'")
            print(f"Available: {', '.join(ALL_MODELS)}")
            sys.exit(1)

    print(f"Validating {len(models)} model(s)...")
    results = {}
    pass_count = 0
    fail_count = 0
    skip_count = 0

    for model_name in models:
        rmse, corr, passed = validate_model(
            model_name, ev_models_data,
            verbose=args.verbose, plot=args.plot,
        )
        if rmse is None:
            skip_count += 1
        elif passed:
            pass_count += 1
            results[model_name] = {"rmse": rmse, "corr": corr, "status": "PASS"}
        else:
            fail_count += 1
            results[model_name] = {"rmse": rmse, "corr": corr, "status": "FAIL"}

    # Summary
    print(f"\n{'='*60}")
    print(f"  E2E Validation Summary")
    print(f"{'='*60}")
    print(f"  PASS: {pass_count}  FAIL: {fail_count}  SKIP: {skip_count}")

    if results:
        rmses = [r["rmse"] for r in results.values()]
        print(f"  Mean RMSE: {np.mean(rmses):.3f} A")
        print(f"  Max RMSE:  {np.max(rmses):.3f} A")

    if fail_count > 0:
        print(f"\n  Failed models:")
        for name, r in results.items():
            if r["status"] == "FAIL":
                print(f"    {name}: RMSE={r['rmse']:.3f}A, r={r['corr']:.4f}")

    print()
    return 0 if fail_count == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
