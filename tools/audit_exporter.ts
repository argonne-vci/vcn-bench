// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Audit-Record Exporter — Phase 16 Plans 01-02
 *
 * Exports per-control-action audit records from a completed VCN-BENCH run.
 * Reads `runs/<run-id>/telemetry/events.jsonl` and writes:
 *   runs/<run-id>/audit/<run-id>.csv
 *   runs/<run-id>/audit/<run-id>.json
 *
 * Plan 01: scaffold (path resolution, completeness check, CSV/JSON shell)
 * Plan 02: CALL/CALLRESULT pairing (AUDIT-02) + forward-window math (AUDIT-03)
 * Plan 03: orphan handling + CSV-escape hardening (AUDIT-04)
 */

import { createReadStream, writeFileSync, mkdirSync, existsSync } from 'fs';
import { createInterface } from 'readline';
import { join, resolve, basename, dirname } from 'path';
import { stringify } from 'csv-stringify/sync';
import { EventTypes } from '../core/contracts/telemetry_events.js';

// ─── Public Types ─────────────────────────────────────────────────────────────

export interface AuditExportResult {
  csvPath: string;
  jsonPath: string;
  recordCount: number;
  orphanCount: number;
  malformedLineCount: number;
}

export interface AuditExportOptions {
  run: string;
  actions?: string;
  windowSeconds?: number;
  out?: string;
  allowIncomplete?: boolean;
}

/**
 * Full per-record shape (D-07 + AUDIT-03 fields).
 * All fields are present on every record; unresolvable fields are null.
 */
export interface AuditRecord {
  run_id: string;
  unique_id: string;
  action: string;
  vcn_id: string | null;
  charge_box_identity: string | null;
  pairing_status: 'paired' | 'orphan_request' | 'orphan_response';
  request_payload: unknown | null;
  response_payload: unknown | null;
  request_ts_iso: string | null;
  response_ts_iso: string | null;
  request_ts_wall_clock_ms: number | null;
  response_ts_wall_clock_ms: number | null;
  latency_ms: number | null;
  window_seconds: number;
  sample_count: number;
  mean_kw: number | null;
  peak_kw: number | null;
  min_kw: number | null;
  energy_delta_kwh: number | null;
  observed_setpoint_kw: number | null;
  setpoint_compliance_pct: number | null;
  is_truncated: boolean;
}

// ─── Column Ordering ──────────────────────────────────────────────────────────

/**
 * Stable CSV column ordering — 22 entries (D-07). ISO timestamps precede their
 * wall_clock_ms siblings so a left-to-right reader sees the human-readable form
 * first; consumed by csv-stringify in `exportAuditRecords`.
 */
export const AUDIT_CSV_COLUMNS = [
  'run_id',
  'vcn_id',
  'charge_box_identity',
  'action',
  'unique_id',
  'pairing_status',
  'request_ts_iso',
  'request_ts_wall_clock_ms',
  'response_ts_iso',
  'response_ts_wall_clock_ms',
  'latency_ms',
  'request_payload',
  'response_payload',
  'window_seconds',
  'sample_count',
  'mean_kw',
  'peak_kw',
  'min_kw',
  'energy_delta_kwh',
  'observed_setpoint_kw',
  'setpoint_compliance_pct',
  'is_truncated',
];

/**
 * Default OCPP control-action allowlist (D-01).
 * Heartbeat / MeterValues / StatusNotification / etc. are excluded by default.
 * Frozen so callers cannot mutate it.
 */
export const DEFAULT_ACTION_ALLOWLIST: ReadonlySet<string> = Object.freeze(
  new Set([
    'SetChargingProfile',
    'ClearChargingProfile',
    'RemoteStartTransaction',
    'RemoteStopTransaction',
    'UnlockConnector',
    'ChangeAvailability',
    'ChangeConfiguration',
    'Reset',
    'TriggerMessage',
  ])
);

// ─── Path Resolution ──────────────────────────────────────────────────────────

/**
 * Resolve `arg` to an absolute telemetry file path + run id.
 *
 * Resolution order (D-04):
 * 1. If `arg` ends in `.jsonl` and exists → direct telemetry path;
 *    derive runId from grandparent directory name.
 * 1b. If `arg` is a directory containing telemetry/events.jsonl → use it.
 * 2. Else resolve as `runs/<arg>/telemetry/events.jsonl` under cwd.
 * 3. Else throw with both attempted paths in the message.
 *
 * Path-traversal guard (T-16-01-01): resolved path must start with cwd (Case 2 only).
 */
