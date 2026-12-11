// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * SessionManager unit tests
 *
 * Covers:
 *  - FOUND-05 race condition: startSession/stopSession set isActive atomically
 *    (before caller sends response, not after)
 *  - FOUND-06 memory leak: cleanup(vcnId) flushes all 3 Maps; idempotent
 *  - FOUND-04 concurrent session lifecycle: rapid start→stop does not corrupt state
 *  - Basic state management: transactionId, lastAuthorizeStatus
 *  - SCP waiter lifecycle
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { SessionManager } from './session_manager.js';
import type { ScpWaiter } from './session_manager.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeManager() {
  return new SessionManager();
}

// ─── FOUND-05 Race Condition Tests ───────────────────────────────────────────

describe('SessionManager — FOUND-05 race condition', () => {
  let sm: SessionManager;

  beforeEach(() => {
    sm = makeManager();
  });

  it('isActive returns true immediately after startSession (before response sent)', () => {
    // FOUND-05: state must be set atomically — no window where isActive is false
    sm.startSession('vcn-1', 42);
    // Check before any response would be sent — must already be active
    expect(sm.isActive('vcn-1')).toBe(true);
    expect(sm.getTransactionId('vcn-1')).toBe(42);
  });

  it('isActive returns false immediately after stopSession (before response sent)', () => {
    sm.startSession('vcn-1', 42);
    sm.stopSession('vcn-1');
    // Check before any response would be sent — must already be inactive
    expect(sm.isActive('vcn-1')).toBe(false);
  });

  it('rapid start then stop leaves final state as inactive', () => {
    sm.startSession('vcn-1', 1);
    expect(sm.isActive('vcn-1')).toBe(true);
    sm.stopSession('vcn-1');
    expect(sm.isActive('vcn-1')).toBe(false);
    expect(sm.getTransactionId('vcn-1')).toBeUndefined();
  });

  it('startSession with new txId overwrites previous session', () => {
    sm.startSession('vcn-1', 100);
    sm.startSession('vcn-1', 200);
    expect(sm.getTransactionId('vcn-1')).toBe(200);
    expect(sm.isActive('vcn-1')).toBe(true);
  });

  it('stopSession does not throw when no session was started', () => {
    expect(() => sm.stopSession('vcn-never-started')).not.toThrow();
    expect(sm.isActive('vcn-never-started')).toBe(false);
  });
});

// ─── FOUND-04 Concurrent Session Lifecycle ───────────────────────────────────

describe('SessionManager — FOUND-04 concurrent lifecycle', () => {
  let sm: SessionManager;

  beforeEach(() => {
    sm = makeManager();
  });

  it('concurrent RemoteStart then RemoteStop — final state: inactive, transactionId cleared', () => {
    // Simulate: RemoteStart fires, sets session active
    sm.startSession('vcn-1', 10);
    expect(sm.isActive('vcn-1')).toBe(true);

    // Immediately: RemoteStop fires while MeterValues could still be running
    sm.stopSession('vcn-1');
    expect(sm.isActive('vcn-1')).toBe(false);
    expect(sm.getTransactionId('vcn-1')).toBeUndefined();
  });

  it('double RemoteStart (second overwrites first) — final state: active with txId2', () => {
    sm.startSession('vcn-1', 1);
    sm.startSession('vcn-1', 2);
    expect(sm.isActive('vcn-1')).toBe(true);
    expect(sm.getTransactionId('vcn-1')).toBe(2);
  });

  it('double RemoteStop — idempotent, no error', () => {
    sm.startSession('vcn-1', 5);
    sm.stopSession('vcn-1');
    expect(() => sm.stopSession('vcn-1')).not.toThrow();
    expect(sm.isActive('vcn-1')).toBe(false);
  });

  it('SCP waiter lifecycle: set, resolve, verify resolved and cleaned up', () => {
    const resolved: boolean[] = [];
    const fakeTimer = setTimeout(() => {}, 100000) as ReturnType<typeof setTimeout>;
    clearTimeout(fakeTimer); // don't actually wait

    const waiter: ScpWaiter = {
      resolve: (v) => resolved.push(v),
      timer: fakeTimer,
    };

    sm.setScpWaiter('vcn-1', waiter);
    expect(sm.hasScpWaiter('vcn-1')).toBe(true);

    sm.resolveScpWaiter('vcn-1', true);
    expect(resolved).toEqual([true]);
    expect(sm.hasScpWaiter('vcn-1')).toBe(false);
  });

  it('resolveScpWaiter is safe when no waiter exists', () => {
    expect(() => sm.resolveScpWaiter('vcn-no-waiter', true)).not.toThrow();
  });
});

// ─── FOUND-06 Memory Leak Tests ──────────────────────────────────────────────

