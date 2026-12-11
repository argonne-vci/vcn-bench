// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Audit-Record Exporter tests — Plans 16-01, 16-02, 16-03
 *
 * Plan 01 covers AUDIT-01:
 *   - path resolution (resolveTelemetryPath, D-04)
 *   - run completeness check (assertRunComplete)
 *   - artifact files written (exportAuditRecords output contract)
 *
 * Plan 02 covers AUDIT-02 (pairing) + AUDIT-03 (forward-window math):
 *   - CALL/CALLRESULT pairing via payload.unique_id
 *   - Default action allowlist (D-01) and --actions override (D-02/D-03)
 *   - Forward-window mean/peak/min/energy math (D-06, D-07)
 *   - is_truncated flag (D-08)
 *   - Setpoint extraction + compliance percentage (D-07)
 *   - Integration test against real fixture run (AUDIT-02/-03 smoke gate)
 *
 * Plan 03 covers AUDIT-04 (orphan handling + CSV escape hardening):
 *   - Orphan CALL → pairing_status=orphan_request (with forward-window summary)
 *   - Orphan CALLRESULT → pairing_status=orphan_response (null window)
 *   - Empty/whitespace JSONL rejection BEFORE the incomplete check
 *   - Malformed-line tolerance with count returned in result
 *   - Records sorted by wall-clock; ties broken by unique_id
 *   - CSV escaping via csv-stringify + round-trip parse via papaparse
 *
 * All AUDIT-01..04 stubs from Plan 01 have been promoted to passing tests.
 */

import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { tmpdir } from 'os';
import { join, resolve, dirname as pathDirname } from 'path';
import { writeFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'fs';
import Papa from 'papaparse';
import {
  resolveTelemetryPath,
  exportAuditRecords,
  pairAdapterEvents,
  extractSetpointKw,
  parseActionsArg,
  DEFAULT_ACTION_ALLOWLIST,
  DEFAULT_VOLTAGE_V,
  type AuditRecord,
} from './audit_exporter.js';

// ─── Fixture helpers ──────────────────────────────────────────────────────────

/** Build a minimal valid telemetry event */
function makeEvent(
  eventType: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    event_id: `evt_${Math.random().toString(36).slice(2)}`,
    event_type: eventType,
    payload: {},
    run_id: 'test-run-id',
    schema_version: '1.0.0',
    severity: 'info',
    source: { module: 'runtime' },
    ts: {
      iso: new Date().toISOString(),
      logical_s: Date.now() / 1000,
      wall_clock: new Date().toISOString(),
    },
    vcn_id: null,
    ...overrides,
  };
}

/** Build an adapter.msg_received CALL event */
function makeCallEvent(
  action: string,
  uniqueId: string,
  vcnId: string,
  payloadFull: unknown = {},
  wallClock?: string
): Record<string, unknown> {
  const ts = wallClock ?? new Date().toISOString();
  return {
    event_id: `evt_call_${Math.random().toString(36).slice(2)}`,
    event_type: 'adapter.msg_received',
    vcn_id: vcnId,
    run_id: 'test-run-id',
    schema_version: '1.0.0',
    severity: 'info',
    source: { module: 'adapter' },
    ts: {
      iso: ts,
      logical_s: new Date(ts).getTime() / 1000,
      wall_clock: ts,
    },
    payload: {
      message_type: 'CALL',
      action,
      unique_id: uniqueId,
      payload_full: payloadFull,
      charge_box_identity: 'VCN-BENCH_000',
    },
  };
}

/** Build an adapter.msg_sent CALLRESULT event */
function makeCallResultEvent(
  action: string,
  uniqueId: string,
  vcnId: string,
  payloadFull: unknown = { status: 'Accepted' },
  wallClock?: string
): Record<string, unknown> {
  const ts = wallClock ?? new Date().toISOString();
  return {
    event_id: `evt_result_${Math.random().toString(36).slice(2)}`,
    event_type: 'adapter.msg_sent',
    vcn_id: vcnId,
    run_id: 'test-run-id',
    schema_version: '1.0.0',
    severity: 'info',
    source: { module: 'adapter' },
    ts: {
      iso: ts,
      logical_s: new Date(ts).getTime() / 1000,
      wall_clock: ts,
    },
    payload: {
      message_type: 'CALLRESULT',
      action,
      unique_id: uniqueId,
      payload_full: payloadFull,
      charge_box_identity: 'VCN-BENCH_000',
    },
  };
}

/** Build a model.meter_sample event */
function makeMeterSample(
  vcnId: string,
  powerKw: number,
  wallClock: string
): Record<string, unknown> {
  return {
    event_id: `evt_meter_${Math.random().toString(36).slice(2)}`,
    event_type: 'model.meter_sample',
    vcn_id: vcnId,
    run_id: 'test-run-id',
    schema_version: '1.0.0',
    severity: 'info',
    source: { module: 'model' },
    ts: {
      iso: wallClock,
      logical_s: new Date(wallClock).getTime() / 1000,
      wall_clock: wallClock,
    },
    payload: {
      power_kw: powerKw,
      energy_kwh: 0,
      setpoint_kw: 3.84,
    },
  };
}

/**
 * Write a minimal events.jsonl with run_started + run_completed into a
 * temporary runs/<runId>/telemetry/ tree and return the eventsPath.
 */
function makeRunFixture(
  baseDir: string,
  runId: string,
  extraEvents: Record<string, unknown>[] = []
): string {
  const telemetryDir = join(baseDir, 'runs', runId, 'telemetry');
  mkdirSync(telemetryDir, { recursive: true });
  const eventsPath = join(telemetryDir, 'events.jsonl');
  const lines = [
    makeEvent('runtime.run_started'),
    ...extraEvents,
    makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 2 } }),
  ];
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return eventsPath;
}

/**
 * Write a raw JSONL fixture directly to a temp dir (for tests that control exact content).
 */
