// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Loader for VCN-BENCH
 * Loads, parses, and resolves scenario YAML files
 */

import { readFileSync } from 'fs';
import YAML from 'yaml';
import { normalizeAction } from './actions.js';
import { expandGenerators, isTemplateScenario } from './generator.js';

export function loadScenario(scenarioPath) {
  const content = readFileSync(scenarioPath, 'utf-8');
  const scenario = YAML.parse(content);
  return scenario;
}

export function resolveScenario(scenario, options = {}) {
  const { seed, startTime } = options;
  
  let workingScenario = { ...scenario };
  
  if (isTemplateScenario(workingScenario)) {
    workingScenario = expandGenerators(workingScenario, { seed });
  }
  
  const resolved = {
    ...workingScenario,
    _resolved: {
      seed: seed,
      start_time: startTime || new Date().toISOString(),
      resolved_at: new Date().toISOString()
    }
  };

  if (resolved.vcn_cohort && !resolved.vcn_cohort.count) {
    resolved.vcn_cohort.count = 1;
  }
  
  if (resolved.fleet && resolved.fleet.cohorts) {
    let totalCount = 0;
    for (const cohort of resolved.fleet.cohorts) {
      totalCount += cohort.count || 1;
    }
    if (!resolved.vcn_cohort) {
      resolved.vcn_cohort = { count: totalCount };
    }
  }

  if (resolved.timeline && Array.isArray(resolved.timeline)) {
    resolved.timeline = resolved.timeline.map((event, index) => {
      const normalizedAction = normalizeAction(event.action);

      // The ...event spread preserves all YAML fields including per-event-window fields:
      // event_window_id, compliance_threshold_pct, pre_event_observation_s, post_release_recovery_window_s
      // These are used by metric modules (Plans 03-05) for per-window compliance scoring.
      return {
        ...event,
        action: normalizedAction,
        _original_action: event.action !== normalizedAction ? event.action : undefined,
        _sequence: index
      };
    });
  }

  // response_config flows through via the top-level ...workingScenario spread above.
  // It provides: power_confirmed_threshold_pct, and other response tuning parameters.

  return resolved;
}
