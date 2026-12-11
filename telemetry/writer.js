// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Telemetry Writer for VCN-BENCH
 * Writes telemetry events in JSONL format
 */

import { writeFileSync, appendFileSync, mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';
import { generateEventId } from '../core/utils/ids.js';
import {
  EventTypes,
  Severity,
  createTelemetryEvent,
  createScheduledEvent,
  createExecutedEvent,
  createStateTransitionEvent,
  createAdapterSentEvent,
  createAdapterReceivedEvent,
  createAssertionPassEvent,
  createAssertionFailEvent,
  validateTelemetryEvent
} from '../core/contracts/telemetry_events.js';

function sortObjectKeys(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(sortObjectKeys);
  }
  const sorted = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = sortObjectKeys(obj[key]);
  }
  return sorted;
}

export class TelemetryWriter {
  constructor(outputPath) {
    this.outputPath = outputPath;
    this.eventCount = 0;
    this.initialized = false;
    this.closed = false;
    this.validateEvents = true;
    this.clock = null;
    this.onMessage = null;
  }

  close() {
    this.closed = true;
  }

  setClock(clock) {
    this.clock = clock;
  }

  init() {
    const dir = dirname(this.outputPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.outputPath, '');
    this.initialized = true;
  }

  writeEvent(eventOrType, payload = null, options = {}) {
    if (this.closed) return null;
    if (!this.initialized) {
      this.init();
    }

    let event;
    if (typeof eventOrType === 'string') {
      const clockTs = (!options.timestamps && this.clock) ? this.clock.getTimestamps() : undefined;
      event = createTelemetryEvent(
        eventOrType,
        payload,
        {
          eventId: generateEventId('evt'),
          timestamp: new Date().toISOString(),
          timestamps: clockTs,
          ...options
        }
      );
    } else {
      event = eventOrType;
    }

    if (!event.event_id) {
      event.event_id = generateEventId();
    }

    if (this.validateEvents) {
      const validation = validateTelemetryEvent(event);
      if (!validation.valid) {
        console.warn(`Telemetry validation warnings: ${validation.errors.join(', ')}`);
      }
    }

    const sortedEvent = sortObjectKeys(event);
    const line = JSON.stringify(sortedEvent) + '\n';
    appendFileSync(this.outputPath, line);
    this.eventCount++;

    return event;
  }

  writePowerOutput(vcnId, powerOutput, options = {}) {
    const payload = {
      power_kw: powerOutput.power_kw,
      target_kw: powerOutput.target_kw,
      setpoint_kw: powerOutput.setpoint_kw,
      vcn_state: powerOutput.vcn_state
    };
    
    if (powerOutput.envelope) {
      payload.envelope = powerOutput.envelope;
    }
    
    const event = createTelemetryEvent(
      EventTypes.MODEL_POWER_OUTPUT,
      payload,
      {
        eventId: generateEventId('pow'),
        timestamp: new Date().toISOString(),
        vcnId: vcnId,
        sourceModule: 'model',
        ...options
      }
    );
    return this.writeEvent(event);
  }

  writeRunStarted(runId, scenarioName, seed, timestamp) {
    const event = createTelemetryEvent(
      EventTypes.RUNTIME_RUN_STARTED,
      {
        scenario_name: scenarioName,
        seed: seed
      },
      {
        eventId: generateEventId('start'),
        timestamp: timestamp,
        runId: runId,
        sourceModule: 'runtime'
      }
    );
    return this.writeEvent(event);
  }

  writeRunCompleted(runId, status, eventCount, timestamp) {
    const event = createTelemetryEvent(
      EventTypes.RUNTIME_RUN_COMPLETED,
      {
        status: status,
        total_events: eventCount
      },
      {
        eventId: generateEventId('end'),
        timestamp: timestamp,
        runId: runId,
        sourceModule: 'runtime'
      }
    );
    return this.writeEvent(event);
  }

  writeScheduled(scheduledLogicalMs, sequenceNumber, eventType, options = {}) {
    const event = createScheduledEvent(scheduledLogicalMs, sequenceNumber, eventType, {
      eventId: generateEventId('sched'),
      ...options
    });
    return this.writeEvent(event);
  }

  writeExecuted(scheduledLogicalMs, actualLogicalMs, eventType, options = {}) {
    const event = createExecutedEvent(scheduledLogicalMs, actualLogicalMs, eventType, {
      eventId: generateEventId('exec'),
      ...options
    });
    return this.writeEvent(event);
  }