export function resolveTelemetryPath(arg: string): { eventsPath: string; runId: string } {
  const cwd = resolve(process.cwd());

  // Case 1: direct .jsonl path — user provides absolute or relative path to an existing file.
  // No project-root guard here: T-16-01-02 accepts that an operator can point at any file
  // (they already have shell read access). The guard only applies to Case 2 (run-id path).
  if (arg.endsWith('.jsonl')) {
    const direct = resolve(arg);
    if (existsSync(direct)) {
      // derive runId from grandparent dir name (runs/<runId>/telemetry/events.jsonl)
      const runId = basename(dirname(dirname(direct)));
      return { eventsPath: direct, runId };
    }
  }

  // Case 1b: `arg` is a directory path containing telemetry/events.jsonl
  // (handles both `runs/<id>` and bare `<id>` when passed as a relative path with slashes).
  // No project-root guard here — same rationale as Case 1 (T-16-01-02): an operator
  // invoking the CLI already has shell read access to any path they can specify.
  const directDir = resolve(arg);
  const directDirCandidate = join(directDir, 'telemetry', 'events.jsonl');
  if (existsSync(directDirCandidate)) {
    return { eventsPath: directDirCandidate, runId: basename(directDir) };
  }

  // Case 2: treat as bare run id; compose standard path under cwd/runs/<id>/telemetry/events.jsonl.
  // Path-traversal guard (T-16-01-01): the composed path must stay inside the project root.
  const candidate = resolve(cwd, 'runs', arg, 'telemetry', 'events.jsonl');
  if (!candidate.startsWith(cwd + '/') && candidate !== cwd) {
    throw new Error(`Refusing path outside project root: ${candidate}`);
  }
  if (existsSync(candidate)) {
    return { eventsPath: candidate, runId: arg };
  }

  // Case 3: nothing resolved — error with both attempted paths
  const directAttempt = resolve(arg);
  throw new Error(
    `Could not resolve telemetry file. Attempted paths:\n` +
    `  (1) Direct path:  ${directAttempt}\n` +
    `  (2) Run-id path:  ${candidate}`
  );
}

// ─── Run Completeness ─────────────────────────────────────────────────────────

/**
 * Assert that the event stream contains a runtime.run_completed event.
 * Throws unless allowIncomplete is true.
 */
export function assertRunComplete(
  events: unknown[],
  eventsPath: string,
  allowIncomplete: boolean | undefined
): void {
  const complete = events.some(
    (e: unknown) =>
      typeof e === 'object' &&
      e !== null &&
      (e as Record<string, unknown>).event_type === EventTypes.RUNTIME_RUN_COMPLETED
  );
  if (!complete && !allowIncomplete) {
    throw new Error(
      `Run is incomplete: no ${EventTypes.RUNTIME_RUN_COMPLETED} event found in ${eventsPath}. ` +
      `Pass --allow-incomplete to override.`
    );
  }
}

// ─── Actions Filter ───────────────────────────────────────────────────────────

/**
 * Parse the --actions CLI argument (D-02 / D-03).
 *
 * Returns:
 * - `DEFAULT_ACTION_ALLOWLIST` when arg is undefined or empty string
 * - `null` (sentinel = "match every action") when arg === 'all'
 * - `new Set(arg.split(',').map(s => s.trim()))` otherwise
 *
 * Throws on empty entries in a comma-separated list.
 */
export function parseActionsArg(arg?: string): ReadonlySet<string> | null {
  if (!arg || arg.trim() === '') {
    return DEFAULT_ACTION_ALLOWLIST;
  }
  if (arg.trim() === 'all') {
    return null; // sentinel: match everything
  }
  const parts = arg.split(',').map((s) => s.trim());
  for (const part of parts) {
    if (part === '') {
      throw new Error(
        `Invalid --actions value: empty entry in comma-separated list: "${arg}". ` +
        `Each action name must be a non-empty string.`
      );
    }
  }
  return new Set(parts);
}

// ─── Telemetry Event Accessors ────────────────────────────────────────────────

