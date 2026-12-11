// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Streaming scorer tests for Task 3:
 * - streamScore() identity test vs computeScorecardSync()
 * - Missing file graceful degradation
 * - score.worker.ts dual-path branch test (size gate)
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { streamScore } from './score.js';
import { computeScorecardSync } from './score.js';
import type { TelemetryEvent } from './types.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeAvailabilitySnapshot(availabilityRate: number, logicalS = 30.0): TelemetryEvent {
  return {
    event_type: 'fleet.availability_snapshot',
    ts: { logical_s: logicalS },
    payload: {
      enrolled_vcns: 10,
      active_vcns: Math.round(availabilityRate * 10),
      availability_rate: availabilityRate,
    },
  };
}

function makeMsgSent(vcnId: string, action: string, messageId: string, logicalS = 5.0): TelemetryEvent {
  return {
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, unique_id: messageId, message_type: 'CALL' },
  };
}

function makeMsgReceived(vcnId: string, action: string, inResponseTo: string, logicalS = 6.0, extra: Record<string, unknown> = {}): TelemetryEvent {
  return {
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { action, unique_id: inResponseTo, ...extra },
  };
}

function makePowerOutput(vcnId: string, powerKw: number, envelopeMaxKw: number, logicalS = 10.0): TelemetryEvent {
  return {
    event_type: 'model.power_output',
    vcn_id: vcnId,
    ts: { logical_s: logicalS },
    payload: { power_kw: powerKw, envelope_max_kw: envelopeMaxKw },
  };
}

// ---------------------------------------------------------------------------
// Test fixture setup
// ---------------------------------------------------------------------------