  writeStateTransition(vcnId, fromState, toState, reason, options = {}) {
    const event = createStateTransitionEvent(fromState, toState, reason, {
      eventId: generateEventId('vcn'),
      timestamp: new Date().toISOString(),
      vcnId: vcnId,
      ...options
    });
    // Include optional, adapter-agnostic connection_state under
    // payload.payload_redacted.connection_state when supplied via options.
    try {
      if (!event.payload.payload_redacted) event.payload.payload_redacted = {};
      if (options && options.connection_state) {
        event.payload.payload_redacted.connection_state = options.connection_state;
      }
    } catch (e) {
      // best-effort; do not block telemetry on shape issues
    }
    const written = this.writeEvent(event);
    // The broadcaster's tap reads this event to capture an error VCN's reason
    // (server/broadcaster.ts registerTelemetryTap) — without this call it never
    // fires for a real state transition, only for a test that invokes onMessage
    // directly.
    if (this.onMessage) this.onMessage(written);
    return written;
  }

  writeAdapterSent(messageType, payload, options = {}) {
    const event = createAdapterSentEvent(messageType, payload, {
      eventId: generateEventId('msg'),
      timestamp: new Date().toISOString(),
      ...options
    });
    const written = this.writeEvent(event);
    if (this.onMessage) this.onMessage(written);
    return written;
  }

  writeAdapterReceived(messageType, payload, options = {}) {
    const event = createAdapterReceivedEvent(messageType, payload, {
      eventId: generateEventId('msg'),
      timestamp: new Date().toISOString(),
      ...options
    });
    const written = this.writeEvent(event);
    if (this.onMessage) this.onMessage(written);
    return written;
  }

  writeAssertionPass(assertionId, assertionType, scope, details, options = {}) {
    const event = createAssertionPassEvent(assertionId, assertionType, scope, details, {
      eventId: generateEventId('assert'),
      timestamp: new Date().toISOString(),
      ...options
    });
    return this.writeEvent(event);
  }

  writeAssertionFail(assertionId, assertionType, scope, reason, details, options = {}) {
    const event = createAssertionFailEvent(assertionId, assertionType, scope, reason, details, {
      eventId: generateEventId('assert'),
      timestamp: new Date().toISOString(),
      ...options
    });
    return this.writeEvent(event);
  }

  writeFleetAvailabilitySnapshot(enrolledVcns, activeVcns, availabilityRate, triggerEvent) {
    return this.writeEvent(
      EventTypes.FLEET_AVAILABILITY_SNAPSHOT,
      {
        enrolled_vcns: enrolledVcns,
        active_vcns: activeVcns,
        availability_rate: availabilityRate,
        trigger_event: triggerEvent
      }
    );
  }

  writeSessionEnergyAccumulator(vcnId, deliveredKwh, meteredKwh, sessionDurationS, requestedKwh) {
    return this.writeEvent(
      EventTypes.SESSION_ENERGY_ACCUMULATOR,
      {
        delivered_kwh: deliveredKwh,
        metered_kwh: meteredKwh,
        session_duration_s: sessionDurationS,
        requested_kwh: requestedKwh
      },
      { vcnId }
    );
  }

  writeDispatchCommandSent(vcnId, commandId, commandType, targetKw, isCurtailment = null) {
    return this.writeEvent(
      EventTypes.DISPATCH_COMMAND_SENT,
      {
        command_id: commandId,
        command_type: commandType,
        target_kw: targetKw,
        ...(isCurtailment !== null && { is_curtailment: isCurtailment })
      },
      { vcnId }
    );
  }

  writeDispatchRaiseReacted(vcnId, commandId, actualKw, targetKw, responseTimeS) {
    return this.writeEvent(
      EventTypes.DISPATCH_RAISE_REACTED,
      {
        command_id: commandId,
        actual_kw: actualKw,
        target_kw: targetKw,
        response_time_s: responseTimeS
      },
      { vcnId }
    );
  }

  writeMeterSample(vcnId, powerKw, energyKwh, setpointKw) {
    return this.writeEvent(
      EventTypes.MODEL_METER_SAMPLE,
      {
        power_kw: powerKw,
        energy_kwh: energyKwh,
        setpoint_kw: setpointKw
      },
      { vcnId, sourceModule: 'model' }
    );
  }

  writeDispatchPowerConfirmed(vcnId, commandId, actualKw, targetKw, responseTimeS) {
    return this.writeEvent(
      EventTypes.DISPATCH_POWER_CONFIRMED,
      {
        command_id: commandId,
        actual_kw: actualKw,
        target_kw: targetKw,
        response_time_s: responseTimeS
      },
      { vcnId }
    );
  }

  getEventCount() {
    return this.eventCount;
  }

  getOutputPath() {
    return this.outputPath;
  }
}
