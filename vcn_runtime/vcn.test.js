// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VCN, VcnState } from './vcn.js';

/**
 * Coverage for enrollThenSession's session-stop timer (F018).
 *
 * The timer used to be a bare setTimeout with no stored handle: at 1000 VCNs
 * that left 1000 live 600s timers that survived unenroll() and kept the Node
 * process alive after the run finished. These tests assert the handle is now
 * stored and cleared on every path that ends a session.
 */
describe('VCN session-stop timer lifecycle (F018)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms a stop timer on enrollThenSession and fires it at session_duration_ms', async () => {
    const vcn = new VCN('vcn-001');

    await vcn.enrollThenSession({ session_duration_ms: 600000 });

    expect(vcn.state).toBe(VcnState.ACTIVE);
    expect(vcn.sessionStopTimer).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(600000);

    // No adapter, so stopSession's cleanup() runs synchronously.
    expect(vcn.state).toBe(VcnState.ENROLLED);
    expect(vcn.sessionStopTimer).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the pending timer on unenroll', async () => {
    const vcn = new VCN('vcn-002');
    await vcn.enrollThenSession({ session_duration_ms: 600000 });
    expect(vi.getTimerCount()).toBe(1);

    await vcn.unenroll();

    expect(vcn.state).toBe(VcnState.IDLE);
    expect(vcn.sessionStopTimer).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the pending timer on an explicit stopSession', async () => {
    const vcn = new VCN('vcn-003');
    await vcn.enrollThenSession({ session_duration_ms: 600000 });
    expect(vi.getTimerCount()).toBe(1);

    await vcn.stopSession();

    expect(vcn.state).toBe(VcnState.ENROLLED);
    expect(vcn.sessionStopTimer).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timers behind across a fleet of VCNs that all unenroll', async () => {
    const fleet = Array.from({ length: 50 }, (_, i) => new VCN(`vcn-${i}`));

    for (const vcn of fleet) {
      await vcn.enrollThenSession({ session_duration_ms: 600000 });
    }
    expect(vi.getTimerCount()).toBe(50);

    for (const vcn of fleet) {
      await vcn.unenroll();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a redundant stopSession() after the VCN already finished is a no-op, not a throw', async () => {
    // Mirrors a scenario timeline where each VCN's own session_duration_ms
    // auto-stop fires, then a later blanket "stop all" sweep reaches the same
    // VCN. That second stop used to throw "Cannot stop session from state:
    // enrolled" — which the scheduler scored as a fatal per-VCN failure,
    // driving vcn_success_rate to 0% on runs that were otherwise fully healthy.
    const vcn = new VCN('vcn-004');
    await vcn.enrollThenSession({ session_duration_ms: 600000 });
    await vi.advanceTimersByTimeAsync(600000);
    expect(vcn.state).toBe(VcnState.ENROLLED);

    await expect(vcn.stopSession()).resolves.toEqual({ success: true, alreadyStopped: true });
    expect(vcn.state).toBe(VcnState.ENROLLED);
  });
});

/**
 * VcnState.ERROR was defined but never assigned anywhere in the codebase — a
 * CSMS-level boot rejection (e.g. a vendor CALLERROR like "Unknown charge
 * box") left the VCN stuck reporting ENROLLED, with no signal that it had
 * never actually joined the fleet. adapters/ocpp16j/index.ts now reports a
 * boot-handshake CALLERROR as `{ ok: false, error }` instead of throwing;
 * these pin that enroll()/enrollThenSession() turn that into VcnState.ERROR.
 */
describe('VCN boot-rejection error state', () => {
  it('enroll() moves to ERROR when the adapter reports a failed boot', async () => {
    const vcn = new VCN('vcn-rejected');
    vcn.setAdapter({
      sendBootNotification: async () => ({ ok: false, error: 'SecurityError: Unknown charge box.' }),
    });

    const result = await vcn.enroll();

    expect(vcn.state).toBe(VcnState.ERROR);
    expect(result).toEqual({ success: false, error: 'SecurityError: Unknown charge box.' });
  });

  it('enroll() still reaches ENROLLED when the adapter boot succeeds', async () => {
    const vcn = new VCN('vcn-ok');
    vcn.setAdapter({ sendBootNotification: async () => ({ ok: true }) });

    await vcn.enroll();

    expect(vcn.state).toBe(VcnState.ENROLLED);
  });

  it('enrollThenSession() moves to ERROR and never attempts to start a session', async () => {
    const vcn = new VCN('vcn-rejected-fleet');
    let startTransactionCalled = false;
    vcn.setAdapter({
      sendBootNotification: async () => ({ ok: false, error: 'SecurityError: Unknown charge box.' }),
      sendStartTransaction: async () => {
        startTransactionCalled = true;
        return { ok: true };
      },
    });

    const result = await vcn.enrollThenSession({ session_duration_ms: 600000 });

    expect(vcn.state).toBe(VcnState.ERROR);
    expect(startTransactionCalled).toBe(false);
    expect(result).toEqual({ success: false, error: 'SecurityError: Unknown charge box.' });
  });

  it('startSession() moves to ERROR instead of leaving the VCN stuck looking ENROLLED when the adapter throws (e.g. a CALL timeout)', async () => {
    const vcn = new VCN('vcn-timeout');
    vcn.setAdapter({
      sendBootNotification: async () => ({ ok: true }),
      sendStartTransaction: async () => {
        throw new Error('CALL timeout for StartTransaction (abc123)');
      },
    });
    await vcn.enroll();

    const result = await vcn.startSession('session-1', {});

    expect(vcn.state).toBe(VcnState.ERROR);
    expect(vcn.currentSessionId).toBeNull();
    expect(result).toEqual({ success: false, error: 'CALL timeout for StartTransaction (abc123)' });
  });

  // F156: a thrown connection failure (e.g. a WebSocket connect timeout) during
  // BootNotification used to propagate uncaught out of enroll(), get silently
  // swallowed by the scheduler's per-event try/catch, and leave the VCN looking
  // ENROLLED forever with zero telemetry trace of the failure — sibling bug to
  // the startSession() throw case above, fixed the same way.
  it('enroll() moves to ERROR instead of leaving the VCN stuck looking ENROLLED when the adapter throws (e.g. a connection timeout)', async () => {
    const vcn = new VCN('vcn-connect-timeout');
    vcn.setAdapter({
      sendBootNotification: async () => {
        throw new Error('WebSocket connection timeout after 10000ms for vcn-connect-timeout');
      },
    });

    const result = await vcn.enroll();

    expect(vcn.state).toBe(VcnState.ERROR);
    expect(result).toEqual({
      success: false,
      error: 'WebSocket connection timeout after 10000ms for vcn-connect-timeout',
    });
  });

  it('enrollThenSession() moves to ERROR and never attempts to start a session when the adapter throws during boot', async () => {
    const vcn = new VCN('vcn-connect-timeout-fleet');
    let startTransactionCalled = false;
    vcn.setAdapter({
      sendBootNotification: async () => {
        throw new Error('WebSocket connection timeout after 10000ms for vcn-connect-timeout-fleet');
      },
      sendStartTransaction: async () => {
        startTransactionCalled = true;
        return { ok: true };
      },
    });

    const result = await vcn.enrollThenSession({ session_duration_ms: 600000 });

    expect(vcn.state).toBe(VcnState.ERROR);
    expect(startTransactionCalled).toBe(false);
    expect(result).toEqual({
      success: false,
      error: 'WebSocket connection timeout after 10000ms for vcn-connect-timeout-fleet',
    });
  });
});