/** Typed view of an adapter OCPP message event payload. */
interface AdapterPayload {
  unique_id: string;
  action: string;
  message_type: 'CALL' | 'CALLRESULT' | 'CALLERROR';
  payload_full: unknown;
  charge_box_identity?: string;
}

/** Typed view of a telemetry event (minimal fields accessed by exporter). */
interface TelemetryEvent {
  event_type: string;
  vcn_id?: string | null;
  ts: { iso: string; wall_clock: string; logical_s?: number };
  payload?: Record<string, unknown>;
}

/** Typed view of a model.meter_sample event. */
interface MeterSampleEvent {
  event_type: string;
  vcn_id: string;
  ts: { iso: string; wall_clock: string; logical_s?: number };
  payload: { power_kw: number; energy_kwh?: number; setpoint_kw?: number };
}

function isAdapterEvent(e: unknown): e is TelemetryEvent & { payload: AdapterPayload } {
  if (typeof e !== 'object' || e === null) return false;
  const ev = e as Record<string, unknown>;
  const et = ev.event_type;
  if (et !== EventTypes.ADAPTER_MSG_SENT && et !== EventTypes.ADAPTER_MSG_RECEIVED) return false;
  const p = ev.payload as Record<string, unknown> | undefined;
  if (!p) return false;
  return (
    typeof p.unique_id === 'string' &&
    typeof p.action === 'string' &&
    typeof p.message_type === 'string'
  );
}

function isMeterSampleEvent(e: unknown): e is MeterSampleEvent {
  if (typeof e !== 'object' || e === null) return false;
  const ev = e as Record<string, unknown>;
  if (ev.event_type !== EventTypes.MODEL_METER_SAMPLE) return false;
  if (typeof ev.vcn_id !== 'string') return false;
  const p = ev.payload as Record<string, unknown> | undefined;
  if (!p || typeof p.power_kw !== 'number') return false;
  const ts = ev.ts as Record<string, unknown> | undefined;
  if (!ts || typeof ts.wall_clock !== 'string') return false;
  return true;
}

// ─── CALL/CALLRESULT Pairing (AUDIT-02) ──────────────────────────────────────

export interface PairingResult {
  paired: AuditRecord[];
  pendingCalls: Map<string, TelemetryEvent & { payload: AdapterPayload }>;
  orphanResponses: Array<TelemetryEvent & { payload: AdapterPayload }>;
}

/**
 * Pair adapter CALL events with CALLRESULT/CALLERROR events via payload.unique_id.
 *
 * Direction is transparent — the function only branches on payload.message_type,
 * not on event_type (adapter.msg_sent vs adapter.msg_received).
 *
 * AUDIT-02: pairing key is payload.unique_id (NOT event_id — see RESEARCH Pitfall 1).
 *
 * Returns:
 * - `paired`: fully-paired AuditRecord array with window fields initialized to safe defaults
 * - `pendingCalls`: remaining unmatched CALL events (Plan 03 emits these as orphan_request)
 * - `orphanResponses`: CALLRESULT/CALLERROR events with no matching CALL (Plan 03 handles these)
 *
 * @param events      Array of raw telemetry events
 * @param allowlist   Set of action names to include, or null for "all" (D-02)
 * @param runId       Run ID to stamp on each record
 * @param windowSeconds  Default value to pre-fill the window_seconds field
 */
export function pairAdapterEvents(
  events: unknown[],
  allowlist: ReadonlySet<string> | null,
  runId: string,
  windowSeconds: number
): PairingResult {
  const pending = new Map<string, TelemetryEvent & { payload: AdapterPayload }>();
  const paired: AuditRecord[] = [];
  const orphanResponses: Array<TelemetryEvent & { payload: AdapterPayload }> = [];

  for (const event of events) {
    if (!isAdapterEvent(event)) continue;

    const p = event.payload as AdapterPayload;

    // Check allowlist — null means "all", set means must contain the action
    if (allowlist !== null && !allowlist.has(p.action)) continue;

    if (p.message_type === 'CALL') {
      // Store CALL side keyed by unique_id
      pending.set(p.unique_id, event as TelemetryEvent & { payload: AdapterPayload });
    } else if (p.message_type === 'CALLRESULT' || p.message_type === 'CALLERROR') {
      const callEvent = pending.get(p.unique_id);
      if (callEvent) {
        // Found a matching CALL — emit paired record
        pending.delete(p.unique_id);
        const record = buildPairedRecord(callEvent, event as TelemetryEvent & { payload: AdapterPayload }, runId, windowSeconds);
        paired.push(record);
      } else {
        // Orphan CALLRESULT — Plan 03 will handle; collected for caller
        orphanResponses.push(event as TelemetryEvent & { payload: AdapterPayload });
      }
    }
    // Unknown message_type: skip silently
  }

  return { paired, pendingCalls: pending, orphanResponses };
}

