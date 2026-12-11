/**
 * Type shim for `core/contracts/telemetry_events.js`.
 *
 * Keep in sync with the JS module — this is the type system's ONLY view of it.
 * It previously declared 3 of the 14 exports, omitting `RedactionMode` and all
 * ten factory/validation functions. A TS file importing any of them failed to
 * compile, which is why `adapters/ocpp16j/ocpp_messaging.ts` reimplements the
 * event shapes inline in six places rather than calling these (F034, F048).
 */

export const TELEMETRY_VERSION: string;

export const EventTypes: {
  readonly RUNTIME_EVENT_SCHEDULED: 'runtime.event_scheduled';
  readonly RUNTIME_EVENT_EXECUTED: 'runtime.event_executed';
  readonly RUNTIME_RUN_STARTED: 'runtime.run_started';
  readonly RUNTIME_RUN_COMPLETED: 'runtime.run_completed';
  readonly VCN_STATE_TRANSITION: 'vcn.state_transition';
  readonly VCN_ACTION: 'vcn.action';
  readonly ADAPTER_MSG_SENT: 'adapter.msg_sent';
  readonly ADAPTER_MSG_RECEIVED: 'adapter.msg_received';
  readonly ASSERTION_PASS: 'assertion.pass';
  readonly ASSERTION_FAIL: 'assertion.fail';
  readonly FLEET_AVAILABILITY_SNAPSHOT: 'fleet.availability_snapshot';
  readonly SESSION_ENERGY_ACCUMULATOR: 'session.energy_accumulator';
  readonly DISPATCH_COMMAND_SENT: 'dispatch.command_sent';
  readonly DISPATCH_POWER_CONFIRMED: 'dispatch.power_confirmed';
  readonly MODEL_METER_SAMPLE: 'model.meter_sample';
  readonly SESSION_EV_MODEL_CONFIG: 'session.ev_model_config';
  // F109 — previously emitted as bare literals.
  readonly MODEL_POWER_OUTPUT: 'model.power_output';
  readonly CONTROL_SETPOINT_RECEIVED: 'control.setpoint_received';
  readonly DISPATCH_RAISE_REACTED: 'dispatch.raise_reacted';
  readonly ADAPTER_BACKPRESSURE: 'adapter.backpressure';
  readonly ADAPTER_MSG_SEND_TIMESTAMP: 'adapter.msg_send_timestamp';
};

export const Severity: {
  readonly DEBUG: 'debug';
  readonly INFO: 'info';
  readonly WARN: 'warn';
  readonly ERROR: 'error';
};

export const RedactionMode: {
  readonly FULL: 'full';
  readonly PARTIAL: 'partial';
  readonly NONE: 'none';
};

export type SeverityValue = (typeof Severity)[keyof typeof Severity];

/** The three-way timestamp block every event carries. */
export interface TelemetryTimestamps {
  iso: string;
  logical_s: number;
  wall_clock: string;
}

export interface TelemetryEvent {
  schema_version: string;
  /** Undefined unless the caller supplies `options.eventId` — no id is generated. */
  event_id: string | undefined;
  event_type: string;
  run_id: string | null;
  vcn_id: string | null;
  ts: TelemetryTimestamps;
  severity: SeverityValue | string;
  source: { module: string };
  payload: unknown;
}

export interface TelemetryEventOptions {
  eventId?: string;
  /** ISO string. Defaults to now. Ignored when `timestamps` is supplied. */
  timestamp?: string;
  vcnId?: string | null;
  runId?: string | null;
  severity?: SeverityValue | string;
  sourceModule?: string;
  /** Supply all three to bypass wall-clock derivation (e.g. replaying stored timestamps). */
  timestamps?: TelemetryTimestamps | null;
}

export function createTelemetryEvent(
  type: string,
  payload: unknown,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createScheduledEvent(
  scheduledLogicalMs: number,
  sequenceNumber: number,
  eventType: string,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createExecutedEvent(
  scheduledLogicalMs: number,
  actualLogicalMs: number,
  eventType: string,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createStateTransitionEvent(
  fromState: string,
  toState: string,
  reason: string,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createAdapterSentEvent(
  messageType: string,
  payload: unknown,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createAdapterReceivedEvent(
  messageType: string,
  payload: unknown,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createAssertionPassEvent(
  assertionId: string,
  assertionType: string,
  scope: string,
  details: unknown,
  options?: TelemetryEventOptions,
): TelemetryEvent;

export function createAssertionFailEvent(
  assertionId: string,
  assertionType: string,
  scope: string,
  reason: string,
  details: unknown,
  options?: TelemetryEventOptions,
): TelemetryEvent;

/** Structural check only — presence of required fields, no value validation. */
export function validateTelemetryEvent(event: unknown): {
  valid: boolean;
  errors: string[];
};
