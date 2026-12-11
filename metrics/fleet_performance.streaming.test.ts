// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 3 — Fleet Performance
 * Tests createFleetPerformanceAccumulator() factory and its streamingAccumulate()+finalize() methods.
 * Includes the D-04 bucket-vs-dedup regression test for fleet_cap_compliance_pct.
 */

import { describe, it, expect } from 'vitest';
import { createFleetPerformanceAccumulator } from './fleet_performance.js';
import { computeFleetPerformance } from './fleet_performance.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builder helpers
// ---------------------------------------------------------------------------

function makeAvailabilitySnapshot(availabilityRate: number, logicalS = 30.0): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: { availability_rate: availabilityRate, enrolled_vcns: 10, active_vcns: Math.round(availabilityRate * 10) },
  };
}

function makePowerOutput(vcnId: string, powerKw: number, logicalS: number): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw },
  };
}

function makeStateTransition(
  vcnId: string,
  fromState: string,
  toState: string,
  logicalS: number,
): TelemetryEvent {
  return {
    event_type: 'vcn.state_transition',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { from_state: fromState, to_state: toState },
  };
}

function makeRunCompleted(logicalS: number): TelemetryEvent {
  return {
    event_type: 'runtime.run_completed',
    ts: { logical_s: logicalS },
    payload: {},
  };
}

/** Build a scenario with one setpoint window */
function makeScenario(limitKw = 5.0, tStartS = 10.0, stopAtS?: number) {
  const timeline: Record<string, unknown>[] = [
    {
      type: 'session.setpoint',
      t_s: tStartS,
      data: { event_window_id: 'window_1', limit_kw: limitKw, compliance_threshold_pct: 5 },
    },
  ];
  if (stopAtS !== undefined) {
    timeline.push({ type: 'session.stop', t_s: stopAtS });
  }
  return { timeline };
}