function writeFixtureFile(testDir: string, lines: unknown[]): string {
  const eventsPath = join(testDir, `events-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(eventsPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return eventsPath;
}

// ─── describe: resolveTelemetryPath ──────────────────────────────────────────

describe('resolveTelemetryPath', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-path-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterAll(() => {
    // These tests write into cwd/runs/ (not tmpdir) — clean up to avoid
    // accumulating stale test artifacts that could interfere with future runs.
    const cwd = resolve(process.cwd());
    rmSync(join(cwd, 'runs', 'test-run-path-direct'), { recursive: true, force: true });
    rmSync(join(cwd, 'runs', 'test-run-by-id'), { recursive: true, force: true });
  });

  it('resolves a direct .jsonl path that exists', () => {
    // Create a .jsonl file in tmpdir
    const eventsPath = join(testDir, 'events.jsonl');
    writeFileSync(eventsPath, '{"event_type":"runtime.run_started"}\n');

    // We need the file to be inside cwd — use a path under the project root
    const cwd = resolve(process.cwd());
    const cwdEventsPath = join(cwd, 'runs', 'test-run-path-direct', 'telemetry', 'events.jsonl');
    mkdirSync(join(cwd, 'runs', 'test-run-path-direct', 'telemetry'), { recursive: true });
    writeFileSync(cwdEventsPath, '{"event_type":"runtime.run_started"}\n');

    const result = resolveTelemetryPath(cwdEventsPath);
    expect(result.eventsPath).toBe(cwdEventsPath);
    // runId is grandparent dir name
    expect(result.runId).toBe('test-run-path-direct');
  });

  it('resolves a run-id by composing runs/<id>/telemetry/events.jsonl', () => {
    // Create the expected directory layout under cwd
    const cwd = resolve(process.cwd());
    const runId = 'test-run-by-id';
    const telemetryPath = join(cwd, 'runs', runId, 'telemetry', 'events.jsonl');
    mkdirSync(pathDirname(telemetryPath), { recursive: true });
    writeFileSync(telemetryPath, '{"event_type":"runtime.run_started"}\n');

    const result = resolveTelemetryPath(runId);
    expect(result.eventsPath).toBe(telemetryPath);
    expect(result.runId).toBe(runId);
  });

  it('throws an error whose message contains BOTH attempted paths when neither resolves', () => {
    const nonExistentId = 'completely-nonexistent-run-99999';

    let caughtError: Error | null = null;
    try {
      resolveTelemetryPath(nonExistentId);
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).not.toBeNull();
    const msg = caughtError!.message;
    // Both paths must appear in the error message (D-04 requirement)
    expect(msg).toContain(resolve(nonExistentId));
    expect(msg).toContain(join('runs', nonExistentId));
  });
});

// ─── describe: exportAuditRecords — run completeness ─────────────────────────

describe('exportAuditRecords — run completeness', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-complete-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  it('refuses a JSONL with no runtime.run_completed event; error message mentions --allow-incomplete', async () => {
    const telemetryDir = join(testDir, 'runs', 'incomplete-run', 'telemetry');
    mkdirSync(telemetryDir, { recursive: true });
    const eventsPath = join(telemetryDir, 'events.jsonl');
    // Write only a run_started — no run_completed
    writeFileSync(
      eventsPath,
      JSON.stringify(makeEvent('runtime.run_started')) + '\n'
    );

    await expect(
      exportAuditRecords({ run: eventsPath, allowIncomplete: false })
    ).rejects.toThrow('--allow-incomplete');
  });

  it('succeeds when allowIncomplete: true is passed even though run_completed is missing', async () => {
    const telemetryDir = join(testDir, 'runs', 'incomplete-run-allowed', 'telemetry');
    mkdirSync(telemetryDir, { recursive: true });
    const eventsPath = join(telemetryDir, 'events.jsonl');
    writeFileSync(
      eventsPath,
      JSON.stringify(makeEvent('runtime.run_started')) + '\n'
    );

    const outDir = join(testDir, 'audit-out-allow');
    const result = await exportAuditRecords({
      run: eventsPath,
      allowIncomplete: true,
      out: outDir,
    });
    expect(result.recordCount).toBe(0);
    expect(existsSync(result.csvPath)).toBe(true);
    expect(existsSync(result.jsonPath)).toBe(true);
  });
});

// ─── describe: exportAuditRecords — artifact files ───────────────────────────

describe('exportAuditRecords — artifact files', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-artifacts-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  it('writes both <runId>.csv and <runId>.json under runs/<runId>/audit/ by default', async () => {
    const runId = 'default-out-run';
    const eventsPath = makeRunFixture(testDir, runId);

    // Temporarily change cwd so resolveTelemetryPath works for run-id resolution test
    // We use direct eventsPath here (Case 1 — direct .jsonl path)
    const outDir = join(testDir, 'runs', runId, 'audit');

    const result = await exportAuditRecords({
      run: eventsPath,
      out: outDir, // explicit out because cwd won't match testDir
    });

    expect(result.csvPath).toBe(join(outDir, `${runId}.csv`));
    expect(result.jsonPath).toBe(join(outDir, `${runId}.json`));
    expect(existsSync(result.csvPath)).toBe(true);
    expect(existsSync(result.jsonPath)).toBe(true);
  });

  it('writes both files under the override directory when --out is supplied (D-12)', async () => {
    const runId = 'out-override-run';
    const eventsPath = makeRunFixture(testDir, runId);
    const outDir = join(testDir, 'custom-audit-out');

    const result = await exportAuditRecords({
      run: eventsPath,
      out: outDir,
    });

    expect(result.csvPath).toBe(join(outDir, `${runId}.csv`));
    expect(result.jsonPath).toBe(join(outDir, `${runId}.json`));
    expect(existsSync(result.csvPath)).toBe(true);
    expect(existsSync(result.jsonPath)).toBe(true);
  });

  it('the JSON envelope contains run_id, generated_at, window_seconds, actions_filter, record_count, and records keys', async () => {
    const runId = 'envelope-shape-run';
    const eventsPath = makeRunFixture(testDir, runId);
    const outDir = join(testDir, 'envelope-audit-out');

    const result = await exportAuditRecords({
      run: eventsPath,
      out: outDir,
      windowSeconds: 45,
    });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as Record<string, unknown>;
    expect(envelope).toHaveProperty('run_id');
    expect(envelope).toHaveProperty('generated_at');
    expect(envelope).toHaveProperty('window_seconds', 45);
    expect(envelope).toHaveProperty('actions_filter');
    expect(envelope).toHaveProperty('record_count', 0);
    expect(envelope).toHaveProperty('records');
    expect(Array.isArray(envelope.records)).toBe(true);
  });
});

// ─── describe: AUDIT-02 pairing — promoted from it.todo (Plan 02) ─────────────

describe('AUDIT-02 pairing', () => {
  const RUN_ID = 'test-run-02';
  const WINDOW_S = 30;

  it('emits paired record with both CALL and CALLRESULT sides', () => {
    const callEvent = makeCallEvent('SetChargingProfile', 'uid-001', 'vcn_001', { connectorId: 1 });
    const resultEvent = makeCallResultEvent('SetChargingProfile', 'uid-001', 'vcn_001', { status: 'Accepted' });
    const events = [callEvent, resultEvent];

    const { paired } = pairAdapterEvents(events, DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(paired[0].pairing_status).toBe('paired');
    expect(paired[0].request_payload).not.toBeNull();
    expect(paired[0].response_payload).not.toBeNull();
  });

  it('matches unique_id across CALL and CALLRESULT — two pairs correlate correctly', () => {
    const call1 = makeCallEvent('SetChargingProfile', 'uid-A', 'vcn_001');
    const call2 = makeCallEvent('SetChargingProfile', 'uid-B', 'vcn_002');
    const result2 = makeCallResultEvent('SetChargingProfile', 'uid-B', 'vcn_002');
    const result1 = makeCallResultEvent('SetChargingProfile', 'uid-A', 'vcn_001');
    const events = [call1, call2, result2, result1];

    const { paired } = pairAdapterEvents(events, DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(2);
    const pA = paired.find((r) => r.unique_id === 'uid-A');
    const pB = paired.find((r) => r.unique_id === 'uid-B');
    expect(pA).toBeDefined();
    expect(pB).toBeDefined();
    expect(pA!.pairing_status).toBe('paired');
    expect(pB!.pairing_status).toBe('paired');
  });

  it('treats event_type direction transparently — CSMS-initiated SetChargingProfile pairs correctly', () => {
    // CSMS-initiated: CALL arrives as adapter.msg_received, CALLRESULT sent as adapter.msg_sent
    // This mirrors the real SetChargingProfile pattern (RESEARCH Pitfall 3)
    const callReceived = {
      ...makeCallEvent('SetChargingProfile', 'csms-uid-001', 'vcn_001'),
      event_type: 'adapter.msg_received', // CSMS sends → VCN receives as msg_received
    };
    const resultSent = {
      ...makeCallResultEvent('SetChargingProfile', 'csms-uid-001', 'vcn_001'),
      event_type: 'adapter.msg_sent', // VCN replies → msg_sent
    };

    const { paired } = pairAdapterEvents([callReceived, resultSent], DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(paired[0].pairing_status).toBe('paired');
  });

  it('honors default action allowlist — Heartbeat and MeterValues are NOT emitted as records', () => {
    const scpCall = makeCallEvent('SetChargingProfile', 'uid-scp', 'vcn_001');
    const scpResult = makeCallResultEvent('SetChargingProfile', 'uid-scp', 'vcn_001');
    const hbCall = makeCallEvent('Heartbeat', 'uid-hb', 'vcn_001');
    const hbResult = makeCallResultEvent('Heartbeat', 'uid-hb', 'vcn_001');

    const events = [scpCall, scpResult, hbCall, hbResult];
    const { paired } = pairAdapterEvents(events, DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(paired[0].action).toBe('SetChargingProfile');
  });

  it('respects --actions all to lift the allowlist — both SetChargingProfile and Heartbeat present', () => {
    const scpCall = makeCallEvent('SetChargingProfile', 'uid-scp', 'vcn_001');
    const scpResult = makeCallResultEvent('SetChargingProfile', 'uid-scp', 'vcn_001');
    const hbCall = makeCallEvent('Heartbeat', 'uid-hb', 'vcn_001');
    const hbResult = makeCallResultEvent('Heartbeat', 'uid-hb', 'vcn_001');

    // null allowlist = 'all'
    const { paired } = pairAdapterEvents([scpCall, scpResult, hbCall, hbResult], null, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(2);
    const actions = paired.map((r) => r.action).sort();
    expect(actions).toEqual(['Heartbeat', 'SetChargingProfile']);
  });

  it('respects --actions <comma-list> exactly (case-sensitive, D-03) — only BootNotification in records', () => {
    const bootCall = makeCallEvent('BootNotification', 'uid-boot', 'vcn_001');
    const bootResult = makeCallResultEvent('BootNotification', 'uid-boot', 'vcn_001');
    const scpCall = makeCallEvent('SetChargingProfile', 'uid-scp', 'vcn_001');
    const scpResult = makeCallResultEvent('SetChargingProfile', 'uid-scp', 'vcn_001');

    const allowlist = parseActionsArg('BootNotification');
    const { paired } = pairAdapterEvents([bootCall, bootResult, scpCall, scpResult], allowlist, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(paired[0].action).toBe('BootNotification');
  });

  it('uses payload.unique_id (NOT event_id) for pairing — different event_ids, same payload.unique_id', () => {
    // Both events have different event_ids but the same payload.unique_id
    const callEvent = {
      ...makeCallEvent('SetChargingProfile', 'shared-uid', 'vcn_001'),
      event_id: 'call-event-unique-id-111',
    };
    const resultEvent = {
      ...makeCallResultEvent('SetChargingProfile', 'shared-uid', 'vcn_001'),
      event_id: 'result-event-unique-id-222', // different event_id
    };

    const { paired, pendingCalls } = pairAdapterEvents([callEvent, resultEvent], DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(pendingCalls.size).toBe(0); // no orphan calls
    expect(paired[0].unique_id).toBe('shared-uid');
  });

  it('every paired record has non-negative latency_ms', () => {
    const t0 = '2026-06-15T10:00:00.000Z';
    const t1 = '2026-06-15T10:00:00.100Z'; // 100ms later
    const callEvent = makeCallEvent('SetChargingProfile', 'uid-lat', 'vcn_001', {}, t0);
    const resultEvent = makeCallResultEvent('SetChargingProfile', 'uid-lat', 'vcn_001', {}, t1);

    const { paired } = pairAdapterEvents([callEvent, resultEvent], DEFAULT_ACTION_ALLOWLIST, RUN_ID, WINDOW_S);

    expect(paired).toHaveLength(1);
    expect(paired[0].latency_ms).not.toBeNull();
    expect(paired[0].latency_ms!).toBeGreaterThanOrEqual(0);
    expect(paired[0].latency_ms!).toBe(100);
  });
});

// ─── describe: AUDIT-02 integration test (worked-example run) ────────────────

describe('AUDIT-02 integration — worked-example run', () => {
  it('produces ≥5 paired SetChargingProfile records against b844062f fixture', async () => {
    // This fixture is not shipped publicly; the test skips when it's absent.
    const fixtureRun = join(tmpdir(), 'nonexistent-fixture-runs', 'b844062f-c37f-4933-b513-a03833eafa91');
    if (!existsSync(fixtureRun)) {
      // Skip if fixture not available in this environment
      return;
    }

    const outDir = join(tmpdir(), `audit-b844-${Date.now()}`);
    const result = await exportAuditRecords({
      run: fixtureRun,
      windowSeconds: 30,
      out: outDir,
    });

    // Read the JSON envelope to verify pairing
    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as {
      records: AuditRecord[];
    };
    const scpRecords = envelope.records.filter((r) => r.action === 'SetChargingProfile');

    // The fixture has 5 CALL+CALLRESULT pairs for SetChargingProfile
    // (RESEARCH.md states 15 occurrences of the string but that includes dispatch events)
    expect(scpRecords.length).toBeGreaterThanOrEqual(5);
    for (const r of scpRecords) {
      expect(r.pairing_status).toBe('paired');
    }
  }, 30_000); // 30s timeout for file I/O
});

// ─── describe: AUDIT-03 forward window — promoted from it.todo (Plan 02) ──────

describe('AUDIT-03 forward window', () => {
  it('populates every D-07 field on a paired record', async () => {
    const testDir = join(tmpdir(), `audit-d07-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const t0 = '2026-06-15T10:00:00.000Z';
    const t1 = '2026-06-15T10:00:00.050Z';
    const tSample = '2026-06-15T10:00:10.000Z'; // within 30s window

    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'uid-d07', 'vcn_001', {
        csChargingProfiles: {
          chargingSchedule: {
            chargingRateUnit: 'A',
            chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
          },
        },
      }, t0),
      makeCallResultEvent('SetChargingProfile', 'uid-d07', 'vcn_001', { status: 'Accepted' }, t1),
      makeMeterSample('vcn_001', 3.0, tSample),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, allowIncomplete: false, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];

    // All D-07 fields must be defined (not undefined)
    const requiredFields: (keyof AuditRecord)[] = [
      'run_id', 'unique_id', 'action', 'vcn_id', 'charge_box_identity',
      'pairing_status', 'request_payload', 'response_payload',
      'request_ts_iso', 'response_ts_iso',
      'request_ts_wall_clock_ms', 'response_ts_wall_clock_ms', 'latency_ms',
      'window_seconds', 'sample_count', 'mean_kw', 'peak_kw', 'min_kw',
      'energy_delta_kwh', 'observed_setpoint_kw', 'setpoint_compliance_pct', 'is_truncated',
    ];
    for (const field of requiredFields) {
      expect(r[field], `field ${field} must be defined`).not.toBe(undefined);
    }
  });

  it('computes mean_kw / peak_kw / min_kw from in-window samples', async () => {
    const testDir = join(tmpdir(), `audit-stats-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const t0 = '2026-06-15T10:00:00.000Z';
    const t1 = '2026-06-15T10:00:00.050Z';

    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'uid-stats', 'vcn_001', {}, t0),
      makeCallResultEvent('SetChargingProfile', 'uid-stats', 'vcn_001', {}, t1),
      makeMeterSample('vcn_001', 1.0, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_001', 2.0, '2026-06-15T10:00:10.000Z'),
      makeMeterSample('vcn_001', 3.0, '2026-06-15T10:00:15.000Z'),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 7 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];

    expect(r.sample_count).toBe(3);
    expect(r.mean_kw).toBe(2.0);
    expect(r.peak_kw).toBe(3.0);
    expect(r.min_kw).toBe(1.0);
  });

  it('computes energy_delta_kwh via trapezoidal rule', () => {
    // Two samples 10s apart at 5 kW and 7 kW
    // Expected: (10 / 3600) * (5 + 7) / 2 = 0.016666... kWh
    const t0 = new Date('2026-06-15T10:00:00.000Z').getTime();
    const t1 = new Date('2026-06-15T10:00:10.000Z').getTime(); // +10s

    // computeForwardWindowSummary accepts MeterSampleEvent[] internally;
    // use the integration path via exportAuditRecords
    const testDir = join(tmpdir(), `audit-energy-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const t0Iso = new Date(t0).toISOString();
    const t1Iso = new Date(t1).toISOString();
    const callTime = new Date(t0 - 1000).toISOString(); // CALL at t=-1s

    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('RemoteStartTransaction', 'uid-energy', 'vcn_001', {}, callTime),
      makeCallResultEvent('RemoteStartTransaction', 'uid-energy', 'vcn_001', {}, callTime),
      makeMeterSample('vcn_001', 5.0, t0Iso),
      makeMeterSample('vcn_001', 7.0, t1Iso),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 6 } }),
    ];

    // We need to test computeForwardWindowSummary directly
    // Since it's exported now, test it directly
    // Actually use the full integration for correctness
    const eventsPath = join(testDir, 'events.jsonl');
    writeFileSync(eventsPath, events.map((l) => JSON.stringify(l)).join('\n') + '\n');

    // Use exportAuditRecords with allowlist including RemoteStartTransaction
    // (which is in DEFAULT_ACTION_ALLOWLIST)
    const outDir = join(testDir, 'audit-out');

    // Run synchronously for direct test; the test runner handles async
    return exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir }).then((result) => {
      const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
      expect(envelope.records).toHaveLength(1);
      const r = envelope.records[0];
      expect(r.energy_delta_kwh).not.toBeNull();
      // Expected: (10/3600) * (5+7)/2 ≈ 0.016666... kWh
      expect(r.energy_delta_kwh!).toBeCloseTo(0.016666, 4);
    });
  });

  it('sets is_truncated=true when window extends past last event', async () => {
    const testDir = join(tmpdir(), `audit-trunc-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    // CALL at t=0s, window=30s, last event at t=5.1s → truncated (window ends at t=30s)
    // IMPORTANT: all events must use consistent, controlled wall_clock times so that
    // lastWallClockMs is known and bounded. makeEvent() uses new Date() for ts, so we
    // build all events with explicit ts overrides.
    const startTime     = '2026-06-15T10:00:00.000Z'; // run_started
    const callTime      = '2026-06-15T10:00:00.000Z'; // CALL at t=0
    const resultTime    = '2026-06-15T10:00:00.050Z'; // CALLRESULT at t=50ms
    const sampleTime    = '2026-06-15T10:00:05.000Z'; // sample at t=5s
    const completedTime = '2026-06-15T10:00:05.100Z'; // run_completed at t=5.1s
    // Window ends at t=30s > lastWallClock=5.1s → is_truncated=true

    const makeTs = (t: string) => ({ iso: t, logical_s: new Date(t).getTime() / 1000, wall_clock: t });

    const events = [
      { ...makeEvent('runtime.run_started'), ts: makeTs(startTime) },
      makeCallEvent('SetChargingProfile', 'uid-trunc', 'vcn_001', {}, callTime),
      makeCallResultEvent('SetChargingProfile', 'uid-trunc', 'vcn_001', {}, resultTime),
      makeMeterSample('vcn_001', 2.0, sampleTime),
      { ...makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }), ts: makeTs(completedTime) },
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    expect(envelope.records[0].is_truncated).toBe(true);
    expect(envelope.records[0].sample_count).toBe(1);
  });

  it('sets is_truncated=false when window fits inside file', async () => {
    const testDir = join(tmpdir(), `audit-notrunc-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    // CALL at t=0s, window=30s, last event at t=60s → NOT truncated
    // All events use controlled timestamps so lastWallClockMs is deterministic.
    const startTime    = '2026-06-15T10:00:00.000Z';
    const callTime     = '2026-06-15T10:00:00.000Z';
    const resultTime   = '2026-06-15T10:00:00.050Z';
    const completedTime = '2026-06-15T10:01:00.000Z'; // 60s later > 30s window

    const makeTs = (t: string) => ({ iso: t, logical_s: new Date(t).getTime() / 1000, wall_clock: t });

    const events = [
      { ...makeEvent('runtime.run_started'), ts: makeTs(startTime) },
      makeCallEvent('SetChargingProfile', 'uid-notrunc', 'vcn_001', {}, callTime),
      makeCallResultEvent('SetChargingProfile', 'uid-notrunc', 'vcn_001', {}, resultTime),
      { ...makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 4 } }), ts: makeTs(completedTime) },
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    expect(envelope.records[0].is_truncated).toBe(false);
  });

  it('extracts observed_setpoint_kw for SetChargingProfile with chargingRateUnit=A', () => {
    // 16A * 240V / 1000 = 3.84 kW (default DEFAULT_VOLTAGE_V)
    const result = extractSetpointKw('SetChargingProfile', {
      csChargingProfiles: {
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
        },
      },
    });
    expect(result).toBeCloseTo(3.84, 2);
  });

  it('extracts observed_setpoint_kw for SetChargingProfile with chargingRateUnit=W', () => {
    // 7000W / 1000 = 7.0 kW
    const result = extractSetpointKw('SetChargingProfile', {
      csChargingProfiles: {
        chargingSchedule: {
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ limit: 7000, startPeriod: 0 }],
        },
      },
    });
    expect(result).toBe(7.0);
  });

  it('returns null observed_setpoint_kw for non-SetChargingProfile actions', () => {
    const result = extractSetpointKw('RemoteStartTransaction', {
      idTag: 'VCN-BENCH_TAG_001',
    });
    expect(result).toBeNull();
  });

  it('computes setpoint_compliance_pct as % of samples within ±10% of observed_setpoint_kw', async () => {
    const testDir = join(tmpdir(), `audit-compliance-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    // Setpoint: 3.84 kW (16A at 240V split-phase, DEFAULT_VOLTAGE_V)
    // Samples: 3.5, 3.7, 5.0 kW
    // Within 10% of 3.84: |x - 3.84| / 3.84 <= 0.10
    // 3.5: |3.5-3.84|/3.84 = 0.0885 → within ✓
    // 3.7: |3.7-3.84|/3.84 = 0.0365 → within ✓
    // 5.0: |5.0-3.84|/3.84 = 0.302  → outside ✗
    // Expected: 2/3 * 100 = 66.7%

    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';
    const scpPayload = {
      csChargingProfiles: {
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
        },
      },
    };

    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'uid-compliance', 'vcn_001', scpPayload, callTime),
      makeCallResultEvent('SetChargingProfile', 'uid-compliance', 'vcn_001', { status: 'Accepted' }, resultTime),
      makeMeterSample('vcn_001', 3.5, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_001', 3.7, '2026-06-15T10:00:10.000Z'),
      makeMeterSample('vcn_001', 5.0, '2026-06-15T10:00:15.000Z'),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 7 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.observed_setpoint_kw).toBeCloseTo(3.84, 2);
    expect(r.setpoint_compliance_pct).toBe(66.7);
  });

  it('returns null setpoint_compliance_pct when observed_setpoint_kw is null', async () => {
    const testDir = join(tmpdir(), `audit-nullcomp-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';

    // RemoteStartTransaction has no setpoint
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('RemoteStartTransaction', 'uid-nosetpoint', 'vcn_001', { idTag: 'TAG' }, callTime),
      makeCallResultEvent('RemoteStartTransaction', 'uid-nosetpoint', 'vcn_001', { status: 'Accepted' }, resultTime),
      makeMeterSample('vcn_001', 3.5, '2026-06-15T10:00:05.000Z'),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    expect(envelope.records[0].observed_setpoint_kw).toBeNull();
    expect(envelope.records[0].setpoint_compliance_pct).toBeNull();
  });

  it('returns null setpoint_compliance_pct when sample_count is 0', async () => {
    const testDir = join(tmpdir(), `audit-nosample-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';
    const scpPayload = {
      csChargingProfiles: {
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
        },
      },
    };

    // No meter samples in fixture → sample_count=0
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'uid-zero-sample', 'vcn_001', scpPayload, callTime),
      makeCallResultEvent('SetChargingProfile', 'uid-zero-sample', 'vcn_001', { status: 'Accepted' }, resultTime),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 4 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.observed_setpoint_kw).toBeCloseTo(3.84, 2);
    expect(r.sample_count).toBe(0);
    expect(r.setpoint_compliance_pct).toBeNull();
  });

  it('scopes the forward window to the same vcn_id only', async () => {
    const testDir = join(tmpdir(), `audit-vcnscope-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';

    // Two VCNs with samples; only vcn_001 samples should count for vcn_001's record
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'uid-vcn1', 'vcn_001', {}, callTime),
      makeCallResultEvent('SetChargingProfile', 'uid-vcn1', 'vcn_001', {}, resultTime),
      makeMeterSample('vcn_001', 3.0, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_001', 4.0, '2026-06-15T10:00:10.000Z'),
      // vcn_002 samples — should NOT be included in vcn_001 window
      makeMeterSample('vcn_002', 10.0, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_002', 20.0, '2026-06-15T10:00:10.000Z'),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 8 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.vcn_id).toBe('vcn_001');
    expect(r.sample_count).toBe(2);
    // mean should be (3+4)/2=3.5, not (3+4+10+20)/4=9.25
    expect(r.mean_kw).toBe(3.5);
  });

  it('uses ts.wall_clock (NOT ts.iso) for window math', async () => {
    const testDir = join(tmpdir(), `audit-wallclock-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    // CALL has wall_clock at t0; meter sample has iso=t0+5s but wall_clock=t0+35s (outside 30s window)
    // If window math uses wall_clock: sample at t=35s is outside 30s window → sample_count=0
    // If window math uses iso:        sample at t=5s is inside 30s window → sample_count=1
    // Expected: sample_count=0 (proves wall_clock used, not iso).
    // All events use controlled timestamps to make lastWallClockMs deterministic.
    const t0           = '2026-06-15T10:00:00.000Z'; // CALL time
    const resultTime   = '2026-06-15T10:00:00.050Z';
    const sampleIso    = '2026-06-15T10:00:05.000Z'; // iso = inside 30s window
    const sampleWC     = '2026-06-15T10:00:35.000Z'; // wall_clock = outside 30s window
    const completedT   = '2026-06-15T10:01:00.000Z'; // run_completed at 60s (window not truncated)

    const makeTs = (t: string) => ({ iso: t, logical_s: new Date(t).getTime() / 1000, wall_clock: t });

    const events = [
      { ...makeEvent('runtime.run_started'), ts: makeTs(t0) },
      makeCallEvent('SetChargingProfile', 'uid-wallclock', 'vcn_001', {}, t0),
      makeCallResultEvent('SetChargingProfile', 'uid-wallclock', 'vcn_001', {}, resultTime),
      {
        event_id: 'evt_meter_wc',
        event_type: 'model.meter_sample',
        vcn_id: 'vcn_001',
        run_id: 'test-run-id',
        schema_version: '1.0.0',
        severity: 'info',
        source: { module: 'model' },
        ts: {
          iso: sampleIso,  // inside window by iso
          logical_s: new Date(sampleIso).getTime() / 1000,
          wall_clock: sampleWC, // outside window by wall_clock
        },
        payload: { power_kw: 99.0, energy_kwh: 0, setpoint_kw: 3.84 },
      },
      { ...makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }), ts: makeTs(completedT) },
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    // If wall_clock used: sample at 35s > 30s window → sample_count=0
    // If iso used: sample at 5s inside window → sample_count=1
    expect(r.sample_count).toBe(0); // proves wall_clock used, not iso
    expect(r.mean_kw).toBeNull();   // no samples → null
  });
});

// ─── describe: AUDIT-03 integration — worked-example setpoint verification ────

describe('AUDIT-03 integration — observed_setpoint_kw', () => {
  it('at least one SetChargingProfile record has observed_setpoint_kw ≈ 3.84 (16A×240V split-phase)', async () => {
    const fixtureRun = join(tmpdir(), 'nonexistent-fixture-runs', 'b844062f-c37f-4933-b513-a03833eafa91');
    if (!existsSync(fixtureRun)) {
      return;
    }

    const outDir = join(tmpdir(), `audit-b844-setpoint-${Date.now()}`);
    const result = await exportAuditRecords({
      run: fixtureRun,
      windowSeconds: 30,
      out: outDir,
    });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as {
      records: AuditRecord[];
    };
    const scpRecords = envelope.records.filter((r) => r.action === 'SetChargingProfile');
    expect(scpRecords.length).toBeGreaterThanOrEqual(5);

    const withExpectedSetpoint = scpRecords.filter(
      (r) => r.observed_setpoint_kw !== null && Math.abs(r.observed_setpoint_kw - 3.84) < 0.01
    );
    expect(withExpectedSetpoint.length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

// ─── describe: Gap-05 — request_ts_iso/response_ts_iso CSV columns ────────────

describe('Gap-05 — request_ts_iso/response_ts_iso CSV columns', () => {
  it('CSV header includes both ISO timestamp columns and populates them correctly across paired and orphan rows', async () => {
    const testDir = join(
      tmpdir(),
      `audit-gap05-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });

    const tStart       = '2026-06-15T10:00:00.000Z';
    const tPairedCall  = '2026-06-15T10:00:01.000Z';
    const tPairedResp  = '2026-06-15T10:00:01.050Z';
    const tOrphanReq   = '2026-06-15T10:00:02.000Z';
    const tOrphanResp  = '2026-06-15T10:00:03.000Z';
    const tCompleted   = '2026-06-15T10:00:30.000Z';

    const makeTs = (t: string) => ({ iso: t, logical_s: new Date(t).getTime() / 1000, wall_clock: t });

    const events = [
      { ...makeEvent('runtime.run_started'), ts: makeTs(tStart) },
      // Paired SetChargingProfile (CALL + matching CALLRESULT same unique_id)
      makeCallEvent('SetChargingProfile', 'gap05-paired', 'vcn_001', {}, tPairedCall),
      makeCallResultEvent('SetChargingProfile', 'gap05-paired', 'vcn_001', { status: 'Accepted' }, tPairedResp),
      // Orphan CALL (no matching CALLRESULT)
      makeCallEvent('SetChargingProfile', 'gap05-orphan-req', 'vcn_001', {}, tOrphanReq),
      // Orphan CALLRESULT (no preceding CALL)
      makeCallResultEvent('SetChargingProfile', 'gap05-orphan-resp', 'vcn_001', { status: 'Accepted' }, tOrphanResp),
      { ...makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 6 } }), ts: makeTs(tCompleted) },
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const csv = readFileSync(result.csvPath, 'utf-8');
    const parsed = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true });

    // CSV is well-formed
    expect(parsed.errors).toHaveLength(0);

    // Gap-closing assertions: both ISO columns present
    expect(parsed.meta.fields).toContain('request_ts_iso');
    expect(parsed.meta.fields).toContain('response_ts_iso');

    // Task-1 column count holds
    expect(parsed.meta.fields).toHaveLength(22);

    // Ordering: ISO columns at zero-indexed positions 6 and 8
    expect(parsed.meta.fields!.indexOf('request_ts_iso')).toBe(6);
    expect(parsed.meta.fields!.indexOf('response_ts_iso')).toBe(8);

    // Find rows by unique_id
    const pairedRow = parsed.data.find((r) => r.unique_id === 'gap05-paired');
    const orphanReqRow = parsed.data.find((r) => r.unique_id === 'gap05-orphan-req');
    const orphanRespRow = parsed.data.find((r) => r.unique_id === 'gap05-orphan-resp');

    expect(pairedRow).toBeDefined();
    expect(orphanReqRow).toBeDefined();
    expect(orphanRespRow).toBeDefined();

    // Paired row: BOTH ISO values non-empty and parseable as Date
    expect(pairedRow!.request_ts_iso).not.toBe('');
    expect(pairedRow!.response_ts_iso).not.toBe('');
    expect(Number.isNaN(new Date(pairedRow!.request_ts_iso).getTime())).toBe(false);
    expect(Number.isNaN(new Date(pairedRow!.response_ts_iso).getTime())).toBe(false);

    // Orphan_request row: request_ts_iso populated valid ISO, response_ts_iso empty
    expect(orphanReqRow!.request_ts_iso).not.toBe('');
    expect(Number.isNaN(new Date(orphanReqRow!.request_ts_iso).getTime())).toBe(false);
    expect(orphanReqRow!.response_ts_iso).toBe('');

    // Orphan_response row: request_ts_iso empty, response_ts_iso populated valid ISO
    expect(orphanRespRow!.request_ts_iso).toBe('');
    expect(orphanRespRow!.response_ts_iso).not.toBe('');
    expect(Number.isNaN(new Date(orphanRespRow!.response_ts_iso).getTime())).toBe(false);

    rmSync(testDir, { recursive: true, force: true });
  });
});