/**
 * Construct an orphan_request AuditRecord from an unpaired CALL event.
 * Response-side fields are null. Window summary is still computable from the
 * CALL timestamp and is filled in by the main pipeline.
 */
function buildOrphanRequestRecord(
  callEvent: TelemetryEvent & { payload: AdapterPayload },
  runId: string,
  windowSeconds: number
): AuditRecord {
  const callPayload = callEvent.payload;
  const requestMs = callEvent.ts?.wall_clock
    ? new Date(callEvent.ts.wall_clock).getTime()
    : null;

  return {
    run_id: runId,
    unique_id: callPayload.unique_id,
    action: callPayload.action,
    vcn_id: (callEvent.vcn_id ?? null) as string | null,
    charge_box_identity: (callPayload.charge_box_identity ?? null) as string | null,
    pairing_status: 'orphan_request',
    request_payload: callPayload.payload_full ?? null,
    response_payload: null,
    request_ts_iso: callEvent.ts?.iso ?? null,
    response_ts_iso: null,
    request_ts_wall_clock_ms: requestMs,
    response_ts_wall_clock_ms: null,
    latency_ms: null,
    window_seconds: windowSeconds,
    sample_count: 0,
    mean_kw: null,
    peak_kw: null,
    min_kw: null,
    energy_delta_kwh: null,
    observed_setpoint_kw: null,
    setpoint_compliance_pct: null,
    is_truncated: false,
  };
}

/**
 * Construct an orphan_response AuditRecord from an unpaired CALLRESULT/CALLERROR.
 * Request-side fields are null. Window summary cannot be computed without a
 * request timestamp — sample_count=0 and kW fields null.
 */
function buildOrphanResponseRecord(
  resultEvent: TelemetryEvent & { payload: AdapterPayload },
  runId: string,
  windowSeconds: number
): AuditRecord {
  const resultPayload = resultEvent.payload;
  const responseMs = resultEvent.ts?.wall_clock
    ? new Date(resultEvent.ts.wall_clock).getTime()
    : null;

  return {
    run_id: runId,
    unique_id: resultPayload.unique_id,
    action: resultPayload.action,
    vcn_id: (resultEvent.vcn_id ?? null) as string | null,
    charge_box_identity: (resultPayload.charge_box_identity ?? null) as string | null,
    pairing_status: 'orphan_response',
    request_payload: null,
    response_payload: resultPayload.payload_full ?? null,
    request_ts_iso: null,
    response_ts_iso: resultEvent.ts?.iso ?? null,
    request_ts_wall_clock_ms: null,
    response_ts_wall_clock_ms: responseMs,
    latency_ms: null,
    window_seconds: windowSeconds,
    sample_count: 0,
    mean_kw: null,
    peak_kw: null,
    min_kw: null,
    energy_delta_kwh: null,
    observed_setpoint_kw: null,
    setpoint_compliance_pct: null,
    is_truncated: false,
  };
}

/**
 * Construct a paired AuditRecord from a CALL event and its matching CALLRESULT.
 * Summary fields (sample_count, mean_kw, etc.) are initialized to safe defaults;
 * Task 2 / computeForwardWindowSummary will overwrite them.
 */