let tmpDir: string;
let outDir: string;
let telDir: string;
let eventsPath: string;
let fixtureEvents: TelemetryEvent[];

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'vcn-bench-stream-test-'));
  outDir = join(tmpDir, 'run-stream-01');
  telDir = join(outDir, 'telemetry');
  mkdirSync(telDir, { recursive: true });
  eventsPath = join(telDir, 'events.jsonl');

  // Build a small fixture that exercises multiple metric categories
  fixtureEvents = [
    // Reliability: availability snapshots
    makeAvailabilitySnapshot(1.0, 10),
    makeAvailabilitySnapshot(1.0, 20),
    makeAvailabilitySnapshot(1.0, 30),

    // Interoperability: conformant session
    makeMsgSent('vcn_0', 'BootNotification', 'msg-boot', 1),
    makeMsgReceived('vcn_0', 'BootNotification', 'msg-boot', 2, { status: 'Accepted' }),
    makeMsgSent('vcn_0', 'StartTransaction', 'msg-start', 3),
    makeMsgReceived('vcn_0', 'StartTransaction', 'msg-start', 4, { transactionId: 42 }),
    makeMsgSent('vcn_0', 'MeterValues', 'msg-mv', 5),
    makeMsgSent('vcn_0', 'StopTransaction', 'msg-stop', 10),

    // Platform health: 0 safety violations
    makePowerOutput('vcn_0', 5.0, 10.0, 15),
    makePowerOutput('vcn_0', 5.0, 10.0, 16),

    { event_type: 'runtime.run_completed', ts: { logical_s: 100 }, payload: {} },
  ];

  writeFileSync(eventsPath, fixtureEvents.map((e) => JSON.stringify(e)).join('\n') + '\n');
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('streamScore', () => {
  // -------------------------------------------------------------------------
  // Identity test: streamScore == computeScorecardSync on same fixture
  // -------------------------------------------------------------------------

  it('identity: streamScore output matches computeScorecardSync for small fixture', async () => {
    const runId = 'run-stream-01';

    const streamingResult = await streamScore(eventsPath, runId, outDir, {});
    const inMemoryResult = computeScorecardSync(runId, outDir, {}, undefined, fixtureEvents);

    // Overall status must match
    expect(streamingResult.overall).toBe(inMemoryResult.overall);
    expect(streamingResult.run_id).toBe(inMemoryResult.run_id);
    expect(streamingResult.schema_version).toBe(inMemoryResult.schema_version);

    // Category statuses must match
    expect(streamingResult.categories.reliability.status).toBe(inMemoryResult.categories.reliability.status);
    expect(streamingResult.categories.responsiveness.status).toBe(inMemoryResult.categories.responsiveness.status);
    expect(streamingResult.categories.fleet_performance.status).toBe(inMemoryResult.categories.fleet_performance.status);
    expect(streamingResult.categories.energy.status).toBe(inMemoryResult.categories.energy.status);
    expect(streamingResult.categories.interoperability.status).toBe(inMemoryResult.categories.interoperability.status);
    expect(streamingResult.categories.platform_health.status).toBe(inMemoryResult.categories.platform_health.status);

    // Summary counts must match
    expect(streamingResult.summary.pass).toBe(inMemoryResult.summary.pass);
    expect(streamingResult.summary.fail).toBe(inMemoryResult.summary.fail);
    expect(streamingResult.summary.warn).toBe(inMemoryResult.summary.warn);
    expect(streamingResult.summary['n/a']).toBe(inMemoryResult.summary['n/a']);

    // Critical failures and warnings must match
    expect(streamingResult.critical_failures).toEqual(inMemoryResult.critical_failures);
    expect(streamingResult.warnings).toEqual(inMemoryResult.warnings);
  });

  it('streamScore returns same overall_status text as computeScorecardSync', async () => {
    const runId = 'run-stream-01';
    const streamingResult = await streamScore(eventsPath, runId, outDir, {});
    const inMemoryResult = computeScorecardSync(runId, outDir, {}, undefined, fixtureEvents);
    expect(streamingResult.overall_status).toBe(inMemoryResult.overall_status);
  });

  // -------------------------------------------------------------------------
  // Missing file: graceful degradation
  // -------------------------------------------------------------------------

  it('missing events file: returns all-n/a scorecard identical to computeScorecardSync missing-file branch', async () => {
    const missingPath = join(tmpdir(), 'nonexistent-run-999', 'telemetry', 'events.jsonl');
    const missingOutDir = join(tmpdir(), 'nonexistent-run-999');

    const streamingResult = await streamScore(missingPath, 'missing-run', missingOutDir, {});

    expect(streamingResult.overall).toBe('n/a');
    expect(streamingResult.overall_status).toBe('Telemetry file not found — scoring unavailable');
    expect(streamingResult.categories.reliability.status).toBe('n/a');
    expect(streamingResult.categories.responsiveness.status).toBe('n/a');
    expect(streamingResult.categories.fleet_performance.status).toBe('n/a');
    expect(streamingResult.categories.energy.status).toBe('n/a');
    expect(streamingResult.categories.interoperability.status).toBe('n/a');
    expect(streamingResult.categories.platform_health.status).toBe('n/a');
    expect(streamingResult.critical_failures).toEqual([]);
    expect(streamingResult.summary['n/a']).toBe(6);
  });

  // -------------------------------------------------------------------------
  // runtimeMetrics merging
  // -------------------------------------------------------------------------

  it('runtimeMetrics are passed to platform_health accumulator', async () => {
    const runtimeMetrics = {
      schedulerDriftMs: [1, 2, 3, 2, 1],
      vcnSuccessCount: 10,
      vcnTotalCount: 10,
    };

    const streamingResult = await streamScore(eventsPath, 'run-stream-01', outDir, {}, runtimeMetrics);
    const inMemoryResult = computeScorecardSync('run-stream-01', outDir, {}, runtimeMetrics, fixtureEvents);

    expect(streamingResult.categories.platform_health.status).toBe(inMemoryResult.categories.platform_health.status);
    expect(streamingResult.categories.platform_health.scheduler_tick_drift_p99_ms).toBe(
      inMemoryResult.categories.platform_health.scheduler_tick_drift_p99_ms,
    );
  });
});

// ---------------------------------------------------------------------------
// score.worker.ts dual-path: STREAMING_THRESHOLD_BYTES constant
// ---------------------------------------------------------------------------

describe('score.worker.ts dual-path', () => {
  it('selectScoringPath returns "streaming" when fileSize > 150 MB', async () => {
    const { selectScoringPath } = await import('./score.worker.js');
    const THRESHOLD = 150 * 1024 * 1024;
    expect(selectScoringPath(THRESHOLD + 1)).toBe('streaming');
  });

  it('selectScoringPath returns "legacy" when fileSize <= 150 MB', async () => {
    const { selectScoringPath } = await import('./score.worker.js');
    const THRESHOLD = 150 * 1024 * 1024;
    expect(selectScoringPath(THRESHOLD)).toBe('legacy');
    expect(selectScoringPath(0)).toBe('legacy');
  });

  // F104 — lowered from 500 MB after measuring a 470 MB file: legacy 1237 MB
  // peak RSS / 5.9 s vs streaming 200 MB / 4.3 s, identical scorecards.
  it('STREAMING_THRESHOLD_BYTES is exactly 150 * 1024 * 1024', async () => {
    const { STREAMING_THRESHOLD_BYTES } = await import('./score.worker.js');
    expect(STREAMING_THRESHOLD_BYTES).toBe(150 * 1024 * 1024);
  });
});