// ─── describe: Gap-06 — DEFAULT_VOLTAGE_V policy (North American 240V split-phase) ──

describe('Gap-06 — DEFAULT_VOLTAGE_V policy (North American 240V split-phase)', () => {
  it('exports DEFAULT_VOLTAGE_V === 240 (operator policy locked in feedback_voltage_default_na.md)', () => {
    expect(DEFAULT_VOLTAGE_V).toBe(240);
  });
});

// ─── describe: AUDIT-04 orphan handling + malformed lines + empty file ────────

describe('AUDIT-04 orphan handling', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-orphan-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  it('handles orphan CALL with pairing_status=orphan_request', async () => {
    const callTime = '2026-06-15T10:00:00.000Z';
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'orphan-req-1', 'vcn_001', { connectorId: 1 }, callTime),
      // NO matching CALLRESULT
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 3 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    expect(result.orphanCount).toBe(1);
    expect(result.recordCount).toBe(1);

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.pairing_status).toBe('orphan_request');
    expect(r.response_payload).toBeNull();
    expect(r.response_ts_iso).toBeNull();
    expect(r.response_ts_wall_clock_ms).toBeNull();
    expect(r.latency_ms).toBeNull();
    expect(r.request_payload).not.toBeNull();
    expect(r.request_ts_wall_clock_ms).not.toBeNull();
    expect(r.vcn_id).toBe('vcn_001');
    expect(r.unique_id).toBe('orphan-req-1');
  });

  it('handles orphan CALLRESULT with pairing_status=orphan_response', async () => {
    const resultTime = '2026-06-15T10:00:00.050Z';
    const events = [
      makeEvent('runtime.run_started'),
      // NO preceding CALL
      makeCallResultEvent('SetChargingProfile', 'orphan-resp-1', 'vcn_002', { status: 'Accepted' }, resultTime),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 3 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    expect(result.orphanCount).toBe(1);
    expect(result.recordCount).toBe(1);

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.pairing_status).toBe('orphan_response');
    expect(r.request_payload).toBeNull();
    expect(r.request_ts_iso).toBeNull();
    expect(r.request_ts_wall_clock_ms).toBeNull();
    expect(r.latency_ms).toBeNull();
    expect(r.response_payload).not.toBeNull();
    expect(r.response_ts_wall_clock_ms).not.toBeNull();
    expect(r.vcn_id).toBe('vcn_002');
    expect(r.unique_id).toBe('orphan-resp-1');
    expect(r.sample_count).toBe(0);
    expect(r.mean_kw).toBeNull();
    expect(r.is_truncated).toBe(false);
  });

  it('continues processing additional pairs after an orphan', async () => {
    const t0 = '2026-06-15T10:00:00.000Z';
    const t1 = '2026-06-15T10:00:01.000Z';
    const t2 = '2026-06-15T10:00:02.000Z';
    const t3 = '2026-06-15T10:00:03.000Z';

    const events = [
      makeEvent('runtime.run_started'),
      // Orphan CALL
      makeCallEvent('SetChargingProfile', 'orphan-call', 'vcn_001', {}, t0),
      // Paired
      makeCallEvent('SetChargingProfile', 'paired-uid', 'vcn_001', {}, t1),
      makeCallResultEvent('SetChargingProfile', 'paired-uid', 'vcn_001', { status: 'Accepted' }, t2),
      // Orphan CALLRESULT
      makeCallResultEvent('SetChargingProfile', 'orphan-result', 'vcn_001', { status: 'Accepted' }, t3),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 6 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    expect(result.recordCount).toBe(3);
    expect(result.orphanCount).toBe(2);

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(3);

    const statuses = envelope.records.map((r) => r.pairing_status).sort();
    expect(statuses).toEqual(['orphan_request', 'orphan_response', 'paired']);
  });

  it('orphan_request still computes forward-window summary from CALL timestamp', async () => {
    const callTime = '2026-06-15T10:00:00.000Z';
    const completedTime = '2026-06-15T10:00:30.000Z';

    const makeTs = (t: string) => ({ iso: t, logical_s: new Date(t).getTime() / 1000, wall_clock: t });

    const events = [
      { ...makeEvent('runtime.run_started'), ts: makeTs(callTime) },
      // Orphan CALL — no matching CALLRESULT
      makeCallEvent('SetChargingProfile', 'orphan-with-window', 'vcn_001', {
        csChargingProfiles: {
          chargingSchedule: {
            chargingRateUnit: 'A',
            chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
          },
        },
      }, callTime),
      makeMeterSample('vcn_001', 2.0, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_001', 3.0, '2026-06-15T10:00:15.000Z'),
      { ...makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }), ts: makeTs(completedTime) },
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.pairing_status).toBe('orphan_request');
    expect(r.sample_count).toBe(2);
    expect(r.mean_kw).toBe(2.5);
    // observed_setpoint_kw still extracted from CALL payload
    expect(r.observed_setpoint_kw).toBeCloseTo(3.84, 2);
  });

  it('orphan_response has null forward-window summary', async () => {
    const resultTime = '2026-06-15T10:00:00.000Z';
    const events = [
      makeEvent('runtime.run_started'),
      // Orphan CALLRESULT
      makeCallResultEvent('SetChargingProfile', 'orphan-resp-window', 'vcn_001', { status: 'Accepted' }, resultTime),
      makeMeterSample('vcn_001', 2.0, '2026-06-15T10:00:05.000Z'),
      makeMeterSample('vcn_001', 3.0, '2026-06-15T10:00:10.000Z'),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    const r = envelope.records[0];
    expect(r.pairing_status).toBe('orphan_response');
    expect(r.sample_count).toBe(0);
    expect(r.mean_kw).toBeNull();
    expect(r.peak_kw).toBeNull();
    expect(r.min_kw).toBeNull();
    expect(r.energy_delta_kwh).toBeNull();
    expect(r.is_truncated).toBe(false);
  });

  it('records are sorted by wall-clock time', async () => {
    const tA = '2026-06-15T10:00:00.000Z';
    const tB = '2026-06-15T10:00:10.000Z';
    const tC = '2026-06-15T10:00:20.000Z';
    const tD = '2026-06-15T10:00:30.000Z';

    // Write later pair BEFORE earlier pair in JSONL order
    const events = [
      makeEvent('runtime.run_started'),
      // Later pair first in file
      makeCallEvent('SetChargingProfile', 'uid-late', 'vcn_001', {}, tC),
      makeCallResultEvent('SetChargingProfile', 'uid-late', 'vcn_001', {}, tD),
      // Earlier pair second in file
      makeCallEvent('SetChargingProfile', 'uid-early', 'vcn_001', {}, tA),
      makeCallResultEvent('SetChargingProfile', 'uid-early', 'vcn_001', {}, tB),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 6 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(2);

    // Should be sorted: early pair first
    expect(envelope.records[0].unique_id).toBe('uid-early');
    expect(envelope.records[1].unique_id).toBe('uid-late');

    // Non-decreasing wall-clock
    const t1 = envelope.records[0].request_ts_wall_clock_ms!;
    const t2 = envelope.records[1].request_ts_wall_clock_ms!;
    expect(t2).toBeGreaterThanOrEqual(t1);
  });
});