function buildPairedRecord(
  callEvent: TelemetryEvent & { payload: AdapterPayload },
  resultEvent: TelemetryEvent & { payload: AdapterPayload },
  runId: string,
  windowSeconds: number
): AuditRecord {
  const callPayload = callEvent.payload;
  const resultPayload = resultEvent.payload;

  // Wall-clock timestamps for latency (NOT ts.iso — RESEARCH Pitfall 2)
  const requestMs = callEvent.ts?.wall_clock
    ? new Date(callEvent.ts.wall_clock).getTime()
    : null;
  const responseMs = resultEvent.ts?.wall_clock
    ? new Date(resultEvent.ts.wall_clock).getTime()
    : null;

  const latencyMs =
    requestMs !== null && responseMs !== null ? responseMs - requestMs : null;

  return {
    run_id: runId,
    unique_id: callPayload.unique_id,
    action: callPayload.action,
    vcn_id: (callEvent.vcn_id ?? null) as string | null,
    charge_box_identity: (callPayload.charge_box_identity ?? null) as string | null,
    pairing_status: 'paired',
    request_payload: callPayload.payload_full ?? null,
    response_payload: resultPayload.payload_full ?? null,
    request_ts_iso: callEvent.ts?.iso ?? null,
    response_ts_iso: resultEvent.ts?.iso ?? null,
    request_ts_wall_clock_ms: requestMs,
    response_ts_wall_clock_ms: responseMs,
    latency_ms: latencyMs,
    // Forward-window summary defaults (Task 2 fills these with real values)
    window_seconds: windowSeconds,
    sample_count: 0,
    mean_kw: null,
    peak_kw: null,
    min_kw: null,
    energy_delta_kwh: null,
    observed_setpoint_kw: null,
    setpoint_compliance_pct: null,
    is_truncated: false,
  };
}

// ─── Forward-Window Summary (AUDIT-03) ────────────────────────────────────────

export interface ForwardWindowSummary {
  sample_count: number;
  mean_kw: number | null;
  peak_kw: number | null;
  min_kw: number | null;
  energy_delta_kwh: number | null;
  is_truncated: boolean;
}

/**
 * Compute the forward-window power summary for a paired record.
 *
 * Uses ts.wall_clock (NOT ts.iso) per RESEARCH Pitfall 2 / PATTERNS.md note.
 * Scopes the window to the same vcn_id (D-06).
 *
 * @param meterSamples     All model.meter_sample events from the run
 * @param vcnId            VCN whose samples to include (top-level vcn_id field)
 * @param requestMs        CALL event's wall_clock timestamp in ms
 * @param windowSeconds    Window duration in seconds
 * @param lastWallClockMs  Wall-clock ms of the last event in the file (for is_truncated)
 */
export function computeForwardWindowSummary(
  meterSamples: MeterSampleEvent[],
  vcnId: string | null,
  requestMs: number,
  windowSeconds: number,
  lastWallClockMs: number
): ForwardWindowSummary {
  const windowEndMs = requestMs + windowSeconds * 1000;

  // is_truncated: window extends past the last observed event in file (D-08)
  const isTruncated = windowEndMs > lastWallClockMs;

  if (!vcnId) {
    return {
      sample_count: 0,
      mean_kw: null,
      peak_kw: null,
      min_kw: null,
      energy_delta_kwh: null,
      is_truncated: isTruncated,
    };
  }

  // Filter to same vcn_id and in window [requestMs, requestMs + windowSeconds*1000]
  const windowSamples = meterSamples.filter((s) => {
    if (s.vcn_id !== vcnId) return false;
    // Skip samples with non-finite power_kw (T-16-02-04 mitigation)
    if (!Number.isFinite(s.payload.power_kw)) return false;
    const sMs = new Date(s.ts.wall_clock).getTime();
    return sMs >= requestMs && sMs <= windowEndMs;
  });

  const count = windowSamples.length;
  if (count === 0) {
    return {
      sample_count: 0,
      mean_kw: null,
      peak_kw: null,
      min_kw: null,
      energy_delta_kwh: null,
      is_truncated: isTruncated,
    };
  }

  const powers = windowSamples.map((s) => s.payload.power_kw);
  const sumKw = powers.reduce((acc, p) => acc + p, 0);
  const meanKw = sumKw / count;
  const peakKw = Math.max(...powers);
  const minKw = Math.min(...powers);

  // Trapezoidal integration for energy_delta_kwh
  let energyKwh: number | null = null;
  if (count >= 2) {
    let energy = 0;
    // Sort by wall_clock for correct trapezoidal ordering
    const sorted = [...windowSamples].sort(
      (a, b) => new Date(a.ts.wall_clock).getTime() - new Date(b.ts.wall_clock).getTime()
    );
    for (let i = 1; i < sorted.length; i++) {
      const t0 = new Date(sorted[i - 1].ts.wall_clock).getTime();
      const t1 = new Date(sorted[i].ts.wall_clock).getTime();
      const dtHours = (t1 - t0) / 3_600_000;
      const avgKw = (sorted[i - 1].payload.power_kw + sorted[i].payload.power_kw) / 2;
      energy += dtHours * avgKw;
    }
    energyKwh = energy;
  }

  return {
    sample_count: count,
    mean_kw: meanKw,
    peak_kw: peakKw,
    min_kw: minKw,
    energy_delta_kwh: energyKwh,
    is_truncated: isTruncated,
  };
}

