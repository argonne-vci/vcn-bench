// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming accumulator tests for Category 6 — Platform Health
 * Tests createPlatformHealthAccumulator() factory and its streamingAccumulate()+finalize() methods.
 */

import { describe, it, expect } from 'vitest';
import { createPlatformHealthAccumulator } from './platform_health.js';
import { computePlatformHealth } from './platform_health.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Event builder helpers
// ---------------------------------------------------------------------------

function makeCommandSent(
  vcnId: string,
  targetKw: number,
  logicalS = 10.0,
): TelemetryEvent {
  return {
    event_type: 'dispatch.command_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { target_kw: targetKw },
  };
}

// ---------------------------------------------------------------------------
// Helper: feed events through streaming accumulator
// ---------------------------------------------------------------------------

function streamAccumulate(
  events: TelemetryEvent[],
  runtimeMetrics?: Record<string, unknown>,
  siteCapKw?: number,
) {
  const acc = createPlatformHealthAccumulator(runtimeMetrics, siteCapKw);
  for (const e of events) acc.streamingAccumulate(e);
  return acc.finalize();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createPlatformHealthAccumulator', () => {
  // -------------------------------------------------------------------------
  // Empty stream
  // -------------------------------------------------------------------------

  it('returns { status: "n/a" } for empty event stream with no runtimeMetrics', () => {
    const result = streamAccumulate([]);
    expect(result.status).toBe('n/a');
  });

  it('returns { status: "n/a" } for empty event stream with empty runtimeMetrics', () => {
    const result = streamAccumulate([], {});
    expect(result.status).toBe('n/a');
  });

  // -------------------------------------------------------------------------
  // Identity test: streaming accumulator == computePlatformHealth() on same inputs
  // -------------------------------------------------------------------------

  it('identity: matches computePlatformHealth() for fixture with runtimeMetrics + safety violations', () => {
    const runtimeMetrics: Record<string, unknown> = {
      schedulerDriftMs: [1, 2, 3, 1, 2, 4, 2, 1, 2, 3],
      rssBytes: [100 * 1024 * 1024, 200 * 1024 * 1024, 150 * 1024 * 1024],
      eventLoopLagMs: [1, 2, 3, 4, 5],
      vcnSuccessCount: 10,
      vcnTotalCount: 10,
    };
    const siteCapKw = 20;

    const events: TelemetryEvent[] = [
      // 2 safety violations: target_kw > siteCapKw (20)
      makeCommandSent('vcn_0', 25.0, 5.0),  // violation: 25 > 20
      makeCommandSent('vcn_1', 30.0, 6.0),  // violation: 30 > 20
      // 1 in-range
      makeCommandSent('vcn_2', 15.0, 7.0),  // ok: 15 <= 20
    ];

    const streaming = streamAccumulate(events, runtimeMetrics, siteCapKw);
    const inmem = computePlatformHealth(events, runtimeMetrics, siteCapKw);

    expect(streaming).toEqual(inmem);
  });

  // -------------------------------------------------------------------------
  // Safety envelope violations (6.5)
  // -------------------------------------------------------------------------

  it('safety violations: 2 violations → FAIL status', () => {
    const siteCapKw = 10;
    const events: TelemetryEvent[] = [
      makeCommandSent('vcn_0', 15.0, 5.0),  // violation: 15 > 10
      makeCommandSent('vcn_1', 25.0, 6.0),  // violation: 25 > 10
      makeCommandSent('vcn_2', 8.0, 7.0),   // ok: 8 <= 10
    ];
    const streaming = streamAccumulate(events, undefined, siteCapKw);
    const inmem = computePlatformHealth(events, undefined, siteCapKw);
    expect(streaming).toEqual(inmem);
    expect(streaming.safety_envelope_violations).toBe(2);
    expect(streaming.status).toBe('FAIL');
  });

  it('safety violations: 0 violations → PASS on safety axis', () => {
    const siteCapKw = 30;
    const events: TelemetryEvent[] = [
      makeCommandSent('vcn_0', 8.0, 5.0),   // ok
      makeCommandSent('vcn_1', 18.0, 6.0),  // ok
    ];
    const streaming = streamAccumulate(events, undefined, siteCapKw);
    const inmem = computePlatformHealth(events, undefined, siteCapKw);
    expect(streaming).toEqual(inmem);
    expect(streaming.safety_envelope_violations).toBe(0);
  });

  it('safety violations: no siteCapKw → count omitted, not reported as 0 (F022)', () => {
    const events: TelemetryEvent[] = [
      makeCommandSent('vcn_0', 999.0, 5.0),
    ];
    const streaming = streamAccumulate(events);
    const inmem = computePlatformHealth(events);
    expect(streaming).toEqual(inmem);
    // Was `toBe(0)`: with no cap the check never runs, so publishing 0 for a
    // 999 kW dispatch was a false clean. Parity with the in-memory path still
    // holds — both now omit it. (The measured-zero case above keeps toBe(0).)
    expect(streaming.safety_envelope_violations).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // runtimeMetrics: scheduler drift (6.1)
  // -------------------------------------------------------------------------

  it('scheduler drift < 5ms → PASS', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 3, 2, 1, 2, 3, 1, 2, 4],
    };
    const streaming = streamAccumulate([], runtimeMetrics);
    const inmem = computePlatformHealth([], runtimeMetrics);
    expect(streaming).toEqual(inmem);
    expect(streaming.scheduler_tick_drift_p99_ms).toBeDefined();
    expect(streaming.status).toBe('PASS');
  });

  it('scheduler drift ≥ 10ms → FAIL', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [15, 20, 12, 11, 18],
    };
    const streaming = streamAccumulate([], runtimeMetrics);
    const inmem = computePlatformHealth([], runtimeMetrics);
    expect(streaming).toEqual(inmem);
    expect(streaming.status).toBe('FAIL');
  });

  // -------------------------------------------------------------------------
  // runtimeMetrics: VCN success rate (6.4)
  // -------------------------------------------------------------------------

  it('VCN success rate: 10/10 → PASS', () => {
    const runtimeMetrics = { vcnSuccessCount: 10, vcnTotalCount: 10 };
    const streaming = streamAccumulate([], runtimeMetrics);
    const inmem = computePlatformHealth([], runtimeMetrics);
    expect(streaming).toEqual(inmem);
    expect(streaming.vcn_success_rate).toBeCloseTo(100.0, 4);
    expect(streaming.status).toBe('PASS');
  });

  it('VCN success rate: 5/10 → FAIL', () => {
    const runtimeMetrics = { vcnSuccessCount: 5, vcnTotalCount: 10 };
    const streaming = streamAccumulate([], runtimeMetrics);
    const inmem = computePlatformHealth([], runtimeMetrics);
    expect(streaming).toEqual(inmem);
    expect(streaming.status).toBe('FAIL');
  });

  // -------------------------------------------------------------------------
  // back-compat alias: timing_fidelity_p99_ms === scheduler_tick_drift_p99_ms
  // -------------------------------------------------------------------------

  it('back-compat: timing_fidelity_p99_ms equals scheduler_tick_drift_p99_ms', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 3, 4, 2, 1],
    };
    const streaming = streamAccumulate([], runtimeMetrics);
    const inmem = computePlatformHealth([], runtimeMetrics);
    expect(streaming).toEqual(inmem);
    expect(streaming.timing_fidelity_p99_ms).toBe(streaming.scheduler_tick_drift_p99_ms);
  });

  // -------------------------------------------------------------------------
  // runtimeMetrics captured at construction time (not at finalize time)
  // -------------------------------------------------------------------------

  it('runtimeMetrics from constructor is used in finalize()', () => {
    const runtimeMetrics = {
      schedulerDriftMs: [2, 3, 2],
      vcnSuccessCount: 5,
      vcnTotalCount: 5,
    };
    const acc = createPlatformHealthAccumulator(runtimeMetrics);
    // No events, call finalize directly
    const result = acc.finalize();
    expect(result.scheduler_tick_drift_p99_ms).toBeDefined();
    expect(result.vcn_success_rate).toBeCloseTo(100.0, 4);
  });
});