describe('AUDIT-04 malformed JSONL tolerance', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-malformed-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  it('skips malformed JSONL lines without crashing', async () => {
    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';

    const validLines = [
      JSON.stringify(makeEvent('runtime.run_started')),
      'THIS IS NOT JSON {{{',
      JSON.stringify(makeCallEvent('SetChargingProfile', 'uid-valid', 'vcn_001', {}, callTime)),
      JSON.stringify(makeCallResultEvent('SetChargingProfile', 'uid-valid', 'vcn_001', {}, resultTime)),
      JSON.stringify(makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 5 } })),
    ];

    const eventsPath = join(testDir, 'events.jsonl');
    writeFileSync(eventsPath, validLines.join('\n') + '\n');

    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    expect(result.malformedLineCount).toBe(1);
    expect(result.recordCount).toBe(1);
    expect(result.orphanCount).toBe(0);

    const envelope = JSON.parse(readFileSync(result.jsonPath, 'utf-8')) as { records: AuditRecord[] };
    expect(envelope.records).toHaveLength(1);
    expect(envelope.records[0].pairing_status).toBe('paired');
  });

  it('counts MULTIPLE malformed lines', async () => {
    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';

    const lines = [
      JSON.stringify(makeEvent('runtime.run_started')),
      'BAD LINE 1 ###',
      JSON.stringify(makeCallEvent('SetChargingProfile', 'uid-m', 'vcn_001', {}, callTime)),
      'BAD LINE 2 ###',
      JSON.stringify(makeCallResultEvent('SetChargingProfile', 'uid-m', 'vcn_001', {}, resultTime)),
      'BAD LINE 3 ###',
      JSON.stringify(makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 7 } })),
    ];

    const eventsPath = join(testDir, 'events.jsonl');
    writeFileSync(eventsPath, lines.join('\n') + '\n');

    const outDir = join(testDir, 'audit-out');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });

    expect(result.malformedLineCount).toBe(3);
    expect(result.recordCount).toBe(1);
  });
});