// ─── Setpoint Extraction ───────────────────────────────────────────────────────

/**
 * Default voltage in volts for converting `chargingRateUnit: 'A'` setpoints to kW.
 *
 * Value: 240 V (split-phase, North American default).
 *
 * Policy: Locked during Phase 16 UAT (2026-06-18). VCN-BENCH's primary deployment context is North American
 * Level 2 charging; a 230 V default would systematically under-report kW by ~4%
 * in reviewer-facing audit artifacts, which is worse than a noisy report — it is
 * a quietly misleading number in a compliance context.
 *
 * Future versions of `tools/vcn-bench.js audit` will expose a `--voltage-v` CLI flag
 * to make the value configurable per run. Until then, this constant IS the policy:
 * any new bare literal `230` touching ampere→kW conversion should be treated as
 * a regression.
 */
export const DEFAULT_VOLTAGE_V = 240;

/**
 * Extract the commanded setpoint in kW from a SetChargingProfile request payload.
 *
 * Returns null for actions without a setpoint.
 * For chargingRateUnit='A': multiply `limit` by `DEFAULT_VOLTAGE_V / 1000` (240 V
 *   split-phase, North American default — see `DEFAULT_VOLTAGE_V` above and
 *   feedback_voltage_default_na.md).
 * For chargingRateUnit='W': divide limit by 1000 directly.
 * For unspecified unit: default to 'A' behavior (RESEARCH Pitfall 5).
 */
export function extractSetpointKw(action: string, payloadFull: unknown): number | null {
  if (action !== 'SetChargingProfile') return null;
  if (!payloadFull || typeof payloadFull !== 'object') return null;

  const pf = payloadFull as Record<string, unknown>;
  const cs = (pf.csChargingProfiles as Record<string, unknown> | undefined);
  if (!cs) return null;

  const schedule = cs.chargingSchedule as Record<string, unknown> | undefined;
  if (!schedule) return null;

  const periods = schedule.chargingSchedulePeriod as Array<Record<string, unknown>> | undefined;
  if (!periods || periods.length === 0) return null;

  const limit = periods[0].limit;
  if (limit === undefined || limit === null) return null;
  if (typeof limit !== 'number') return null;

  const unit = schedule.chargingRateUnit;
  if (unit === 'W') {
    return limit / 1000;
  }
  // unit === 'A' or unspecified — default 240 V split-phase (North American); policy locked in feedback_voltage_default_na.md
  return (limit * DEFAULT_VOLTAGE_V) / 1000;
}

// ─── Setpoint Compliance ───────────────────────────────────────────────────────

/**
 * Compute the percentage of meter samples within ±10% of the observed_setpoint_kw.
 *
 * Returns null when:
 * - observed_setpoint_kw is null
 * - observed_setpoint_kw === 0 (avoid divide-by-zero)
 * - vcnId is null (cannot scope window without a vcnId — mirrors computeForwardWindowSummary)
 * - sample_count is 0
 */
function computeSetpointCompliancePct(
  observedSetpointKw: number | null,
  windowSamples: MeterSampleEvent[],
  vcnId: string | null,
  requestMs: number,
  windowSeconds: number
): number | null {
  if (observedSetpointKw === null) return null;
  if (observedSetpointKw === 0) return null;
  // Mirror computeForwardWindowSummary: cannot scope window without a vcnId
  if (!vcnId) return null;

  // Filter to the same window as computeForwardWindowSummary
  const windowEndMs = requestMs + windowSeconds * 1000;
  const inWindow = windowSamples.filter((s) => {
    if (s.vcn_id !== vcnId) return false;
    if (!Number.isFinite(s.payload.power_kw)) return false;
    const sMs = new Date(s.ts.wall_clock).getTime();
    return sMs >= requestMs && sMs <= windowEndMs;
  });

  if (inWindow.length === 0) return null;

  const withinTolerance = inWindow.filter((s) => {
    const ratio = Math.abs(s.payload.power_kw - observedSetpointKw) / observedSetpointKw;
    return ratio <= 0.10;
  });

  const pct = (withinTolerance.length / inWindow.length) * 100;
  return Math.round(pct * 10) / 10;
}

