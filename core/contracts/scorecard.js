// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scorecard Contract v1
 * Defines the structure for metrics/scorecard.json
 */

export const SCORECARD_VERSION = '1.0.0';

export const MetricStatus = {
  PASS: 'pass',
  FAIL: 'fail',
  NA: 'n/a',
  WARN: 'warn'
};

export function createScorecard(options) {
  const {
    runId,
    timestamp,
    overallStatus,
    metrics = []
  } = options;

  return {
    schema_version: SCORECARD_VERSION,
    run_id: runId,
    generated_at: timestamp,
    overall_status: overallStatus,
    metrics: metrics
  };
}

export function createMetricEntry(options) {
  const {
    name,
    status,
    value = null,
    threshold = null,
    unit = null,
    reason = null,
    details = {}
  } = options;

  return {
    name: name,
    status: status,
    value: value,
    threshold: threshold,
    unit: unit,
    reason: reason,
    details: details
  };
}

export function validateScorecard(scorecard) {
  const errors = [];

  if (!scorecard.schema_version) {
    errors.push('Missing schema_version');
  }
  if (!scorecard.run_id) {
    errors.push('Missing run_id');
  }
  if (!scorecard.overall_status) {
    errors.push('Missing overall_status');
  }
  if (!Array.isArray(scorecard.metrics)) {
    errors.push('metrics must be an array');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}