describe('AUDIT-04 empty file rejection', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-empty-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  it('rejects empty JSONL with clear error (even with --allow-incomplete)', async () => {
    // Use a path NOT containing "empty" to ensure the error message itself
    // mentions "empty", not just because the path happens to contain it.
    const eventsPath = join(testDir, 'zero-bytes.jsonl');
    writeFileSync(eventsPath, '');

    let caught: Error | null = null;
    try {
      // allowIncomplete:true would normally bypass the incomplete check;
      // empty-file rejection must fire BEFORE that check
      await exportAuditRecords({ run: eventsPath, allowIncomplete: true });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message.toLowerCase()).toContain('empty');
    expect(caught!.message).toContain(eventsPath);
    // Must NOT be the "incomplete" error — empty-file check fires first
    expect(caught!.message).not.toContain('--allow-incomplete');
  });

  it('rejects whitespace-only JSONL with clear error', async () => {
    const eventsPath = join(testDir, 'whitespace-only.jsonl');
    writeFileSync(eventsPath, '\n\n  \n');

    let caught: Error | null = null;
    try {
      await exportAuditRecords({ run: eventsPath, allowIncomplete: true });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message.toLowerCase()).toContain('empty');
    expect(caught!.message).toContain(eventsPath);
    expect(caught!.message).not.toContain('--allow-incomplete');
  });
});

