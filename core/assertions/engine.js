// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Assertions Engine for VCN-BENCH
 * Evaluates scenario assertions against telemetry data
 */

import { readFileSync } from 'fs';
import { generateEventId } from '../utils/ids.js';

export function parseAssertions(scenario) {
  const assertions = scenario.assertions || {};
  const parsed = [];

  if (assertions.timing_fidelity || assertions.timing) {
    const timing = assertions.timing_fidelity || assertions.timing || {};
    parsed.push({
      id: 'timing.max_error_ms',
      type: 'timing.max_error_ms',
      scope: timing.scope || 'fleet',
      config: {
        p95_threshold_ms: timing.p95_threshold_ms || timing.max_error_ms || 50,
        max_threshold_ms: timing.max_threshold_ms || 100
      }
    });
  }

  if (assertions.protocol_sequence_required || assertions.protocol?.sequence_required) {
    const sequence = assertions.protocol_sequence_required || assertions.protocol?.sequence_required || [];
    parsed.push({
      id: 'protocol.sequence_required',
      type: 'protocol.sequence_required',
      scope: 'cohort',
      config: {
        required_sequence: Array.isArray(sequence) ? sequence : []
      }
    });
  }

  return parsed;
}

export class AssertionEngine {
  constructor(telemetryWriter, runId) {
    this.telemetryWriter = telemetryWriter;
    this.runId = runId;
    this.results = [];
  }

  evaluateAll(assertions, telemetryPath) {
    const telemetry = this.loadTelemetry(telemetryPath);
    
    for (const assertion of assertions) {
      let result;
      
      switch (assertion.type) {
        case 'timing.max_error_ms':
          result = this.evaluateTimingAssertion(assertion, telemetry);
          break;
        case 'protocol.sequence_required':
          result = this.evaluateSequenceAssertion(assertion, telemetry);
          break;
        default:
          result = {
            assertion_id: assertion.id,
            pass: false,
            reason: `Unknown assertion type: ${assertion.type}`
          };
      }
      
      this.results.push(result);
      this.emitAssertionEvent(assertion, result);
    }
    
    return this.results;
  }

  loadTelemetry(telemetryPath) {
    const content = readFileSync(telemetryPath, 'utf-8');
    const lines = content.trim().split('\n').filter(l => l);
    return lines.map(line => JSON.parse(line));
  }

  evaluateTimingAssertion(assertion, telemetry) {
    const executedEvents = telemetry.filter(e => 
      e.event_type === 'runtime.event_executed'
    );

    if (executedEvents.length === 0) {
      return {
        assertion_id: assertion.id,
        pass: true,
        reason: 'No executed events to evaluate',
        details: { sample_count: 0 }
      };
    }

    const errors = executedEvents.map(e => {
      const payload = e.payload || e.data || {};
      return Math.abs(payload.error_ms || 0);
    });

    errors.sort((a, b) => a - b);
    
    const p95Index = Math.floor(errors.length * 0.95);
    const p95 = errors[Math.min(p95Index, errors.length - 1)];
    const maxError = Math.max(...errors);
    
    const threshold = assertion.config.p95_threshold_ms || 50;
    const maxThreshold = assertion.config.max_threshold_ms || 100;
    
    const violations = errors.filter(e => e > maxThreshold).length;
    const pass = p95 <= threshold;

    return {
      assertion_id: assertion.id,
      pass: pass,
      reason: pass ? null : `P95 timing error (${p95.toFixed(2)}ms) exceeds threshold (${threshold}ms)`,
      details: {
        p95_ms: p95,
        max_ms: maxError,
        threshold_ms: threshold,
        sample_count: errors.length,
        violations: violations
      }
    };
  }

  evaluateSequenceAssertion(assertion, telemetry) {
    const requiredSequence = assertion.config.required_sequence || [];
    
    if (requiredSequence.length === 0) {
      return {
        assertion_id: assertion.id,
        pass: true,
        reason: 'No sequence requirements specified',
        details: { required_sequence: [] }
      };
    }

    const adapterEvents = telemetry.filter(e => 
      e.event_type === 'adapter.msg_sent' || e.event_type === 'adapter.msg_received'
    );

    const messageTypes = adapterEvents.map(e => {
      const payload = e.payload || e.data || {};
      return payload.message_type;
    });

    let sequenceIndex = 0;
    for (const msgType of messageTypes) {
      if (msgType === requiredSequence[sequenceIndex]) {
        sequenceIndex++;
        if (sequenceIndex >= requiredSequence.length) {
          break;
        }
      }
    }

    const pass = sequenceIndex >= requiredSequence.length;
    const missingFrom = pass ? null : requiredSequence[sequenceIndex];

    return {
      assertion_id: assertion.id,
      pass: pass,
      reason: pass ? null : `Missing message type in sequence: ${missingFrom}`,
      details: {
        required_sequence: requiredSequence,
        found_count: sequenceIndex,
        missing_from: missingFrom,
        observed_types: [...new Set(messageTypes)]
      }
    };
  }

  emitAssertionEvent(assertion, result) {
    if (!this.telemetryWriter) return;

    if (result.pass) {
      this.telemetryWriter.writeAssertionPass(
        assertion.id,
        assertion.type,
        assertion.scope,
        result.details,
        { runId: this.runId }
      );
    } else {
      this.telemetryWriter.writeAssertionFail(
        assertion.id,
        assertion.type,
        assertion.scope,
        result.reason,
        result.details,
        { runId: this.runId }
      );
    }
  }

  getResults() {
    return this.results;
  }

  allPassed() {
    return this.results.every(r => r.pass);
  }
}
