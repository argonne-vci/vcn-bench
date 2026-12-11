// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Telemetry Events Contract v1
 * Defines event types and structure for telemetry/events.jsonl
 * 
 * Required fields per contract:
 * - schema_version, run_id, ts.logical_s, severity, source.module, payload
 */

export const TELEMETRY_VERSION = '1.0.0';

export const EventTypes = {
  RUNTIME_EVENT_SCHEDULED: 'runtime.event_scheduled',
  RUNTIME_EVENT_EXECUTED: 'runtime.event_executed',
  RUNTIME_RUN_STARTED: 'runtime.run_started',
  RUNTIME_RUN_COMPLETED: 'runtime.run_completed',
  VCN_STATE_TRANSITION: 'vcn.state_transition',
  VCN_ACTION: 'vcn.action',
  ADAPTER_MSG_SENT: 'adapter.msg_sent',
  ADAPTER_MSG_RECEIVED: 'adapter.msg_received',
  ASSERTION_PASS: 'assertion.pass',
  ASSERTION_FAIL: 'assertion.fail',
  FLEET_AVAILABILITY_SNAPSHOT: 'fleet.availability_snapshot',
  SESSION_ENERGY_ACCUMULATOR: 'session.energy_accumulator',
  DISPATCH_COMMAND_SENT: 'dispatch.command_sent',
  DISPATCH_POWER_CONFIRMED: 'dispatch.power_confirmed',
  MODEL_METER_SAMPLE: 'model.meter_sample',
  SESSION_EV_MODEL_CONFIG: 'session.ev_model_config',

  // F109: these five were emitted as bare string literals with no entry here.
  // CONTROL_SETPOINT_RECEIVED is the one the chart spec depends on, so a typo
  // in it would silently empty a dashboard chart rather than fail anything.
  MODEL_POWER_OUTPUT: 'model.power_output',
  CONTROL_SETPOINT_RECEIVED: 'control.setpoint_received',
  DISPATCH_RAISE_REACTED: 'dispatch.raise_reacted',
  ADAPTER_BACKPRESSURE: 'adapter.backpressure',
  ADAPTER_MSG_SEND_TIMESTAMP: 'adapter.msg_send_timestamp'
};

export const Severity = {
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error'
};

export const RedactionMode = {
  FULL: 'full',
  PARTIAL: 'partial',
  NONE: 'none'
};

export function createTelemetryEvent(type, payload, options = {}) {
  const {
    eventId,
    timestamp = new Date().toISOString(),
    vcnId = null,
    runId = null,
    severity = Severity.INFO,
    sourceModule = 'runtime',
    timestamps = null
  } = options;

  let ts;
  if (timestamps) {
    ts = {
      iso: timestamps.iso,
      logical_s: timestamps.logical_s,
      wall_clock: timestamps.wall_clock
    };
  } else {
    const tsObj = new Date(timestamp);
    ts = {
      iso: timestamp,
      logical_s: tsObj.getTime() / 1000,
      wall_clock: new Date().toISOString()
    };
  }

  return {
    schema_version: TELEMETRY_VERSION,
    event_id: eventId,
    event_type: type,
    run_id: runId,
    vcn_id: vcnId,
    ts: ts,
    severity: severity,
    source: {
      module: sourceModule
    },
    payload: payload
  };
}

export function createScheduledEvent(scheduledLogicalMs, sequenceNumber, eventType, options = {}) {
  const scheduledIso = new Date(scheduledLogicalMs).toISOString();
  
  return createTelemetryEvent(
    EventTypes.RUNTIME_EVENT_SCHEDULED,
    {
      scheduled_time: scheduledIso,
      scheduled_logical_ms: scheduledLogicalMs,
      sequence_number: sequenceNumber,
      target_event_type: eventType
    },
    {
      ...options,
      sourceModule: 'scheduler'
    }
  );
}

export function createExecutedEvent(scheduledLogicalMs, actualLogicalMs, eventType, options = {}) {
  const scheduledIso = new Date(scheduledLogicalMs).toISOString();
  const actualIso = new Date(actualLogicalMs).toISOString();
  const errorMs = actualLogicalMs - scheduledLogicalMs;

  return createTelemetryEvent(
    EventTypes.RUNTIME_EVENT_EXECUTED,
    {
      scheduled_time: scheduledIso,
      scheduled_logical_ms: scheduledLogicalMs,
      actual_time: actualIso,
      actual_logical_ms: actualLogicalMs,
      error_ms: errorMs,
      target_event_type: eventType
    },
    {
      ...options,
      sourceModule: 'scheduler'
    }
  );
}

export function createStateTransitionEvent(fromState, toState, reason, options = {}) {
  return createTelemetryEvent(
    EventTypes.VCN_STATE_TRANSITION,
    {
      from_state: fromState,
      to_state: toState,
      reason: reason
    },
    {
      ...options,
      sourceModule: 'vcn'
    }
  );
}

/**
 * Redact sensitive payload fields for adapter messages.
 * Removes idTag values but preserves structure.
 */
function redactPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;

  const redacted = { ...payload };

  // Redact known sensitive fields
  if (redacted.idTag) redacted.idTag = '***REDACTED***';
  if (redacted.idTagInfo) {
    redacted.idTagInfo = { ...redacted.idTagInfo };
    // Keep status, redact parentIdTag if present
    if (redacted.idTagInfo.parentIdTag) {
      redacted.idTagInfo.parentIdTag = '***REDACTED***';
    }
  }

  return redacted;
}

export function createAdapterSentEvent(messageType, payload, options = {}) {
  const redacted = redactPayload(payload);

  return createTelemetryEvent(
    EventTypes.ADAPTER_MSG_SENT,
    {
      action: messageType,
      payload_redacted: redacted
    },
    {
      ...options,
      sourceModule: 'adapter'
    }
  );
}

export function createAdapterReceivedEvent(messageType, payload, options = {}) {
  const redacted = redactPayload(payload);

  return createTelemetryEvent(
    EventTypes.ADAPTER_MSG_RECEIVED,
    {
      action: messageType,
      payload_redacted: redacted
    },
    {
      ...options,
      sourceModule: 'adapter'
    }
  );
}

export function createAssertionPassEvent(assertionId, assertionType, scope, details, options = {}) {
  return createTelemetryEvent(
    EventTypes.ASSERTION_PASS,
    {
      assertion_id: assertionId,
      assertion_type: assertionType,
      scope: scope,
      details: details
    },
    {
      ...options,
      severity: Severity.INFO,
      sourceModule: 'assertion'
    }
  );
}

export function createAssertionFailEvent(assertionId, assertionType, scope, reason, details, options = {}) {
  return createTelemetryEvent(
    EventTypes.ASSERTION_FAIL,
    {
      assertion_id: assertionId,
      assertion_type: assertionType,
      scope: scope,
      reason: reason,
      details: details
    },
    {
      ...options,
      severity: Severity.ERROR,
      sourceModule: 'assertion'
    }
  );
}

export function validateTelemetryEvent(event) {
  const errors = [];

  if (!event) {
    return { valid: false, errors: ['Event is null or undefined'] };
  }

  if (!event.schema_version) errors.push('Missing schema_version');
  if (!event.event_type) errors.push('Missing event_type');
  if (!event.ts) {
    errors.push('Missing ts (timestamps)');
  } else {
    if (event.ts.logical_s === undefined) errors.push('Missing ts.logical_s');
  }
  if (!event.severity) errors.push('Missing severity');
  if (!event.source || !event.source.module) errors.push('Missing source.module');
  if (event.payload === undefined) errors.push('Missing payload');

  return {
    valid: errors.length === 0,
    errors
  };
}
