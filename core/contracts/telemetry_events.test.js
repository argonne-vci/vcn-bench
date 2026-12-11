// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { EventTypes } from './telemetry_events.js';

/**
 * F109 — event-type names were half constants and half bare string literals,
 * sometimes both for the same event: writeMeterSample used 'model.meter_sample'
 * while writeDispatchPowerConfirmed two methods later used the constant.
 *
 * Five emitted types had no entry here at all. These pin the wire strings,
 * because the constants are only an improvement if their VALUES are unchanged —
 * a typo in one would not fail anything loudly. `control.setpoint_received` is
 * the worst case: the run-detail chart selects on it, so a wrong value would
 * quietly render an empty chart rather than raise an error.
 */
describe('EventTypes wire values', () => {
  it('pins the five names added in F109', () => {
    expect(EventTypes.MODEL_POWER_OUTPUT).toBe('model.power_output');
    expect(EventTypes.CONTROL_SETPOINT_RECEIVED).toBe('control.setpoint_received');
    expect(EventTypes.DISPATCH_RAISE_REACTED).toBe('dispatch.raise_reacted');
    expect(EventTypes.ADAPTER_BACKPRESSURE).toBe('adapter.backpressure');
    expect(EventTypes.ADAPTER_MSG_SEND_TIMESTAMP).toBe('adapter.msg_send_timestamp');
  });

  it('pins the pre-existing names the new code sits beside', () => {
    expect(EventTypes.MODEL_METER_SAMPLE).toBe('model.meter_sample');
    expect(EventTypes.DISPATCH_POWER_CONFIRMED).toBe('dispatch.power_confirmed');
    expect(EventTypes.DISPATCH_COMMAND_SENT).toBe('dispatch.command_sent');
  });

  it('has no duplicate values — two keys for one event would split every query', () => {
    const values = Object.values(EventTypes);
    expect(new Set(values).size).toBe(values.length);
  });

  it('uses dotted lower_snake names throughout', () => {
    for (const [key, value] of Object.entries(EventTypes)) {
      expect(value, `${key} should be a dotted name`).toMatch(/^[a-z]+(\.[a-z0-9_]+)+$/);
    }
  });
});
