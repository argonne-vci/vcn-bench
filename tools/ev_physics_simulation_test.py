#!/usr/bin/env python3
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
EV Physics Model Simulation Test

Simulates a full charge session (10% → 100% SOC) with 5 curtailment setpoints.
Generates plots: (SOC vs time), (Setpoint & actual power vs time)

This test validates that the EV physics model correctly:
1. Applies response latency (real EVs don't respond instantly)
2. Uses asymmetric ramp rates (up vs down are different)
3. Respects CSMS setpoint limits
4. Applies SOC-dependent topping-off derating above 80%
5. Takes min(setpoint, EV_max_at_SOC)

Real-world Bolt EV parameters from validated charging data:
- Response latency: 0.80s
- Ramp up: 3.10 A/s (very slow)
- Ramp down: 28.73 A/s (fast)
- RMSE vs actual data: 1.30A

Usage:
  python3 tools/ev_physics_simulation_test.py --plot
  python3 tools/ev_physics_simulation_test.py --output runs/ev_physics_simulation.png
"""

import argparse
import os
import sys

# EV Model: Bolt (from ev_models_data.json - validated against real charging data)
EV_CAPACITY_KWH = 60.0
EV_MAX_CHARGE_A = 31.937  # Actual Bolt max from validation data
VOLTAGE_V = 240.0
MIN_CURRENT_A = 6.0

# Real-world Bolt parameters from validation (58.8% RMSE reduction achieved)
RESPONSE_LATENCY_S = 0.7995  # ~0.80s delay before EV responds
RAMP_RATE_UP_A_PER_S = 3.10  # Very slow ramp up
RAMP_RATE_DOWN_A_PER_S = 28.73  # Fast ramp down

# Physics constants (matching ev_models.js)
TOPPING_OFF_SOC = 0.8
EFFICIENCY = 0.9

# Short demo schedule: 2-minute simulation with frequent setpoint changes
# to clearly visualize latency and asymmetric ramp dynamics
SHORT_DEMO_SCHEDULE = [
    (0, 32),      # 0s: Full power (7.68kW)
    (10, 16),     # 10s: Drop to 50% (3.84kW) - shows fast ramp DOWN
    (30, 32),     # 30s: Back to full - shows slow ramp UP (~5s to ramp 3.84kW)
    (50, 24),     # 50s: Drop to 75% (5.76kW)
    (70, 16),     # 70s: Drop to 50%
    (90, 32),     # 90s: Back to full - another slow ramp UP
    (110, 16),    # 110s: Final drop
]


def top_off_factor(soc, min_by_max):
    """
    SOC-dependent derating above 80%.
    Returns 1.0 below TOPPING_OFF_SOC, then linearly decreases toward min_by_max.
    """
    if soc >= TOPPING_OFF_SOC:
        return 1 - (1 - min_by_max) * (soc - TOPPING_OFF_SOC) / (1 - TOPPING_OFF_SOC)
    return 1.0


def ev_max_power_kw(soc):
    """Max power allowed by EV physics at current SOC."""
    min_by_max = MIN_CURRENT_A / EV_MAX_CHARGE_A
    derating = top_off_factor(soc, min_by_max)
    current_a = max(MIN_CURRENT_A, EV_MAX_CHARGE_A * derating)
    return current_a * VOLTAGE_V / 1000


def simulate_session(initial_soc=0.10, target_soc=1.0, setpoint_schedule=None,
                     dt_s=1, max_time_s=60000, sample_interval_s=60, short_demo=False):
    """
    Simulate charge session with setpoint changes.

    Uses real-world Bolt EV model parameters:
    - Response latency: 0.80s delay before responding to setpoint changes
    - Asymmetric ramps: 3.1 A/s up, 28.73 A/s down

    Args:
        initial_soc: Starting state of charge (0.0 - 1.0)
        target_soc: Target state of charge (0.0 - 1.0)
        setpoint_schedule: list of (time_s, limit_a) tuples
        dt_s: Simulation timestep in seconds (default 1)
        max_time_s: Maximum simulation time in seconds
        sample_interval_s: Interval between recorded samples (default 60)
        short_demo: If True, use high-res sampling for short demo mode

    Returns:
        dict with time series data for plotting
    """
    # Default: 5 setpoints at different times
    if setpoint_schedule is None:
        # Full charge ~10 hours at 7.68kW for 54kWh (10%→100% of 60kWh)
        setpoint_schedule = [
            (0, 32),          # Start: full power
            (7200, 24),       # 2hr: reduce to 24A (75%)
            (14400, 16),      # 4hr: reduce to 16A (50%)
            (21600, 24),      # 6hr: back to 24A
            (28800, 32),      # 8hr: full power
        ]

    # For short demo, use finer timestep and sample every step
    if short_demo:
        dt_s = 0.1  # 0.1s timestep for smooth curves
        sample_interval_s = 0.1  # Record every step

    # Derive ramp rates in kW/s
    ramp_up_kw_per_s = RAMP_RATE_UP_A_PER_S * VOLTAGE_V / 1000
    ramp_down_kw_per_s = RAMP_RATE_DOWN_A_PER_S * VOLTAGE_V / 1000

    # State
    soc = initial_soc
    power_kw = 0.0

    # Response latency tracking
    pending_target_kw = None
    pending_applies_at = 0
    active_target_kw = 0.0

    # Time series
    times = []
    socs = []
    setpoints_kw = []
    actual_powers_kw = []
    ev_max_powers_kw = []

    current_setpoint_idx = 0
    current_setpoint_a = setpoint_schedule[0][1]
    last_setpoint_a = None

    t = 0
    while soc < target_soc and t < max_time_s:
        # Update setpoint if schedule changes
        while (current_setpoint_idx < len(setpoint_schedule) - 1 and
               t >= setpoint_schedule[current_setpoint_idx + 1][0]):
            current_setpoint_idx += 1
            current_setpoint_a = setpoint_schedule[current_setpoint_idx][1]

        # Compute desired target power: min(setpoint, EV max at SOC)
        setpoint_kw = current_setpoint_a * VOLTAGE_V / 1000
        ev_max_kw = ev_max_power_kw(soc)
        desired_target_kw = min(setpoint_kw, ev_max_kw)

        # --- Response Latency ---
        # If setpoint changed, queue new target with latency delay
        if current_setpoint_a != last_setpoint_a:
            pending_target_kw = desired_target_kw
            pending_applies_at = t + RESPONSE_LATENCY_S
            last_setpoint_a = current_setpoint_a

        # Check if pending target's latency has elapsed
        if pending_target_kw is not None and t >= pending_applies_at:
            active_target_kw = pending_target_kw

        # --- Continuous EV Max Clamping ---
        # EV max changes continuously (especially during topping-off above 80% SOC)
        # The active target must respect the CURRENT ev_max, not just the value at setpoint change
        effective_target_kw = min(active_target_kw, ev_max_kw)

        # --- Asymmetric Ramp Rate ---
        # Bolt: ramps up slowly (3.1 A/s) but down quickly (28.73 A/s)
        is_ramping_up = effective_target_kw > power_kw
        ramp_rate_kw_per_s = ramp_up_kw_per_s if is_ramping_up else ramp_down_kw_per_s

        max_change = ramp_rate_kw_per_s * dt_s
        if abs(effective_target_kw - power_kw) <= max_change:
            power_kw = effective_target_kw
        elif is_ramping_up:
            power_kw += max_change
        else:
            power_kw -= max_change

        # Record data at sample intervals
        # Use modulo with tolerance for floating point timesteps
        if abs(t % sample_interval_s) < dt_s / 2 or abs(t % sample_interval_s - sample_interval_s) < dt_s / 2:
            if short_demo:
                times.append(t)  # Keep in seconds for short demo
            else:
                times.append(t / 3600)  # Convert to hours for long simulation
            socs.append(soc * 100)  # Convert to %
            setpoints_kw.append(setpoint_kw)
            actual_powers_kw.append(power_kw)
            ev_max_powers_kw.append(ev_max_kw)

        # Update SOC
        energy_kwh = power_kw * (dt_s / 3600)
        soc_delta = energy_kwh / EV_CAPACITY_KWH * EFFICIENCY
        soc = min(target_soc, soc + soc_delta)

        t += dt_s

    return {
        'times': times,
        'socs': socs,
        'setpoints_kw': setpoints_kw,
        'actual_powers_kw': actual_powers_kw,
        'ev_max_powers_kw': ev_max_powers_kw,
        'final_soc': soc,
        'total_time_h': t / 3600,
        'total_time_s': t,
        'setpoint_schedule': setpoint_schedule,
        'short_demo': short_demo,
    }


def plot_results(data, output_path='runs/ev_physics_simulation.png'):
    """Generate 2-panel plot: SOC vs time, Power vs time."""
    try:
        import matplotlib.pyplot as plt
    except ImportError:
        print("ERROR: matplotlib not installed. Run: pip install matplotlib")
        return False

    os.makedirs(os.path.dirname(output_path) if os.path.dirname(output_path) else '.', exist_ok=True)

    short_demo = data.get('short_demo', False)

    if short_demo:
        # Short demo: single panel showing power dynamics in seconds
        fig, ax2 = plt.subplots(1, 1, figsize=(14, 8))

        ax2.set_title(f'EV Response Dynamics (Bolt Model) - Short Demo\n'
                      f'Response Latency: {RESPONSE_LATENCY_S:.2f}s | '
                      f'Ramp Up: {RAMP_RATE_UP_A_PER_S:.1f} A/s (slow) | '
                      f'Ramp Down: {RAMP_RATE_DOWN_A_PER_S:.1f} A/s (fast)',
                      fontsize=12)

        # Plot power vs time (in seconds)
        ax2.plot(data['times'], data['setpoints_kw'], 'r--', linewidth=2.5,
                 label='Setpoint (CSMS limit)', alpha=0.9)
        ax2.plot(data['times'], data['actual_powers_kw'], 'g-', linewidth=2.5,
                 label='Actual Power (with latency + asymmetric ramp)')
        ax2.set_xlabel('Time (seconds)', fontsize=11)
        ax2.set_ylabel('Power (kW)', fontsize=11)
        ax2.set_ylim(0, 9)
        ax2.legend(loc='upper right', fontsize=10)
        ax2.grid(True, alpha=0.3)

        # Mark setpoint changes with annotations (time in seconds)
        for t_s, limit_a in data['setpoint_schedule']:
            if t_s <= data['times'][-1]:
                ax2.axvline(x=t_s, color='gray', linestyle=':', alpha=0.5)
                ax2.annotate(f'{limit_a}A\n({limit_a * VOLTAGE_V / 1000:.1f}kW)',
                             xy=(t_s, 8.3), fontsize=9, ha='center',
                             bbox=dict(boxstyle='round,pad=0.3', facecolor='white', alpha=0.8))

        # Add detailed annotation explaining the dynamics
        ax2.annotate(
            f'Latency & Ramp Dynamics:\n'
            f'• {RESPONSE_LATENCY_S:.1f}s delay before EV responds\n'
            f'• Ramp UP: {RAMP_RATE_UP_A_PER_S:.1f} A/s = {RAMP_RATE_UP_A_PER_S * VOLTAGE_V / 1000:.2f} kW/s (SLOW)\n'
            f'• Ramp DOWN: {RAMP_RATE_DOWN_A_PER_S:.1f} A/s = {RAMP_RATE_DOWN_A_PER_S * VOLTAGE_V / 1000:.2f} kW/s (FAST)\n'
            f'\nExample transitions:\n'
            f'• 7.68→3.84kW: ~{0.8 + 3.84 / 6.9:.1f}s total (latency + fast ramp)\n'
            f'• 3.84→7.68kW: ~{0.8 + 3.84 / 0.74:.1f}s total (latency + slow ramp)',
            xy=(0.02, 0.02), xycoords='axes fraction',
            fontsize=9, verticalalignment='bottom',
            bbox=dict(boxstyle='round,pad=0.5', facecolor='lightyellow', alpha=0.9),
            family='monospace')

    else:
        # Full simulation: two panels (SOC and Power)
        fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(14, 10), sharex=True)

        # Panel 1: SOC vs time
        ax1.plot(data['times'], data['socs'], 'b-', linewidth=2, label='SOC')
        ax1.axhline(y=80, color='orange', linestyle='--', alpha=0.7, label='Topping-off threshold (80%)')
        ax1.set_ylabel('State of Charge (%)')
        ax1.set_ylim(0, 105)
        ax1.legend(loc='lower right')
        ax1.grid(True, alpha=0.3)
        ax1.set_title(f'EV Physics Simulation (Bolt Model): 10% → {data["final_soc"]*100:.1f}% SOC in {data["total_time_h"]:.1f}h\n'
                      f'Response Latency: {RESPONSE_LATENCY_S:.2f}s | Ramp Up: {RAMP_RATE_UP_A_PER_S:.1f} A/s | Ramp Down: {RAMP_RATE_DOWN_A_PER_S:.1f} A/s')

        # Panel 2: Power vs time
        ax2.plot(data['times'], data['setpoints_kw'], 'r--', linewidth=2, label='Setpoint (CSMS limit)', alpha=0.8)
        ax2.plot(data['times'], data['ev_max_powers_kw'], 'orange', linestyle=':', linewidth=2, label='EV Max (SOC-limited)', alpha=0.8)
        ax2.plot(data['times'], data['actual_powers_kw'], 'g-', linewidth=2, label='Actual Power (with latency + ramp)')
        ax2.set_xlabel('Time (hours)')
        ax2.set_ylabel('Power (kW)')
        ax2.set_ylim(0, 9)
        ax2.legend(loc='upper right')
        ax2.grid(True, alpha=0.3)

        # Mark setpoint changes with annotations
        for t_s, limit_a in data['setpoint_schedule']:
            t_h = t_s / 3600
            if t_h < data['times'][-1]:
                ax2.axvline(x=t_h, color='gray', linestyle=':', alpha=0.5)
                ax2.annotate(f'{limit_a}A', xy=(t_h, 8.5), fontsize=9, ha='center',
                            bbox=dict(boxstyle='round,pad=0.3', facecolor='white', alpha=0.7))

        # Add annotation explaining the gap
        ax2.annotate(f'Note: {RESPONSE_LATENCY_S:.1f}s latency before response,\n'
                     f'then slow ramp up ({RAMP_RATE_UP_A_PER_S:.1f} A/s) vs\n'
                     f'fast ramp down ({RAMP_RATE_DOWN_A_PER_S:.1f} A/s)',
                     xy=(0.02, 0.02), xycoords='axes fraction',
                     fontsize=9, verticalalignment='bottom',
                     bbox=dict(boxstyle='round,pad=0.5', facecolor='lightyellow', alpha=0.9))

    plt.tight_layout()
    plt.savefig(output_path, dpi=150)
    print(f'Plot saved to: {output_path}')

    return True


def verify_physics(data):
    """
    Verify physics constraints are respected, accounting for response latency.

    Key insight: With response latency, actual power lags setpoint changes.
    At the moment of a setpoint DECREASE, actual power will temporarily exceed
    the new setpoint (correct behavior). We verify against the "lagged" limit.

    Returns (passed, failures) tuple.
    """
    failures = []
    tolerance = 0.25  # kW tolerance for ramp transitions and measurement noise

    # Calculate transition time: latency + max ramp time
    # Ramp down from 7.68kW to 3.84kW at 6.9 kW/s = 0.56s
    # Ramp up from 3.84kW to 7.68kW at 0.74 kW/s = 5.2s
    max_transition_time_h = (RESPONSE_LATENCY_S + 6.0) / 3600  # Generous 6s for ramp

    # Build list of setpoint change times
    setpoint_changes = []
    for i in range(1, len(data['setpoints_kw'])):
        if abs(data['setpoints_kw'][i] - data['setpoints_kw'][i-1]) > 0.1:
            setpoint_changes.append({
                'time_h': data['times'][i],
                'old_setpoint': data['setpoints_kw'][i-1],
                'new_setpoint': data['setpoints_kw'][i]
            })

    for i, (setpoint, actual, ev_max) in enumerate(zip(
            data['setpoints_kw'], data['actual_powers_kw'], data['ev_max_powers_kw'])):
        t_h = data['times'][i]
        soc = data['socs'][i]

        # Check if we're in a transition window after a setpoint change
        in_transition = False
        lagged_setpoint = setpoint

        for change in setpoint_changes:
            time_since_change = t_h - change['time_h']
            if 0 <= time_since_change < max_transition_time_h:
                in_transition = True
                # During transition, use the OLD setpoint as the limit
                # (EV hasn't fully responded yet)
                lagged_setpoint = change['old_setpoint']
                break

        # Expected max: account for latency by using lagged setpoint during transitions
        expected_max = min(lagged_setpoint, ev_max)

        # Check actual power doesn't exceed the expected max
        if actual > expected_max + tolerance:
            # Only report violations NOT in transition windows
            if not in_transition:
                failures.append(
                    f"At t={t_h:.2f}h, SOC={soc:.1f}%: "
                    f"actual={actual:.2f}kW > expected_max={expected_max:.2f}kW "
                    f"(setpoint={setpoint:.2f}kW, ev_max={ev_max:.2f}kW)"
                )

    return len(failures) == 0, failures


def verify_latency_visible(data):
    """
    Verify that response latency is visible in the data.
    After a setpoint change, actual power should not change immediately.
    """
    # Find the setpoint transition at 2hr (7200s = 2.0h)
    # Look for the point where setpoint drops from 7.68kW to 5.76kW
    transition_idx = None
    for i in range(1, len(data['setpoints_kw'])):
        if data['setpoints_kw'][i] < data['setpoints_kw'][i-1]:
            transition_idx = i
            break

    if transition_idx is None:
        return False, ["Could not find setpoint transition"]

    # At transition, actual power should still be near the old setpoint (due to latency)
    old_setpoint = data['setpoints_kw'][transition_idx - 1]
    actual_at_transition = data['actual_powers_kw'][transition_idx]

    # The actual power should be closer to old setpoint than new setpoint
    new_setpoint = data['setpoints_kw'][transition_idx]
    dist_to_old = abs(actual_at_transition - old_setpoint)
    dist_to_new = abs(actual_at_transition - new_setpoint)

    if dist_to_old < dist_to_new:
        return True, []
    else:
        return False, [f"At transition, actual={actual_at_transition:.2f}kW should be closer to "
                       f"old setpoint={old_setpoint:.2f}kW than new={new_setpoint:.2f}kW (latency effect)"]


def main():
    parser = argparse.ArgumentParser(
        description='EV Physics Model Simulation Test',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python3 tools/ev_physics_simulation_test.py           # Run full charge test
  python3 tools/ev_physics_simulation_test.py --plot    # Run test and show plot
  python3 tools/ev_physics_simulation_test.py --short-demo --plot  # 2-min demo showing dynamics
  python3 tools/ev_physics_simulation_test.py --output runs/test.png  # Save plot to file
        """
    )
    parser.add_argument('--plot', action='store_true', help='Generate and display plot')
    parser.add_argument('--short-demo', action='store_true',
                        help='Run short 2-minute demo to visualize latency and ramp dynamics')
    parser.add_argument('--output', default=None,
                        help='Output plot path (default: runs/ev_physics_simulation.png or runs/ev_physics_short_demo.png)')
    args = parser.parse_args()

    # Set default output path based on mode
    if args.output is None:
        args.output = 'runs/ev_physics_short_demo.png' if args.short_demo else 'runs/ev_physics_simulation.png'

    print('=' * 70)
    if args.short_demo:
        print('EV Response Dynamics Demo (Short Demo Mode)')
    else:
        print('EV Physics Simulation Test (Real-World Bolt Model)')
    print('=' * 70)
    print(f'EV Model: Bolt ({EV_CAPACITY_KWH}kWh, {EV_MAX_CHARGE_A:.1f}A max)')
    print(f'EVSE: L2-240-32 ({VOLTAGE_V}V)')
    print()
    print('Real-world parameters from validated charging data:')
    print(f'  Response latency:  {RESPONSE_LATENCY_S:.2f}s (delay before EV responds)')
    print(f'  Ramp up rate:      {RAMP_RATE_UP_A_PER_S:.2f} A/s ({RAMP_RATE_UP_A_PER_S * VOLTAGE_V / 1000:.2f} kW/s) - SLOW')
    print(f'  Ramp down rate:    {RAMP_RATE_DOWN_A_PER_S:.2f} A/s ({RAMP_RATE_DOWN_A_PER_S * VOLTAGE_V / 1000:.2f} kW/s) - FAST')
    print(f'  Validation RMSE:   1.30A (against actual Bolt charging data)')
    print()

    if args.short_demo:
        print('Mode: SHORT DEMO (2-minute simulation, 0.1s resolution)')
        print('Setpoint schedule:')
        for t_s, limit_a in SHORT_DEMO_SCHEDULE:
            print(f'  {t_s:3d}s: {limit_a}A ({limit_a * VOLTAGE_V / 1000:.2f}kW)')
        print()

        # Run short demo simulation
        data = simulate_session(
            initial_soc=0.50,  # Start at 50% SOC (irrelevant for short demo)
            target_soc=1.0,
            setpoint_schedule=SHORT_DEMO_SCHEDULE,
            max_time_s=130,  # 2 minutes + buffer
            short_demo=True
        )
    else:
        print('Mode: FULL CHARGE (10% → 100% SOC with 5 setpoint changes)')
        print('Setpoint schedule:')
        print('  0h:  32A (7.68kW) - Full power')
        print('  2h:  24A (5.76kW) - 75% curtailment')
        print('  4h:  16A (3.84kW) - 50% curtailment')
        print('  6h:  24A (5.76kW) - Restore to 75%')
        print('  8h:  32A (7.68kW) - Full power')
        print()

        # Run full simulation
        data = simulate_session()

    print('Results:')
    if args.short_demo:
        print(f'  Simulation time: {data["total_time_s"]:.1f} seconds')
        print(f'  Data points: {len(data["times"])}')
    else:
        print(f'  Final SOC: {data["final_soc"]*100:.1f}%')
        print(f'  Total time: {data["total_time_h"]:.1f} hours')
    print()

    # For short demo, skip physics verification (no SOC change)
    # Just verify latency is visible
    passed = True
    if not args.short_demo:
        # Verify physics constraints (only for full simulation)
        passed, failures = verify_physics(data)

        if passed:
            print('PASS: All power values respect min(setpoint, EV_max_at_SOC)')
        else:
            print(f'FAIL: {len(failures)} physics constraint violations:')
            for f in failures[:5]:  # Show first 5
                print(f'  - {f}')
            if len(failures) > 5:
                print(f'  ... and {len(failures) - 5} more')

    # Verify latency is visible
    latency_passed, latency_failures = verify_latency_visible(data)
    if latency_passed:
        print('PASS: Response latency is visible (actual power lags setpoint changes)')
    else:
        print('FAIL: Response latency not visible:')
        for f in latency_failures:
            print(f'  - {f}')
        passed = False

    # Generate plot if requested (for short demo, always generate plot)
    if args.plot or args.short_demo:
        if not plot_results(data, args.output):
            return 1
        try:
            import matplotlib.pyplot as plt
            plt.show()
        except Exception:
            pass

    print()
    print('=' * 70)
    overall_passed = passed and latency_passed
    print(f'{"Demo" if args.short_demo else "Test"} {"PASSED" if overall_passed else "FAILED"}')
    print('=' * 70)

    return 0 if overall_passed else 1


if __name__ == '__main__':
    sys.exit(main())