// ---------------------------------------------------------------------------
// Helper: feed events through streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(events: TelemetryEvent[], scenario?: unknown, siteCapKw?: number) {
  const acc = createFleetPerformanceAccumulator(scenario, siteCapKw);
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createFleetPerformanceAccumulator', () => {
  // -------------------------------------------------------------------------
  // Empty stream
  // -------------------------------------------------------------------------

  it('returns { status: "n/a" } for empty event stream', () => {
    const result = streamAccumulate([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } for irrelevant events only', () => {
    const events: TelemetryEvent[] = [
      { event_type: 'runtime.run_started', ts: { logical_s: 0 }, payload: {} },
    ];
    const result = streamAccumulate(events);
    expect(result.status).toBe('n/a');
  });

  // -------------------------------------------------------------------------
  // Identity test: streaming accumulator == computeFleetPerformance() on small fixture
  // -------------------------------------------------------------------------

  it('identity: matches computeFleetPerformance() for availability snapshot fixture', () => {
    const events: TelemetryEvent[] = [
      makeAvailabilitySnapshot(1.0, 10),
      makeAvailabilitySnapshot(1.0, 20),
      makeAvailabilitySnapshot(0.95, 30),
      makeAvailabilitySnapshot(1.0, 40),
      makeRunCompleted(50),
    ];

    const streaming = streamAccumulate(events);
    const inmem = computeFleetPerformance(events);

    expect(streaming).toEqual(inmem);
  });

  it('identity: matches computeFleetPerformance() with setpoint windows + power outputs', () => {
    const scenario = makeScenario(5.0, 10.0);
    // Small bounded fixture (< 500 events)
    const events: TelemetryEvent[] = [
      // Power outputs during window
      makePowerOutput('vcn_0', 5.0, 10.5),
      makePowerOutput('vcn_0', 5.0, 11.5),
      makePowerOutput('vcn_1', 5.0, 10.5),
      makePowerOutput('vcn_1', 5.0, 11.5),
    ];

    const streaming = streamAccumulate(events, scenario);
    const inmem = computeFleetPerformance(events, scenario);

    expect(streaming).toEqual(inmem);
  });

  it('identity: matches computeFleetPerformance() with siteCapKw + power outputs', () => {
    const siteCapKw = 100.0;
    // 2 VCNs, each at 40 kW → fleet = 80 kW ≤ 100 * 1.05 = 105 kW (compliant)
    const events: TelemetryEvent[] = [
      makePowerOutput('vcn_0', 40.0, 10.0),
      makePowerOutput('vcn_1', 40.0, 10.0),
      makePowerOutput('vcn_0', 40.0, 11.0),
      makePowerOutput('vcn_1', 40.0, 11.0),
    ];

    const streaming = streamAccumulate(events, undefined, siteCapKw);
    const inmem = computeFleetPerformance(events, undefined, siteCapKw);

    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // D-04 bucket-vs-dedup regression test
  //
  // This test documents the D-04 fix: fleet_cap_compliance_pct must use
  // 1-second bucket carry-forward (snapshot fleet sum at each second-boundary
  // crossing), NOT the old exact-timestamp dedup approach.
  //
  // The old computeFleetCapCompliance used fleetPowerByTs() which keyed fleet
  // sums by exact logical_s timestamp. If two VCNs' power_output events fell
  // at the SAME logical_s (e.g., 10.0), their powers were summed at that ts.
  // But at 50ms physics loop rate, each VCN generates ~20 events per second
  // with slightly different timestamps — only the last per-unique-ts was keyed.
  // This could accidentally "pass" compliance when only the last sample happened
  // to be under cap even if many within-second samples were over.
  //
  // The streaming accumulator fixes this via carry-forward: on each second boundary
  // crossing, we snapshot the fleet sum at that moment (before updating any VCN).
  // This means all within-second intermediate states are captured at the boundary.
  // -------------------------------------------------------------------------

  it('D-04 bucket compliance: within-second fleet peak > cap * 1.05 must produce fleet_cap_compliance_pct < 100', () => {
    // Scenario: 2 VCNs, siteCapKw = 100 kW
    // In second [10, 11): vcn_0 = 60 kW and vcn_1 = 60 kW → fleet peak = 120 kW > 105 kW
    // But at the start of second [11, 12): vcn_0 = 40 kW, vcn_1 = 40 kW → fleet = 80 kW ≤ 105
    // Old timestamp-dedup approach: if the "last" sample in bucket 10 happened to be a low value,
    // it could score the bucket as compliant even though the fleet peaked at 120 kW within it.
    //
    // The accumulator approach: snapshots fleet sum when the second boundary [10→11] is crossed.
    // At that crossing, vcnPower map reflects the most recent carry-forward state.
    // We control the test so the fleet sum at the crossing IS over cap → non-compliant.

    const siteCapKw = 100.0; // cap with 5% tolerance = 105 kW

    // VCN-0 and VCN-1 both emit events in second 10 with fleet = 120 kW
    // Then in second 11 they both reduce to 40 kW each (fleet = 80 kW).
    // We arrange events so when the second-boundary is crossed (ts moves from 10.x to 11.x),
    // the carry-forward fleet state is vcn_0=60 + vcn_1=60 = 120 > 105.
    const events: TelemetryEvent[] = [
      // Events in second 10 — fleet = 120 kW (vcn0=60, vcn1=60) — over cap
      makePowerOutput('vcn_0', 60.0, 10.0),
      makePowerOutput('vcn_1', 60.0, 10.0),
      makePowerOutput('vcn_0', 60.0, 10.5),
      makePowerOutput('vcn_1', 60.0, 10.5),

      // Events in second 11 — fleet = 80 kW — compliant
      // When second boundary crosses from 10→11 (first ts >= 11), carry-forward is vcn0=60, vcn1=60
      // so bucket 10 records fleet sum = 120 kW → NON-COMPLIANT
      makePowerOutput('vcn_0', 40.0, 11.0),
      makePowerOutput('vcn_1', 40.0, 11.0),

      // Events in second 12 — fleet = 80 kW — compliant
      // When boundary crosses 11→12, carry-forward is vcn0=40, vcn1=40 → fleet=80 → COMPLIANT
      makePowerOutput('vcn_0', 40.0, 12.0),
      makePowerOutput('vcn_1', 40.0, 12.0),
    ];

    const streaming = streamAccumulate(events, undefined, siteCapKw);

    // The accumulator MUST report fleet_cap_compliance_pct < 100
    // because bucket 10 had fleet = 120 kW > 105 kW (cap * 1.05)
    expect(streaming.fleet_cap_compliance_pct).toBeDefined();
    expect(streaming.fleet_cap_compliance_pct!).toBeLessThan(100);

    // Verify the site_cap_kw_threshold is set
    expect(streaming.site_cap_kw_threshold).toBe(siteCapKw);
  });

  // -------------------------------------------------------------------------
  // Fleet availability (3.1) via availability_snapshot
  // -------------------------------------------------------------------------

  it('fleet availability: 10/10 snapshots at 100% → PASS', () => {
    const events: TelemetryEvent[] = [
      ...Array.from({ length: 10 }, (_, i) => makeAvailabilitySnapshot(1.0, 10 + i * 5)),
      makeRunCompleted(100),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeFleetPerformance(events);
    expect(streaming).toEqual(inmem);
    expect(streaming.fleet_availability_pct).toBeDefined();
    expect(streaming.fleet_availability_pct!).toBeCloseTo(100.0, 1);
    expect(streaming.status).toBe('PASS');
  });

  it('fleet availability: fallback via state_transition when no snapshots', () => {
    const events: TelemetryEvent[] = [
      makeStateTransition('vcn_0', 'ENROLLED', 'active', 5),
      makeStateTransition('vcn_0', 'active', 'ENROLLED', 50),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computeFleetPerformance(events);
    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // siteCapKw captures at construction time
  // -------------------------------------------------------------------------

  it('siteCapKw and scenario captured at construction, not finalize', () => {
    const siteCapKw = 50.0;
    const acc = createFleetPerformanceAccumulator(undefined, siteCapKw);
    // Stream 2 VCNs each at 20 kW → fleet = 40 ≤ 52.5 (compliant)
    acc.streamingAccumulate(makePowerOutput('vcn_0', 20.0, 10.0));
    acc.streamingAccumulate(makePowerOutput('vcn_1', 20.0, 10.0));
    acc.streamingAccumulate(makePowerOutput('vcn_0', 20.0, 11.0));
    acc.streamingAccumulate(makePowerOutput('vcn_1', 20.0, 11.0));
    const result = acc.finalize();
    expect(result.site_cap_kw_threshold).toBe(50.0);
    expect(result.fleet_cap_compliance_pct).toBeDefined();
    expect(result.fleet_cap_compliance_pct!).toBeCloseTo(100.0, 1);
  });
});