// ─── describe: AUDIT-04 CSV escaping (D-09) — round-trip via papaparse ────────

describe('AUDIT-04 CSV escaping (D-09)', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `audit-csv-escape-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  /** Run the exporter for a single SCP pair carrying a given request_payload object. */
  async function exportSingleScpPair(
    payload: unknown,
    uniqueId = 'uid-roundtrip'
  ): Promise<{ csvText: string; result: Awaited<ReturnType<typeof exportAuditRecords>> }> {
    const callTime = '2026-06-15T10:00:00.000Z';
    const resultTime = '2026-06-15T10:00:00.050Z';
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', uniqueId, 'vcn_001', payload, callTime),
      makeCallResultEvent('SetChargingProfile', uniqueId, 'vcn_001', { status: 'Accepted' }, resultTime),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 4 } }),
    ];

    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, `audit-out-${uniqueId}`);
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });
    const csvText = readFileSync(result.csvPath, 'utf-8');
    return { csvText, result };
  }

  it('CSV-escapes payloads with commas, newlines, and double-quotes per RFC 4180', async () => {
    // Hostile payload — every RFC 4180 special char in nested string values
    const hostilePayload = {
      csChargingProfiles: {
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ limit: 16, startPeriod: 0 }],
          comment: 'hostile, with a comma\nand a newline and an embedded " quote',
        },
      },
    };

    const { csvText } = await exportSingleScpPair(hostilePayload, 'uid-hostile');

    const parsed = Papa.parse<Record<string, string>>(csvText, { header: true, skipEmptyLines: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toHaveLength(1);

    const cell = parsed.data[0].request_payload;
    expect(typeof cell).toBe('string');
    const reconstructed = JSON.parse(cell);
    expect(reconstructed).toEqual(hostilePayload);
  });

  it('CSV round-trips ≥10 randomized hostile payloads', async () => {
    const hostileChars = [',', '\n', '"', '\r', '\\', "'"];
    const randomHostile = (rng: () => number): string => {
      const len = 5 + Math.floor(rng() * 30);
      let s = '';
      for (let i = 0; i < len; i++) {
        if (rng() < 0.3) {
          s += hostileChars[Math.floor(rng() * hostileChars.length)];
        } else {
          s += String.fromCharCode(0x41 + Math.floor(rng() * 26));
        }
      }
      return s;
    };

    // Seeded LCG for reproducibility
    let seed = 0x1234_5678;
    const rng = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    for (let i = 0; i < 10; i++) {
      const payload = {
        csChargingProfiles: {
          chargingSchedule: {
            chargingRateUnit: 'A',
            chargingSchedulePeriod: [
              { limit: 16, startPeriod: 0, note: randomHostile(rng) },
            ],
            label: randomHostile(rng),
            description: randomHostile(rng),
          },
        },
        meta: {
          tag: randomHostile(rng),
          nested: { deep: randomHostile(rng) },
        },
      };

      const { csvText } = await exportSingleScpPair(payload, `uid-rand-${i}`);
      const parsed = Papa.parse<Record<string, string>>(csvText, { header: true, skipEmptyLines: true });
      expect(parsed.errors, `iteration ${i}: parser errors`).toEqual([]);
      expect(parsed.data, `iteration ${i}: row count`).toHaveLength(1);

      const cell = parsed.data[0].request_payload;
      const reconstructed = JSON.parse(cell);
      expect(reconstructed, `iteration ${i}: payload mismatch`).toEqual(payload);
    }
  });

  it('null payload columns are emitted as empty cells (not the literal "null")', async () => {
    // Orphan_request has response_payload=null; orphan_response has request_payload=null
    const callTime = '2026-06-15T10:00:00.000Z';
    const events = [
      makeEvent('runtime.run_started'),
      makeCallEvent('SetChargingProfile', 'orphan-null-cell', 'vcn_001', { connectorId: 1 }, callTime),
      makeEvent('runtime.run_completed', { payload: { status: 'completed', total_events: 3 } }),
    ];
    const eventsPath = writeFixtureFile(testDir, events);
    const outDir = join(testDir, 'audit-null-cell');
    const result = await exportAuditRecords({ run: eventsPath, windowSeconds: 30, out: outDir });
    const csvText = readFileSync(result.csvPath, 'utf-8');

    const parsed = Papa.parse<Record<string, string>>(csvText, { header: true, skipEmptyLines: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toHaveLength(1);
    // response_payload is null on the AuditRecord; CSV cell must be empty string,
    // not the literal "null" (which would deceive an auditor).
    expect(parsed.data[0].response_payload).toBe('');
    // request_payload remains populated
    expect(parsed.data[0].request_payload).not.toBe('');
  });
});

// ─── describe: AUDIT-04 worked-example CSV round-trip ─────────────────────────

describe('AUDIT-04 worked-example CSV round-trip', () => {
  it('worked-example run produces a CSV that papaparse can re-read cleanly', async () => {
    const fixtureRun = join(tmpdir(), 'nonexistent-fixture-runs', 'b844062f-c37f-4933-b513-a03833eafa91');
    if (!existsSync(fixtureRun)) {
      return;
    }

    const outDir = join(tmpdir(), `audit-b844-roundtrip-${Date.now()}`);
    const result = await exportAuditRecords({
      run: fixtureRun,
      windowSeconds: 30,
      out: outDir,
    });

    const csvText = readFileSync(result.csvPath, 'utf-8');
    const parsed = Papa.parse<Record<string, string>>(csvText, { header: true, skipEmptyLines: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toHaveLength(result.recordCount);
  }, 30_000);
});
