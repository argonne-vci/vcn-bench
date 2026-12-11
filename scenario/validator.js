// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Validator for VCN-BENCH
 * Validates scenario structure and content
 */

import { isCanonicalAction, isLegacyAction, normalizeAction } from './actions.js';

const VALID_ACTIONS = new Set([
  'control.session.start',
  'control.session.stop',
  'control.setpoint',
  'control.envelope',
  'program.enroll',
  'program.unenroll',
  'device.offline',
  'device.online',
  'start_charging',
  'stop_charging',
  'connect',
  'disconnect'
]);

const VALID_GENERATOR_TYPES = new Set([
  'program_enroll_all',
  'staggered_enroll_all',
  'staggered_enroll_then_session',
  'program_unenroll_all',
  'staggered_control_sessions',
  'setpoint_sequence',
  'ev_charge_profile'
]);

/**
 * Is a generator field supplied at all?
 *
 * These checks used to be bare truthiness (`!generator.enroll_window_ms`), which
 * rejects `0` — a legitimate, and in one case required, value.
 * `enroll_window_ms: 0` is exactly what you set to make
 * `--concurrency` do anything: a staggered window dispatches VCNs sequentially, so
 * the adapter's semaphore never sees more than one handshake in flight. Two shipped
 * 1000-VCN demo scenarios failed validation for setting it.
 *
 * An empty array is also treated as absent — `enroll_offsets_ms: []` supplies no
 * offsets, so the sibling field is still required.
 */
function isPresent(value) {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

export function validateScenario(scenario) {
  const errors = [];
  const warnings = [];

  if (!scenario) {
    errors.push('Scenario is empty or undefined');
    return { valid: false, errors, warnings };
  }

  if (!scenario.name) {
    errors.push('Missing required field: name');
  }

  if (!scenario.version) {
    warnings.push('Missing version field, defaulting to 1.0.0');
  }

  const hasVcnCohort = !!scenario.vcn_cohort;
  const hasFleetCohorts = !!(scenario.fleet && scenario.fleet.cohorts);
  const hasTimeline = !!(scenario.timeline && Array.isArray(scenario.timeline));
  const hasGenerators = !!(scenario.generators && Array.isArray(scenario.generators));

  if (!hasVcnCohort && !hasFleetCohorts) {
    errors.push('Missing required field: vcn_cohort or fleet.cohorts');
  }

  if (hasVcnCohort) {
    if (typeof scenario.vcn_cohort.count !== 'number' || scenario.vcn_cohort.count < 1) {
      errors.push('vcn_cohort.count must be a positive integer');
    }
  }

  if (hasFleetCohorts) {
    scenario.fleet.cohorts.forEach((cohort, index) => {
      if (!cohort.name) {
        errors.push(`fleet.cohorts[${index}]: missing name`);
      }
      if (typeof cohort.count !== 'number' || cohort.count < 1) {
        errors.push(`fleet.cohorts[${index}]: count must be a positive integer`);
      }
    });
  }

  if (!hasTimeline && !hasGenerators) {
    errors.push('Missing timeline or generators: at least one is required');
  }

  if (hasTimeline) {
    scenario.timeline.forEach((event, index) => {
      if (!event.offset_ms && event.offset_ms !== 0) {
        errors.push(`Timeline event ${index}: missing offset_ms`);
      }
      if (!event.action) {
        errors.push(`Timeline event ${index}: missing action`);
      } else if (!VALID_ACTIONS.has(event.action)) {
        errors.push(`Timeline event ${index}: unknown action '${event.action}'`);
      } else if (isLegacyAction(event.action)) {
        warnings.push(`Timeline event ${index}: '${event.action}' is a legacy action, consider using '${normalizeAction(event.action)}'`);
      }
      if (!event.target) {
        warnings.push(`Timeline event ${index}: missing target (will apply to all VCNs)`);
      }
    });
  }

  if (hasGenerators) {
    scenario.generators.forEach((generator, index) => {
      if (!generator.type) {
        errors.push(`Generator ${index}: missing type`);
      } else if (!VALID_GENERATOR_TYPES.has(generator.type)) {
        errors.push(`Generator ${index}: unknown generator type '${generator.type}'`);
      }
      
      if (generator.type === 'staggered_control_sessions') {
        if (!isPresent(generator.start_offsets_ms) && !isPresent(generator.start_window_ms)) {
          errors.push(`Generator ${index}: staggered_control_sessions requires start_offsets_ms or start_window_ms`);
        }
        if (!isPresent(generator.stop_offsets_ms) && !isPresent(generator.stop_window_ms)) {
          errors.push(`Generator ${index}: staggered_control_sessions requires stop_offsets_ms or stop_window_ms`);
        }
      }

      if ((generator.type === 'program_enroll_all' || generator.type === 'program_unenroll_all') &&
          generator.at_ms === undefined) {
        errors.push(`Generator ${index}: ${generator.type} requires at_ms`);
      }

      if (generator.type === 'staggered_enroll_all') {
        if (!isPresent(generator.enroll_offsets_ms) && !isPresent(generator.enroll_window_ms)) {
          errors.push(`Generator ${index}: staggered_enroll_all requires enroll_offsets_ms or enroll_window_ms`);
        }
      }

      if (generator.type === 'staggered_enroll_then_session') {
        if (!isPresent(generator.enroll_offsets_ms) && !isPresent(generator.enroll_window_ms)) {
          errors.push(`Generator ${index}: staggered_enroll_then_session requires enroll_offsets_ms or enroll_window_ms`);
        }
        if (!isPresent(generator.session_duration_ms)) {
          errors.push(`Generator ${index}: staggered_enroll_then_session requires session_duration_ms`);
        }
      }
      
      if (generator.type === 'setpoint_sequence') {
        if (!generator.setpoints || !Array.isArray(generator.setpoints)) {
          errors.push(`Generator ${index}: setpoint_sequence requires setpoints array`);
        }
      }
    });
  }

  if (scenario.assertions) {
    if (!Array.isArray(scenario.assertions) && typeof scenario.assertions !== 'object') {
      errors.push('assertions must be an array or object if provided');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings
  };
}

export function printValidationResult(result, scenarioPath) {
  console.log(`\nValidating scenario: ${scenarioPath}`);
  console.log('─'.repeat(50));

  if (result.valid) {
    console.log('✓ Scenario is valid');
  } else {
    console.log('✗ Scenario validation failed');
  }

  if (result.errors.length > 0) {
    console.log('\nErrors:');
    result.errors.forEach((err, i) => {
      console.log(`  ${i + 1}. ${err}`);
    });
  }

  if (result.warnings.length > 0) {
    console.log('\nWarnings:');
    result.warnings.forEach((warn, i) => {
      console.log(`  ${i + 1}. ${warn}`);
    });
  }

  console.log('');
  return result.valid;
}
