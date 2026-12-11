// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Action Vocabulary and Normalization for VCN-BENCH
 * Maps legacy actions to canonical actions for load-neutral semantics
 */

export const CanonicalActions = {
  CONTROL_SESSION_START: 'control.session.start',
  CONTROL_SESSION_STOP: 'control.session.stop',
  CONTROL_SETPOINT: 'control.setpoint',
  CONTROL_ENVELOPE: 'control.envelope',
  PROGRAM_ENROLL: 'program.enroll',
  PROGRAM_ENROLL_THEN_SESSION: 'program.enroll_then_session',
  PROGRAM_UNENROLL: 'program.unenroll',
  DEVICE_OFFLINE: 'device.offline',
  DEVICE_ONLINE: 'device.online'
};

const LEGACY_ACTION_MAP = {
  'start_charging': CanonicalActions.CONTROL_SESSION_START,
  'stop_charging': CanonicalActions.CONTROL_SESSION_STOP,
  'connect': CanonicalActions.PROGRAM_ENROLL,
  'disconnect': CanonicalActions.PROGRAM_UNENROLL
};

const CANONICAL_SET = new Set(Object.values(CanonicalActions));

export function normalizeAction(action) {
  if (CANONICAL_SET.has(action)) {
    return action;
  }
  
  if (LEGACY_ACTION_MAP[action]) {
    return LEGACY_ACTION_MAP[action];
  }
  
  return action;
}

export function isLegacyAction(action) {
  return Object.prototype.hasOwnProperty.call(LEGACY_ACTION_MAP, action);
}

export function isCanonicalAction(action) {
  return CANONICAL_SET.has(action);
}

export function getActionCategory(action) {
  const normalized = normalizeAction(action);
  
  if (normalized.startsWith('control.')) return 'control';
  if (normalized.startsWith('program.')) return 'program';
  if (normalized.startsWith('device.')) return 'device';
  
  return 'unknown';
}

export function getAllCanonicalActions() {
  return Object.values(CanonicalActions);
}

export function getLegacyActionMap() {
  return { ...LEGACY_ACTION_MAP };
}