describe('SessionManager — FOUND-06 memory leak / cleanup', () => {
  let sm: SessionManager;

  beforeEach(() => {
    vi.useFakeTimers();
    sm = makeManager();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('cleanup(vcnId) clears all 3 Maps for that vcnId', () => {
    const vcnId = 'vcn-leak';

    // Populate all three Maps
    sm.startSession(vcnId, 99);
    sm.setLastAuthorizeStatus(vcnId, 'Accepted');

    const waiter: ScpWaiter = {
      resolve: () => {},
      timer: setTimeout(() => {}, 60000),
    };
    sm.setScpWaiter(vcnId, waiter);

    sm.setEnergyTargetResolver(vcnId, () => {});

    // Verify they exist
    expect(sm._stateHas(vcnId)).toBe(true);
    expect(sm._scpWaitersHas(vcnId)).toBe(true);
    expect(sm._energyTargetResolversHas(vcnId)).toBe(true);

    // Cleanup
    sm.cleanup(vcnId);

    // All three Maps must be empty for vcnId
    expect(sm.isActive(vcnId)).toBe(false);
    expect(sm.getTransactionId(vcnId)).toBeUndefined();
    expect(sm._stateHas(vcnId)).toBe(false);
    expect(sm._scpWaitersHas(vcnId)).toBe(false);
    expect(sm._energyTargetResolversHas(vcnId)).toBe(false);
  });

  it('cleanup is idempotent — calling twice does not throw', () => {
    const vcnId = 'vcn-idempotent';
    sm.startSession(vcnId, 1);
    sm.cleanup(vcnId);
    expect(() => sm.cleanup(vcnId)).not.toThrow();
  });

  it('cleanup on unknown vcnId does not throw', () => {
    expect(() => sm.cleanup('vcn-nonexistent')).not.toThrow();
  });

  it('cleanup does not affect other vcnIds', () => {
    sm.startSession('vcn-a', 10);
    sm.startSession('vcn-b', 20);

    sm.cleanup('vcn-a');

    expect(sm.isActive('vcn-a')).toBe(false);
    expect(sm._stateHas('vcn-a')).toBe(false);
    // vcn-b untouched
    expect(sm.isActive('vcn-b')).toBe(true);
    expect(sm.getTransactionId('vcn-b')).toBe(20);
  });

  it('cleanup clears SCP waiter timer (no leaked timeout)', () => {
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    const vcnId = 'vcn-timer';
    const timer = setTimeout(() => {}, 9999);
    sm.setScpWaiter(vcnId, { resolve: () => {}, timer });
    sm.cleanup(vcnId);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    clearTimeoutSpy.mockRestore();
  });
});

// ─── Basic State Management ───────────────────────────────────────────────────

describe('SessionManager — basic state management', () => {
  let sm: SessionManager;

  beforeEach(() => {
    sm = makeManager();
  });

  it('getLastAuthorizeStatus returns undefined when not set', () => {
    expect(sm.getLastAuthorizeStatus('vcn-1')).toBeUndefined();
  });

  it('setLastAuthorizeStatus / getLastAuthorizeStatus roundtrip', () => {
    sm.setLastAuthorizeStatus('vcn-1', 'Accepted');
    expect(sm.getLastAuthorizeStatus('vcn-1')).toBe('Accepted');
  });

  it('setLastAuthorizeStatus does not clobber existing session state', () => {
    sm.startSession('vcn-1', 7);
    sm.setLastAuthorizeStatus('vcn-1', 'Blocked');
    expect(sm.isActive('vcn-1')).toBe(true);
    expect(sm.getTransactionId('vcn-1')).toBe(7);
    expect(sm.getLastAuthorizeStatus('vcn-1')).toBe('Blocked');
  });

  it('getTransactionId returns undefined when no session', () => {
    expect(sm.getTransactionId('vcn-new')).toBeUndefined();
  });

  it('isActive returns false when no session', () => {
    expect(sm.isActive('vcn-new')).toBe(false);
  });

  it('energy target resolver roundtrip', () => {
    const resolver = vi.fn();
    sm.setEnergyTargetResolver('vcn-1', resolver);
    expect(sm.hasEnergyTargetResolver('vcn-1')).toBe(true);
    const r = sm.getEnergyTargetResolver('vcn-1');
    expect(r).toBe(resolver);
    sm.deleteEnergyTargetResolver('vcn-1');
    expect(sm.hasEnergyTargetResolver('vcn-1')).toBe(false);
  });

  it('targetEnergyKwh stored and retrieved via state', () => {
    sm.setTargetEnergyKwh('vcn-1', 50);
    expect(sm.getTargetEnergyKwh('vcn-1')).toBe(50);
  });

  it('deleteScpWaiter removes waiter without resolving it', () => {
    const resolve = vi.fn();
    sm.setScpWaiter('vcn-1', {
      resolve,
      timer: setTimeout(() => {}, 100000),
    });
    sm.deleteScpWaiter('vcn-1');
    expect(sm.hasScpWaiter('vcn-1')).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });
});