// ─── Main Export Function ─────────────────────────────────────────────────────

/**
 * Export audit records from a completed VCN-BENCH run.
 *
 * Plans 01-03 implementation:
 * - resolves the telemetry path (D-04)
 * - rejects empty / whitespace-only files with a clear error (AUDIT-04)
 * - tolerates malformed JSONL lines, counted not thrown (AUDIT-04)
 * - checks run completeness (AUDIT-01)
 * - pairs CALL/CALLRESULT via payload.unique_id (AUDIT-02)
 * - emits orphan_request and orphan_response records (AUDIT-04)
 * - computes forward-window MeterValues summary for paired + orphan_request (AUDIT-03)
 * - sorts records by wall-clock time, ties broken by unique_id
 * - writes CSV + JSON artifacts (CSV escaping delegated to csv-stringify; D-09)
 */
export async function exportAuditRecords(opts: AuditExportOptions): Promise<AuditExportResult> {
  const { eventsPath, runId } = resolveTelemetryPath(opts.run);

  // Stream the file line by line (keeps peak RSS bounded for large runs)
  const events: unknown[] = [];
  let malformedLineCount = 0;
  let totalLineCount = 0;
  let lastWallClockMs = 0;

  const rl = createInterface({
    input: createReadStream(eventsPath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    // Count non-empty lines BEFORE the JSON.parse try/catch (AUDIT-04
    // empty-file rejection needs to distinguish "no content" from "content
    // present but unparseable")
    totalLineCount++;
    try {
      const parsed = JSON.parse(line);
      events.push(parsed);
      // Track lastWallClockMs across ALL events (for is_truncated honesty)
      const ts = (parsed as Record<string, unknown>)?.ts as Record<string, unknown> | undefined;
      if (ts?.wall_clock && typeof ts.wall_clock === 'string') {
        const ms = new Date(ts.wall_clock).getTime();
        if (Number.isFinite(ms) && ms > lastWallClockMs) {
          lastWallClockMs = ms;
        }
      }
    } catch {
      malformedLineCount++;
    }
  }

  // Empty-file rejection (AUDIT-04, T-16-03-03): fires BEFORE assertRunComplete
  // so the auditor gets a clear "no content" diagnosis instead of the misleading
  // "no run_completed" message. Triggered when the file has zero non-empty lines.
  if (totalLineCount === 0) {
    throw new Error(`Empty or unreadable telemetry file: ${eventsPath}`);
  }

  // Completeness check (AUDIT-01)
  assertRunComplete(events, eventsPath, opts.allowIncomplete);

  const windowSeconds = opts.windowSeconds ?? 30;

  // Parse actions filter (D-02 / D-03)
  const allowlist = parseActionsArg(opts.actions);

  // Pass 1: collect adapter events (for pairing) and meter samples (for windowing)
  const adapterEvents: unknown[] = [];
  const meterSamples: MeterSampleEvent[] = [];

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const ev = event as Record<string, unknown>;
    if (
      ev.event_type === EventTypes.ADAPTER_MSG_SENT ||
      ev.event_type === EventTypes.ADAPTER_MSG_RECEIVED
    ) {
      adapterEvents.push(event);
    } else if (isMeterSampleEvent(event)) {
      meterSamples.push(event);
    }
  }

  // Pass 2: pair CALL/CALLRESULT (AUDIT-02)
  const { paired, pendingCalls, orphanResponses } = pairAdapterEvents(
    adapterEvents,
    allowlist,
    runId,
    windowSeconds
  );

  // AUDIT-04: emit orphan_request records (CALL with no CALLRESULT)
  // Forward-window summary IS computable from the CALL timestamp — the wire-side
  // power response is still meaningful even if the CSMS never received an ack.
  const orphanRequestRecords: AuditRecord[] = [];
  for (const callEvent of pendingCalls.values()) {
    orphanRequestRecords.push(buildOrphanRequestRecord(callEvent, runId, windowSeconds));
  }

  // AUDIT-04: emit orphan_response records (CALLRESULT/CALLERROR with no CALL)
  // Window summary cannot be computed without a request timestamp.
  const orphanResponseRecords: AuditRecord[] = [];
  for (const resultEvent of orphanResponses) {
    orphanResponseRecords.push(buildOrphanResponseRecord(resultEvent, runId, windowSeconds));
  }

  // All records that need window/setpoint computation (paired + orphan_request)
  const recordsNeedingWindow: AuditRecord[] = [...paired, ...orphanRequestRecords];

  // Pass 3: compute forward-window summary + setpoint extraction (AUDIT-03)
  // Runs for paired AND orphan_request records (both have request timestamps)
  for (const record of recordsNeedingWindow) {
    const requestMs = record.request_ts_wall_clock_ms;
    if (requestMs === null) continue;

    const windowSummary = computeForwardWindowSummary(
      meterSamples,
      record.vcn_id,
      requestMs,
      windowSeconds,
      lastWallClockMs
    );

    // Merge summary into record
    record.sample_count = windowSummary.sample_count;
    record.mean_kw = windowSummary.mean_kw;
    record.peak_kw = windowSummary.peak_kw;
    record.min_kw = windowSummary.min_kw;
    record.energy_delta_kwh = windowSummary.energy_delta_kwh;
    record.is_truncated = windowSummary.is_truncated;

    // Setpoint extraction
    record.observed_setpoint_kw = extractSetpointKw(record.action, record.request_payload);

    // Compliance percentage
    record.setpoint_compliance_pct = computeSetpointCompliancePct(
      record.observed_setpoint_kw,
      meterSamples,
      record.vcn_id,
      requestMs,
      windowSeconds
    );
  }

  // AUDIT-04: combine all records and sort by wall-clock time.
  // Paired + orphan_request: sort by request_ts_wall_clock_ms.
  // Orphan_response: sort by response_ts_wall_clock_ms.
  // Ties broken by unique_id lexicographic order for determinism.
  const allRecords: AuditRecord[] = [
    ...paired,
    ...orphanRequestRecords,
    ...orphanResponseRecords,
  ];
  allRecords.sort((a, b) => {
    const tA = a.request_ts_wall_clock_ms ?? a.response_ts_wall_clock_ms ?? 0;
    const tB = b.request_ts_wall_clock_ms ?? b.response_ts_wall_clock_ms ?? 0;
    if (tA !== tB) return tA - tB;
    return a.unique_id.localeCompare(b.unique_id);
  });

  // Resolve output directory (D-11 / D-12)
  const outDir = opts.out ?? join(dirname(dirname(eventsPath)), 'audit');
  mkdirSync(outDir, { recursive: true });

  const csvPath = join(outDir, `${runId}.csv`);
  const jsonPath = join(outDir, `${runId}.json`);

  // Prepare records for CSV serialization (D-09: payloads as JSON-stringified
  // single CSV cell). Null payloads are written as an EMPTY cell rather than
  // the literal string "null" — empty is visually distinct from the JSON null
  // value (which an auditor would otherwise mistake for the string "null").
  const csvRecords = allRecords.map((r) => ({
    ...r,
    request_payload: r.request_payload !== null ? JSON.stringify(r.request_payload) : '',
    response_payload: r.response_payload !== null ? JSON.stringify(r.response_payload) : '',
  }));

  // Write CSV — `csv-stringify/sync` is the SOLE writer of CSV content.
  // RFC 4180 escaping (quote-wrapping cells with commas/newlines/quotes,
  // doubling embedded quotes) is delegated entirely to the library.
  const csvContent = stringify(csvRecords, {
    header: true,
    columns: AUDIT_CSV_COLUMNS,
  });
  writeFileSync(csvPath, csvContent);

  // Write JSON envelope (D-07 self-describing artifact) — payloads as native objects
  const orphanCount = pendingCalls.size + orphanResponses.length;
  const actionsFilter = opts.actions ?? 'default';

  const envelope = {
    run_id: runId,
    generated_at: new Date().toISOString(),
    window_seconds: windowSeconds,
    actions_filter: actionsFilter,
    record_count: allRecords.length,
    records: allRecords,
  };
  writeFileSync(jsonPath, JSON.stringify(envelope, null, 2));

  return {
    csvPath,
    jsonPath,
    recordCount: allRecords.length,
    orphanCount,
    malformedLineCount,
  };
}
