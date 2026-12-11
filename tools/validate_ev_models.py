#!/usr/bin/env python3
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
EV Model Parameter Fitting & Validation

High-fidelity 4-pass pipeline that fits EV model parameters against real
charging CSVs:
  Pass 1 -- Baseline ramp rates (99th percentile slopes)
  Pass 2 -- Response latency (median setpoint transition delay)
  Pass 2b -- Setpoint-dependent offset table (from precision + latency CSVs)
  Pass 3 -- Independent up/down scale factor optimization (2D grid search)

Reads CSVs from data/ev_charging/{latency,resolution,precision}/ and writes
fitted parameters to vcn_runtime/ev_models_data.json.

Usage:
    python3 tools/validate_ev_models.py [--model NAME] [--plot] [--verbose] [--dry-run]
"""

import argparse
import json
import sys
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
RESOLUTION_DIR = PROJECT_ROOT / "data" / "ev_charging" / "resolution"
PRECISION_DIR = PROJECT_ROOT / "data" / "ev_charging" / "precision"

# ---------------------------------------------------------------------------
# All 25 canonical model keys (= CSV filename stems)
# ---------------------------------------------------------------------------
ALL_MODELS = [
    "Audi_E-Tron_2019",
    "BMW_i4-M50_2024",
    "Chevy_Bolt_2017",
    "Chevy_BrightDrop_2023",
    "Chrysler_Pacifica_2022",
    "Fiat_500e_2018",
    "Fisker_Ocean_2023",
    "Ford_F-150 Lightning_2022",
    "Genesis_GV60_2023",
    "Honda_Prologue_2024",
    "Hyundai_Kona_2021",
    "Jeep_Wrangler-4xe_2023",
    "Kia_EV9_2024",
    "Mazda_CX-90_2023",
    "Mercedes-Benz_EQB 300_2024",
    "Nissan_Leaf_2013",
    "Polestar_3_2025",
    "Porche_Taycan_2022",
    "Rivian_R1T_2022",
    "Smart_ED_2018",
    "Subaru_Solterra_2023",
    "Tesla_Cybertruck_2024",
    "Toyota_Prius-Prime_2024",
    "Volkswagen_ID4_2023",
    "Volvo_XC60-Recharge_2023",
]

# CSV columns we use
COLUMNS = ["Epoch Time", "Current Setpoint", "Current"]


# ---------------------------------------------------------------------------
# CSV loading
# ---------------------------------------------------------------------------
def load_csv(csv_path: Path) -> pd.DataFrame:
    """Load a charging CSV, returning relevant columns with clean numeric data."""
    df = pd.read_csv(csv_path)
    df.columns = df.columns.str.strip()
    cols = [c for c in COLUMNS if c in df.columns]
    df = df[cols].copy()
    for c in cols:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df.dropna(inplace=True)
    return df


def load_latency_csv(model_name: str) -> pd.DataFrame:
    path = LATENCY_DIR / f"{model_name}.csv"
    if not path.exists():
        raise FileNotFoundError(f"Latency CSV not found: {path}")
    return load_csv(path)


def load_resolution_csv(model_name: str) -> pd.DataFrame:
    path = RESOLUTION_DIR / f"{model_name}.csv"
    if not path.exists():
        raise FileNotFoundError(f"Resolution CSV not found: {path}")
    return load_csv(path)


def load_precision_csv(model_name: str) -> pd.DataFrame:
    path = PRECISION_DIR / f"{model_name}.csv"
    if not path.exists():
        raise FileNotFoundError(f"Precision CSV not found: {path}")
    return load_csv(path)


# ---------------------------------------------------------------------------
# Pass 1: Baseline ramp rates
# ---------------------------------------------------------------------------
def compute_ramp_rates(df: pd.DataFrame) -> dict:
    """
    Compute 99th-percentile ramp rates from consecutive current differences.
    Ports build_ev_data.js computeRampRates() logic.
    """
    time_s = df["Epoch Time"].values / 1000.0
    current = df["Current"].values

    dt = np.diff(time_s)
    di = np.diff(current)

    valid = dt > 0
    dt = dt[valid]
    di = di[valid]

    slopes = di / dt

    # Filter out noise: |slope| > 0.1 A/s
    significant = np.abs(slopes) > 0.1
    slopes = slopes[significant]

    if len(slopes) == 0:
        return {"up": 1.0, "down": 1.0}

    slopes_sorted = np.sort(slopes)
    up = float(np.percentile(slopes_sorted, 99))
    down = float(-np.percentile(slopes_sorted, 1))

    up = max(up, 0.1)
    down = max(down, 0.1)

    return {"up": round(up, 2), "down": round(down, 2)}


# ---------------------------------------------------------------------------
# Max current
# ---------------------------------------------------------------------------
def compute_max_current(latency_df: pd.DataFrame, resolution_df: pd.DataFrame) -> float:
    max_lat = latency_df["Current"].max() if "Current" in latency_df.columns else 0
    max_res = resolution_df["Current"].max() if "Current" in resolution_df.columns else 0
    return round(max(max_lat, max_res), 3)


# ---------------------------------------------------------------------------
# Pass 2: Response latency
# ---------------------------------------------------------------------------
def detect_setpoint_transitions(df: pd.DataFrame) -> list:
    """Find indices where Current Setpoint changes by more than 1A."""
    setpoint = df["Current Setpoint"].values
    transitions = []
    for i in range(1, len(setpoint)):
        step = setpoint[i] - setpoint[i - 1]
        if abs(step) > 1.0:
            transitions.append((i, setpoint[i - 1], setpoint[i]))
    return transitions


def measure_response_latency(df: pd.DataFrame) -> dict:
    """
    Measure direction-dependent response latency.

    Computes median time until Current moves by 5% of step size after each
    setpoint transition, split by direction (up vs down). This captures EVs
    like the Smart ED and BMW i4 that have 4-5x asymmetric latency.

    Returns dict: {"up": float, "down": float}
    Both bounded to [0.1, 5.0], default 1.0.
    """
    transitions = detect_setpoint_transitions(df)
    if not transitions:
        return {"up": 1.0, "down": 1.0}

    time_s = df["Epoch Time"].values / 1000.0
    current = df["Current"].values

    up_latencies = []
    down_latencies = []
    for idx, old_sp, new_sp in transitions:
        step_size = abs(new_sp - old_sp)
        threshold = step_size * 0.05
        if threshold < 0.01:
            continue

        t0 = time_s[idx]
        current_at_transition = current[idx - 1] if idx > 0 else current[idx]

        for j in range(idx, min(idx + 5000, len(current))):
            if abs(current[j] - current_at_transition) >= threshold:
                latency = time_s[j] - t0
                if 0.0 < latency < 10.0:
                    if new_sp > old_sp:
                        up_latencies.append(latency)
                    else:
                        down_latencies.append(latency)
                break

    def _bounded_median(vals, default=1.0):
        if not vals:
            return default
        return round(max(0.1, min(5.0, float(np.median(vals)))), 4)

    return {
        "up": _bounded_median(up_latencies),
        "down": _bounded_median(down_latencies),
    }


# ---------------------------------------------------------------------------
# Pass 2b: Setpoint-dependent offset table (precision)
# ---------------------------------------------------------------------------
def _extract_steady_state_segments(df: pd.DataFrame, min_rows: int = 50,
                                   skip_rows: int = 20, max_std: float = 3.0,
                                   max_offset_frac: float = 0.5) -> list:
    """
    Extract steady-state segments from a CSV.
    Returns list of (setpoint, mean_current, offset, std, n_rows).

    Rejects segments where the offset exceeds max_offset_frac of the setpoint,
    which indicates the EV has stopped tracking (e.g., SOC full, charger shutdown)
    rather than exhibiting a genuine steady-state bias.
    """
    setpoint = df["Current Setpoint"].values
    current = df["Current"].values
    segments = []

    def _accept_segment(seg, sp_val):
        if len(seg) <= 10 or np.std(seg) >= max_std:
            return None
        mean_val = float(np.mean(seg))
        offset = mean_val - sp_val
        # Reject segments where offset > 50% of setpoint (EV stopped tracking)
        if sp_val > 1.0 and abs(offset) > max_offset_frac * abs(sp_val):
            return None
        return (sp_val, mean_val, offset, float(np.std(seg)), len(seg))

    start = 0
    for i in range(1, len(setpoint)):
        if abs(setpoint[i] - setpoint[start]) > 0.01:
            if i - start > min_rows:
                seg = current[start + skip_rows : i]
                result = _accept_segment(seg, float(setpoint[start]))
                if result:
                    segments.append(result)
            start = i
    # Last segment
    if len(setpoint) - start > min_rows:
        seg = current[start + skip_rows :]
        result = _accept_segment(seg, float(setpoint[start]))
        if result:
            segments.append(result)
    return segments


def build_offset_table(latency_df: pd.DataFrame, precision_df: pd.DataFrame) -> list:
    """
    Build a setpoint-dependent offset table from both precision and latency CSVs.
    Precision CSV is the primary source (more setpoint levels, cleaner holds).
    Latency CSV supplements where precision is sparse.

    Returns sorted list of [setpoint, offset] pairs for piecewise linear
    interpolation. Returns empty list if insufficient data.
    """
    # Extract from both CSVs
    prec_segs = _extract_steady_state_segments(precision_df, min_rows=40, skip_rows=15)
    lat_segs = _extract_steady_state_segments(latency_df, min_rows=80, skip_rows=30)

    # Group by rounded setpoint (0.5A bins) -- precision data weighted higher
    # because it has longer holds and more setpoint levels
    bins = {}
    for sp, _, offset, std, n in prec_segs:
        key = round(sp * 2) / 2  # 0.5A bins
        bins.setdefault(key, []).append((offset, n, std))
    for sp, _, offset, std, n in lat_segs:
        key = round(sp * 2) / 2
        bins.setdefault(key, []).append((offset, n, std))

    if len(bins) < 2:
        return []

    # Compute weighted mean offset per bin (weight by sample count, penalize high std)
    table = []
    for sp_bin in sorted(bins.keys()):
        entries = bins[sp_bin]
        weights = [n / (1.0 + std) for _, n, std in entries]
        total_w = sum(weights)
        if total_w > 0:
            avg_offset = sum(o * w for (o, _, _), w in zip(entries, weights)) / total_w
            table.append([round(sp_bin, 1), round(avg_offset, 3)])

    return table


# ---------------------------------------------------------------------------
# Resolution parameter extraction
# ---------------------------------------------------------------------------
def extract_resolution_params(
    model_name: str,
    resolution_df: pd.DataFrame,
    precision_df: pd.DataFrame,
) -> dict:
    """
    Extract resolution-related parameters from resolution and precision CSVs.

    Returns dict with:
      - dead_band_a: {"up": float, "down": float}  -- minimum setpoint change
            that produces an observable current response
      - quantization_step_a: float -- minimum discrete current level
      - noise_std_a: float -- pooled steady-state noise standard deviation
    """

    # --- 1. Dead band (from resolution CSV) --------------------------------
    # Detect small setpoint transitions (>0.5A steps instead of >1A)
    setpoint = resolution_df["Current Setpoint"].values
    current = resolution_df["Current"].values
    time_s = resolution_df["Epoch Time"].values / 1000.0

    small_transitions = []
    for i in range(1, len(setpoint)):
        step = setpoint[i] - setpoint[i - 1]
        if abs(step) > 0.5:
            small_transitions.append((i, setpoint[i - 1], setpoint[i], step))

    # Compute noise floor from steady-state segments in the resolution CSV
    res_segments = _extract_steady_state_segments(resolution_df, min_rows=20, skip_rows=10)
    if res_segments:
        noise_floor = 2.0 * float(np.mean([std for _, _, _, std, _ in res_segments]))
    else:
        noise_floor = 0.5  # conservative default

    # For each transition, check whether the current responded
    up_step_responses = {}   # step_size -> [True/False, ...]
    down_step_responses = {}

    for idx, old_sp, new_sp, step in small_transitions:
        step_size = round(abs(step), 2)
        current_before = current[idx - 1] if idx > 0 else current[idx]

        # Look ahead up to 2000 samples for a response
        responded = False
        for j in range(idx, min(idx + 2000, len(current))):
            if abs(current[j] - current_before) > noise_floor:
                responded = True
                break

        if step > 0:
            up_step_responses.setdefault(step_size, []).append(responded)
        else:
            down_step_responses.setdefault(step_size, []).append(responded)

    def _find_dead_band(step_responses, default=0.5):
        """Find smallest step size with >50% response rate."""
        if not step_responses:
            return default
        for sz in sorted(step_responses.keys()):
            attempts = step_responses[sz]
            if len(attempts) >= 1 and sum(attempts) / len(attempts) > 0.5:
                return sz
        return default

    dead_band_up = _find_dead_band(up_step_responses, default=0.5)
    dead_band_down = _find_dead_band(down_step_responses, default=0.5)

    # --- 2. Quantization step (from resolution CSV) ------------------------
    res_segs = _extract_steady_state_segments(resolution_df, min_rows=20, skip_rows=10)
    quantization_step = 0.1  # default

    if len(res_segs) >= 2:
        unique_means = sorted(set(round(mean_c, 3) for _, mean_c, _, _, _ in res_segs))
        if len(unique_means) >= 2:
            diffs = np.diff(unique_means)
            # Filter noise: keep diffs >= 0.05A
            nontrivial = diffs[diffs >= 0.05]
            if len(nontrivial) > 0:
                quantization_step = float(np.median(nontrivial))

    # --- 3. Noise std (from precision CSV) ---------------------------------
    prec_segs = _extract_steady_state_segments(precision_df, min_rows=40, skip_rows=15)
    noise_std = 0.2  # default

    if prec_segs:
        total_weight = 0.0
        weighted_var_sum = 0.0
        for _, _, _, std, n in prec_segs:
            weight = n
            weighted_var_sum += (std ** 2) * weight
            total_weight += weight
        if total_weight > 0:
            noise_std = float(np.sqrt(weighted_var_sum / total_weight))

    return {
        "dead_band_a": {
            "up": round(dead_band_up, 2),
            "down": round(dead_band_down, 2),
        },
        "quantization_step_a": round(quantization_step, 4),
        "noise_std_a": round(noise_std, 4),
    }


def interpolate_offset(offset_table: list, setpoint: float) -> float:
    """
    Piecewise linear interpolation of offset at a given setpoint.
    Clamps to boundary values outside the table range.
    """
    if not offset_table:
        return 0.0
    if len(offset_table) == 1:
        return offset_table[0][1]

    # Below table range
    if setpoint <= offset_table[0][0]:
        return offset_table[0][1]
    # Above table range
    if setpoint >= offset_table[-1][0]:
        return offset_table[-1][1]

    # Find bracketing entries
    for i in range(len(offset_table) - 1):
        sp_lo, off_lo = offset_table[i]
        sp_hi, off_hi = offset_table[i + 1]
        if sp_lo <= setpoint <= sp_hi:
            if sp_hi == sp_lo:
                return off_lo
            t = (setpoint - sp_lo) / (sp_hi - sp_lo)
            return off_lo + t * (off_hi - off_lo)

    return offset_table[-1][1]


# Vectorized version for simulation performance
def _build_offset_interpolator(offset_table: list):
    """Return a function that vectorizes offset interpolation."""
    if not offset_table:
        return lambda sp: 0.0
    sps = np.array([p[0] for p in offset_table])
    offs = np.array([p[1] for p in offset_table])
    def interp(setpoint_val):
        return float(np.interp(setpoint_val, sps, offs))
    return interp


# ---------------------------------------------------------------------------
# Pass 3: Scale factor optimization (simulation)
# ---------------------------------------------------------------------------
def simulate_model_response(
    df: pd.DataFrame,
    ramp_up: float,
    ramp_down: float,
    latency_up_s: float,
    latency_down_s: float,
    offset_table: list = None,
) -> np.ndarray:
    """
    Simulate model response to actual setpoint sequence.

    Applies direction-dependent latency + asymmetric ramp rates +
    per-setpoint offset interpolation. The latency is chosen based on
    whether the new setpoint is above or below the previous one.
    """
    time_s = df["Epoch Time"].values / 1000.0
    setpoint = df["Current Setpoint"].values
    n = len(time_s)

    get_offset = _build_offset_interpolator(offset_table or [])

    simulated = np.zeros(n)
    initial_sp = setpoint[0] if n > 0 else 0.0
    current_val = initial_sp + get_offset(initial_sp)
    simulated[0] = current_val

    active_target = current_val
    pending_target = None
    pending_applies_at = 0.0
    last_setpoint = initial_sp

    for i in range(1, n):
        dt = time_s[i] - time_s[i - 1]
        if dt <= 0:
            simulated[i] = current_val
            continue

        # Detect setpoint change -> queue pending target with direction-dependent latency
        if setpoint[i] != last_setpoint:
            sp = setpoint[i]
            new_target = sp + get_offset(sp)
            # Pick latency based on whether we're going up or down
            lat = latency_up_s if sp > last_setpoint else latency_down_s
            pending_target = new_target
            pending_applies_at = time_s[i] + lat
            last_setpoint = sp

        # Check if pending target should become active
        if pending_target is not None and time_s[i] >= pending_applies_at:
            active_target = pending_target
            pending_target = None

        # Asymmetric ramp toward active target
        diff = active_target - current_val
        if abs(diff) < 0.001:
            current_val = active_target
        elif diff > 0:
            max_change = ramp_up * dt
            current_val += min(diff, max_change)
        else:
            max_change = ramp_down * dt
            current_val -= min(-diff, max_change)

        simulated[i] = current_val

    return simulated


def _compute_rmse_corr(actual: np.ndarray, sim: np.ndarray) -> tuple:
    """Compute RMSE and Pearson correlation between actual and simulated."""
    rmse = float(np.sqrt(np.mean((actual - sim) ** 2)))
    if np.std(actual) > 0.01 and np.std(sim) > 0.01:
        corr = float(np.corrcoef(actual, sim)[0, 1])
    else:
        corr = 0.0
    return rmse, corr


def optimize_scale_factors(
    df: pd.DataFrame,
    base_up: float,
    base_down: float,
    latency_up_s: float,
    latency_down_s: float,
    offset_table: list = None,
) -> dict:
    """
    Two-phase optimization of independent up/down scale factors.

    Phase 1: Coarse 2D grid (0.1 steps) over all 100 combinations.
    Phase 2: Fine grid (0.02 steps) around the coarse optimum (±0.1).

    Returns dict with best scale factors, RMSE, and correlation.
    """
    actual = df["Current"].values
    best = {"scale_up": 0.2, "scale_down": 0.2, "rmse": float("inf"), "corr": 0.0}

    # Phase 1: Coarse grid 0.1 to 1.0, step 0.1 (10x10 = 100 evals)
    for su_int in range(1, 11):
        for sd_int in range(1, 11):
            su = su_int / 10.0
            sd = sd_int / 10.0
            sim = simulate_model_response(
                df, base_up * su, base_down * sd,
                latency_up_s, latency_down_s, offset_table
            )
            rmse, corr = _compute_rmse_corr(actual, sim)
            if rmse < best["rmse"]:
                best = {"scale_up": su, "scale_down": sd, "rmse": rmse, "corr": corr}

    # Phase 2: Fine grid around best, ±0.1 at 0.02 steps (11x11 = 121 evals)
    center_up = best["scale_up"]
    center_down = best["scale_down"]
    for su_tick in range(-5, 6):
        su = center_up + su_tick * 0.02
        if su < 0.02 or su > 1.5:
            continue
        for sd_tick in range(-5, 6):
            sd = center_down + sd_tick * 0.02
            if sd < 0.02 or sd > 1.5:
                continue
            sim = simulate_model_response(
                df, base_up * su, base_down * sd,
                latency_up_s, latency_down_s, offset_table
            )
            rmse, corr = _compute_rmse_corr(actual, sim)
            if rmse < best["rmse"]:
                best = {"scale_up": round(su, 2), "scale_down": round(sd, 2),
                        "rmse": rmse, "corr": corr}

    return best


# ---------------------------------------------------------------------------
# Full fitting pipeline for one model
# ---------------------------------------------------------------------------
def fit_model(model_name: str, verbose: bool = False) -> dict:
    """Run 4-pass fitting for a single model. Returns parameter dict."""
    if verbose:
        print(f"\n{'='*60}")
        print(f"  Fitting: {model_name}")
        print(f"{'='*60}")

    # Load CSVs
    latency_df = load_latency_csv(model_name)
    resolution_df = load_resolution_csv(model_name)
    precision_df = load_precision_csv(model_name)

    if verbose:
        print(f"  Latency CSV: {len(latency_df)} rows")
        print(f"  Resolution CSV: {len(resolution_df)} rows")
        print(f"  Precision CSV: {len(precision_df)} rows")

    # Max current
    max_charge_a = compute_max_current(latency_df, resolution_df)
    if verbose:
        print(f"  max_charge_a: {max_charge_a} A")

    # Pass 1: Baseline ramp rates
    ramp = compute_ramp_rates(latency_df)
    if verbose:
        print(f"  Pass 1 -- Ramp rates: up={ramp['up']} A/s, down={ramp['down']} A/s")

    # Pass 2: Direction-dependent response latency
    latency = measure_response_latency(latency_df)
    lat_up = latency["up"]
    lat_down = latency["down"]
    if verbose:
        ratio = lat_up / lat_down if lat_down > 0 else 0
        print(f"  Pass 2 -- Response latency: up={lat_up}s, down={lat_down}s (ratio={ratio:.1f}x)")

    # Pass 2b: Per-setpoint offset table from precision + latency
    offset_table = build_offset_table(latency_df, precision_df)
    if verbose:
        if offset_table:
            offsets_only = [o for _, o in offset_table]
            print(f"  Pass 2b -- Offset table: {len(offset_table)} points, "
                  f"range [{min(offsets_only):+.3f}, {max(offsets_only):+.3f}] A")
        else:
            print(f"  Pass 2b -- Offset table: no steady-state data found")

    # Resolution parameter extraction
    resolution_params = extract_resolution_params(model_name, resolution_df, precision_df)
    if verbose:
        db = resolution_params["dead_band_a"]
        print(f"  Resolution -- Dead band: up={db['up']}A, down={db['down']}A")
        print(f"  Resolution -- Quantization step: {resolution_params['quantization_step_a']}A")
        print(f"  Resolution -- Noise std: {resolution_params['noise_std_a']}A")

    # Basic RMSE (unscaled ramp rates, with offset)
    basic_sim = simulate_model_response(
        latency_df, ramp["up"], ramp["down"], lat_up, lat_down, offset_table
    )
    basic_rmse = float(np.sqrt(np.mean((latency_df["Current"].values - basic_sim) ** 2)))
    if verbose:
        print(f"  Basic RMSE (unscaled): {basic_rmse:.4f} A")

    # Pass 3: Optimize independent up/down scale factors
    opt = optimize_scale_factors(
        latency_df, ramp["up"], ramp["down"], lat_up, lat_down, offset_table
    )
    if verbose:
        print(f"  Pass 3 -- Scale up={opt['scale_up']}, down={opt['scale_down']}")
        print(f"  Optimized RMSE: {opt['rmse']:.4f} A")
        print(f"  Optimized correlation: {opt['corr']:.4f}")

    scaled_up = round(ramp["up"] * opt["scale_up"], 2)
    scaled_down = round(ramp["down"] * opt["scale_down"], 2)

    # Compute mean offset for backward compat
    mean_offset = 0.0
    if offset_table:
        mean_offset = round(float(np.mean([o for _, o in offset_table])), 3)

    result = {
        "max_charge_a": max_charge_a,
        "ramp_rate_a_per_s": {"up": scaled_up, "down": scaled_down},
        "response_latency_s": {"up": lat_up, "down": lat_down},
        "steady_state_offset_a": mean_offset,
        "offset_table": offset_table,
        "resolution": resolution_params,
        "_validation": {
            "original_ramp_up": ramp["up"],
            "original_ramp_down": ramp["down"],
            "scale_factor_up": opt["scale_up"],
            "scale_factor_down": opt["scale_down"],
            "basic_rmse_a": round(basic_rmse, 4),
            "optimized_rmse_a": round(opt["rmse"], 4),
            "optimized_correlation": round(opt["corr"], 4),
            "offset_table_points": len(offset_table),
            "latency_ratio": round(lat_up / lat_down, 2) if lat_down > 0 else 0,
            "dead_band_up_a": resolution_params["dead_band_a"]["up"],
            "dead_band_down_a": resolution_params["dead_band_a"]["down"],
            "quantization_step_a": resolution_params["quantization_step_a"],
            "noise_std_a": resolution_params["noise_std_a"],
        },
    }

    return result


# ---------------------------------------------------------------------------
# Plotting (optional)
# ---------------------------------------------------------------------------
def plot_model(model_name: str, params: dict):
    """Generate matplotlib plot comparing simulated vs actual current."""
    try:
        import matplotlib.pyplot as plt
    except ImportError:
        print("  [WARN] matplotlib not installed, skipping plot")
        return

    df = load_latency_csv(model_name)
    time_s = (df["Epoch Time"].values - df["Epoch Time"].values[0]) / 1000.0
    actual = df["Current"].values
    setpoint = df["Current Setpoint"].values

    ramp_up = params["ramp_rate_a_per_s"]["up"]
    ramp_down = params["ramp_rate_a_per_s"]["down"]
    latency = params["response_latency_s"]
    lat_up = latency["up"] if isinstance(latency, dict) else latency
    lat_down = latency["down"] if isinstance(latency, dict) else latency
    offset_table = params.get("offset_table", [])
    simulated = simulate_model_response(df, ramp_up, ramp_down, lat_up, lat_down, offset_table)

    rmse = params["_validation"]["optimized_rmse_a"]
    corr = params["_validation"]["optimized_correlation"]
    n_offsets = params["_validation"].get("offset_table_points", 0)

    fig, axes = plt.subplots(2, 1, figsize=(14, 8), height_ratios=[3, 1],
                              sharex=True, gridspec_kw={"hspace": 0.08})

    # Top: current traces
    ax = axes[0]
    ax.plot(time_s, setpoint, "g--", alpha=0.5, linewidth=0.8, label="Setpoint")
    ax.plot(time_s, actual, "b-", alpha=0.7, linewidth=0.8, label="Actual")
    ax.plot(time_s, simulated, "r-", alpha=0.7, linewidth=0.8, label="Simulated")
    ax.set_ylabel("Current (A)")
    su = params["_validation"]["scale_factor_up"]
    sd = params["_validation"]["scale_factor_down"]
    lat_ratio = params["_validation"].get("latency_ratio", 1.0)
    ax.set_title(f"{model_name} — RMSE={rmse:.2f}A, r={corr:.3f}, "
                 f"scale=[{su}/{sd}], lat={lat_up:.2f}/{lat_down:.2f}s, offsets={n_offsets}pts")
    ax.legend(loc="upper right")
    ax.grid(True, alpha=0.3)

    # Bottom: residual
    residual = actual - simulated
    ax2 = axes[1]
    ax2.fill_between(time_s, residual, 0, alpha=0.4, color="purple")
    ax2.axhline(0, color="black", linewidth=0.5)
    ax2.set_xlabel("Time (s)")
    ax2.set_ylabel("Residual (A)")
    ax2.set_ylim(-max(5, np.percentile(np.abs(residual), 99) * 1.2),
                  max(5, np.percentile(np.abs(residual), 99) * 1.2))
    ax2.grid(True, alpha=0.3)

    plt.tight_layout()

    plot_dir = PROJECT_ROOT / "tools" / "plots"
    plot_dir.mkdir(exist_ok=True)
    safe_name = model_name.replace(" ", "_").replace("/", "_")
    plt.savefig(plot_dir / f"{safe_name}_fit.png", dpi=150)
    plt.close()
    print(f"  Plot saved: tools/plots/{safe_name}_fit.png")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    parser = argparse.ArgumentParser(description="EV Model Parameter Fitting")
    parser.add_argument("--model", type=str, help="Fit a single model (canonical name)")
    parser.add_argument("--plot", action="store_true", help="Generate matplotlib plots")
    parser.add_argument("--verbose", action="store_true", help="Print detailed progress")
    parser.add_argument("--dry-run", action="store_true", help="Don't write output JSON")
    args = parser.parse_args()

    models = [args.model] if args.model else ALL_MODELS

    for m in models:
        if m not in ALL_MODELS:
            print(f"ERROR: Unknown model '{m}'")
            print(f"Available models:\n  " + "\n  ".join(ALL_MODELS))
            sys.exit(1)

    # Load existing data if fitting a single model (preserve other entries)
    if args.model and EV_MODELS_DATA.exists():
        with open(EV_MODELS_DATA) as f:
            results = json.load(f)
    else:
        results = {}

    print(f"Fitting {len(models)} model(s)...")
    failures = []

    for model_name in models:
        try:
            params = fit_model(model_name, verbose=args.verbose)
            results[model_name] = params

            v = params["_validation"]
            rmse = v["optimized_rmse_a"]
            corr = v["optimized_correlation"]
            status = "OK" if rmse < 15 and corr > 0.7 else "WARN"
            print(f"  [{status}] {model_name}: RMSE={rmse:.2f}A, r={corr:.3f}, "
                  f"scale=[{v['scale_factor_up']}/{v['scale_factor_down']}], "
                  f"offsets={v['offset_table_points']}pts")

            if args.plot:
                plot_model(model_name, params)

        except Exception as e:
            print(f"  [FAIL] {model_name}: {e}")
            import traceback; traceback.print_exc()
            failures.append(model_name)

    # Summary
    print(f"\n{'='*60}")
    print(f"  Results: {len(models) - len(failures)}/{len(models)} succeeded")
    if failures:
        print(f"  Failures: {', '.join(failures)}")

    sorted_results = dict(sorted(results.items()))

    if not args.dry_run:
        with open(EV_MODELS_DATA, "w") as f:
            json.dump(sorted_results, f, indent=2)
            f.write("\n")
        print(f"  Written: {EV_MODELS_DATA}")
    else:
        print("  [DRY RUN] Not writing output")

    # Quality summary
    warn_count = 0
    total_rmse = 0
    for name, p in sorted_results.items():
        v = p.get("_validation", {})
        rmse = v.get("optimized_rmse_a", 999)
        total_rmse += rmse
        if rmse >= 15 or v.get("optimized_correlation", 0) < 0.7:
            warn_count += 1
    if sorted_results:
        print(f"  Mean RMSE: {total_rmse / len(sorted_results):.2f} A")
    if warn_count:
        print(f"  WARNING: {warn_count} model(s) outside quality bounds (RMSE>=15 or r<0.7)")

    print()
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
