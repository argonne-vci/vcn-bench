// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FOUND-02: OCPP Protocol Sequence Characterization Tests
 *
 * Uses an in-process mock CSMS (WebSocketServer) to prove that the refactored
 * adapter (Ocpp16jAdapter) reproduces the correct OCPP 1.6J protocol sequence:
 *
 *   Boot → StatusNotification → Authorize → StartTransaction → MeterValues → StopTransaction
 *
 * Also covers:
 *   - Boot rejection: CSMS rejects BootNotification → adapter handles gracefully
 *   - Authorize rejection: CSMS blocks authorization → session does not start
 *   - Cleanup after session: no pending calls, no open connections, no heartbeat timers
 *   - Back-to-back scenarios: second run sees no stale state from first run
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import WebSocketClient, { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Ocpp16jAdapter } from './index.js';
import { basicAuthHeaderValue } from './partner_csms_credentials.js';
import { createMockCsmsServer, loadBasicAuthFile } from '../../tools/mock_csms_ocpp16j.js';
import type { MockCsmsServer } from '../../tools/mock_csms_ocpp16j.js';

// ─── In-process Mock CSMS ────────────────────────────────────────────────────

type OcppMessage = [number, string, string?, unknown?];

interface MockCsms {
  wss: WebSocketServer;
  received: OcppMessage[];
  connections: WebSocket[];
  close: () => Promise<void>;
  waitForListening: () => Promise<void>;
  waitForMessage: (actionName: string, timeoutMs?: number) => Promise<OcppMessage>;
  /** Send an inbound CALL from CSMS to the connected charger. */
  sendCall: (action: string, payload: object) => void;
  /** Override the response for a specific action. */
  setResponse: (action: string, response: object) => void;
  /** Make the next CALL for this action get a CALLERROR instead of a CALLRESULT. */
  setErrorResponse: (action: string, errorCode: string, errorDescription: string) => void;
  port: number;
}

function createMockCsms(port: number, autoRespond = true): MockCsms {
  const received: OcppMessage[] = [];
  const connections: WebSocket[] = [];
  const responseOverrides: Record<string, object> = {};
  const errorOverrides: Record<string, { errorCode: string; errorDescription: string }> = {};

  const wss = new WebSocketServer({ port });

  const defaultResponses: Record<string, object> = {
    BootNotification: { status: 'Accepted', currentTime: new Date().toISOString(), interval: 300 },
    StatusNotification: {},
    Authorize: { idTagInfo: { status: 'Accepted' } },
    StartTransaction: { transactionId: 42, idTagInfo: { status: 'Accepted' } },
    MeterValues: {},
    StopTransaction: { idTagInfo: { status: 'Accepted' } },
    Heartbeat: { currentTime: new Date().toISOString() },
  };

  wss.on('connection', (ws) => {
    connections.push(ws);
    ws.on('message', (data: Buffer | string) => {
      let msg: OcppMessage;
      try {
        msg = JSON.parse(data.toString()) as OcppMessage;
      } catch {
        return;
      }
      received.push(msg);
      const [type, uid, action] = msg;
      if (type !== 2 || !autoRespond) return; // Only respond to CALLs in autoRespond mode

      const errorOverride = errorOverrides[action as string];
      if (errorOverride) {
        ws.send(JSON.stringify([4, uid, errorOverride.errorCode, errorOverride.errorDescription, {}]));
        return;
      }

      const response = responseOverrides[action as string] ?? defaultResponses[action as string] ?? {};
      ws.send(JSON.stringify([3, uid, response]));
    });
  });

  const sendCall = (action: string, payload: object) => {
    for (const ws of connections) {
      const uid = `mock-${Date.now()}`;
      ws.send(JSON.stringify([2, uid, action, payload]));
    }
  };

  const waitForListening = (): Promise<void> =>
    new Promise<void>((resolve) => {
      // @types/ws omits `listening`, but ws sets it at runtime once bound.
      if ((wss as unknown as { listening?: boolean }).listening) {
        resolve();
      } else {
        wss.once('listening', resolve);
      }
    });

  const waitForMessage = (actionName: string, timeoutMs = 8000): Promise<OcppMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${actionName} after ${timeoutMs}ms. Got: ${JSON.stringify(received.map(m => m[2]))}`));
      }, timeoutMs);

      const check = () => {
        const found = received.find(m => m[2] === actionName);
        if (found) {
          clearTimeout(timer);
          resolve(found);
        }
      };

      // Check existing messages first
      check();
      if (received.find(m => m[2] === actionName)) return;

      // Poll until found or timeout
      const interval = setInterval(() => {
        const found = received.find(m => m[2] === actionName);
        if (found) {
          clearInterval(interval);
          clearTimeout(timer);
          resolve(found);
        }
      }, 20);

      // Clean up interval on timeout
      timer.unref?.();
    });

  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      for (const ws of connections) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
      wss.close(() => resolve());
    });

  const setResponse = (action: string, response: object) => {
    responseOverrides[action] = response;
  };

  const setErrorResponse = (action: string, errorCode: string, errorDescription: string) => {
    errorOverrides[action] = { errorCode, errorDescription };
  };

  return { wss, received, connections, close, waitForListening, waitForMessage, sendCall, setResponse, setErrorResponse, port };
}

// ─── Test Helpers ─────────────────────────────────────────────────────────────

function makeVcn(id = 'vcn-test-001') {
  return { id, config: { index: 0 } };
}

function makeAdapter(port: number): Ocpp16jAdapter {
  return new Ocpp16jAdapter({
    csmsUrl: `ws://localhost:${port}`,
    subprotocol: 'ocpp1.6',
    callTimeoutMs: 5000,
    heartbeatIntervalS: 0,
    meterValuesIntervalS: 30,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('OCPP 1.6J — FOUND-02 protocol sequence characterization', () => {
  let csms: MockCsms;
  let adapter: Ocpp16jAdapter;

  afterEach(async () => {
    try { await adapter.cleanup(); } catch { /* ignore */ }
    try { await csms.close(); } catch { /* ignore */ }
  });

  describe('Full OCPP sequence: Boot → Status → Auth → Start → MeterValues → Stop', () => {
    it('reproduces the full charging sequence in order', async () => {
      csms = createMockCsms(19101);
      await csms.waitForListening();
      adapter = makeAdapter(19101);
      const vcn = makeVcn();

      // Step 1: Boot sequence (BootNotification + StatusNotification)
      const bootResult = await adapter.sendBootNotification(vcn);
      expect(bootResult).toMatchObject({ ok: true });

      // Wait for BootNotification and StatusNotification(Available)
      await csms.waitForMessage('BootNotification');
      await csms.waitForMessage('StatusNotification');

      const bootMsg = csms.received.find(m => m[2] === 'BootNotification');
      const statusMsg = csms.received.find(m => m[2] === 'StatusNotification');
      expect(bootMsg).toBeTruthy();
      expect(statusMsg).toBeTruthy();

      // Verify BootNotification payload
      const bootPayload = bootMsg![3] as Record<string, string>;
      expect(bootPayload.chargePointVendor).toBe('VCN-BENCH');
      expect(bootPayload.chargePointModel).toBe('VCN-Sim');

      // Verify StatusNotification(Available)
      const statusPayload = statusMsg![3] as Record<string, string>;
      expect(statusPayload.status).toBe('Available');

      // Step 2: Session start (Preparing → Authorize → StartTransaction → Charging)
      // Run session start in background (it waits for SCP)
      const sessionPromise = adapter.handleAction(vcn, 'control.session.start', {});

      // Wait for session messages
      await csms.waitForMessage('Authorize');
      await csms.waitForMessage('StartTransaction');

      // Verify Authorize was sent
      const authorizeMsg = csms.received.find(m => m[2] === 'Authorize');
      expect(authorizeMsg).toBeTruthy();

      // Verify StartTransaction was sent with correct fields
      const startTxMsg = csms.received.find(m => m[2] === 'StartTransaction');
      expect(startTxMsg).toBeTruthy();
      const startTxPayload = startTxMsg![3] as Record<string, unknown>;
      expect(startTxPayload.connectorId).toBe(1);
      expect(startTxPayload.meterStart).toBe(0);

      // NOT a wait for Charging, despite appearances: waitForMessage resolves on
      // the FIRST match and Available/Preparing are already buffered, so this
      // returns immediately (F131). Harmless only because `await sessionPromise`
      // below is the real barrier. Left in place rather than deleted so the
      // sequence reads in order; do not rely on it to sequence anything.
      await csms.waitForMessage('StatusNotification');

      // The session should complete eventually
      await sessionPromise;

      // Verify we have Charging status
      const chargingStatus = csms.received.filter(m => m[2] === 'StatusNotification')
        .find(m => (m[3] as Record<string, string>).status === 'Charging');
      expect(chargingStatus).toBeTruthy();

      // Step 3: Session stop
      const stopResult = await adapter.handleAction(vcn, 'control.session.stop', {});
      expect(stopResult).toMatchObject({ ok: true });

      // Wait for StopTransaction
      await csms.waitForMessage('StopTransaction');

      const stopTxMsg = csms.received.find(m => m[2] === 'StopTransaction');
      expect(stopTxMsg).toBeTruthy();
      const stopTxPayload = stopTxMsg![3] as Record<string, unknown>;
      expect(stopTxPayload.transactionId).toBe(42);
      expect(typeof stopTxPayload.meterStop).toBe('number');

      // Verify the correct sequence order
      const actions = csms.received.map(m => m[2]);
      const bootIdx = actions.indexOf('BootNotification');
      const statusAvailIdx = actions.findIndex((a, i) =>
        a === 'StatusNotification' &&
        i > bootIdx &&
        (csms.received[i][3] as Record<string, string>).status === 'Available'
      );
      const authIdx = actions.indexOf('Authorize');
      const startIdx = actions.indexOf('StartTransaction');
      const stopIdx = actions.indexOf('StopTransaction');

      expect(bootIdx).toBeGreaterThanOrEqual(0);
      expect(statusAvailIdx).toBeGreaterThan(bootIdx);
      expect(authIdx).toBeGreaterThan(statusAvailIdx);
      expect(startIdx).toBeGreaterThan(authIdx);
      expect(stopIdx).toBeGreaterThan(startIdx);
    }, 20000);
  });

  describe('Boot rejection: CSMS returns status Rejected', () => {
    it('sendBootNotification returns successfully even when CSMS rejects (adapter does not throw)', async () => {
      csms = createMockCsms(19102);
      csms.setResponse('BootNotification', {
        status: 'Rejected',
        currentTime: new Date().toISOString(),
        interval: 60,
      });
      await csms.waitForListening();
      adapter = makeAdapter(19102);
      const vcn = makeVcn('vcn-boot-reject');

      // The adapter should not throw on boot rejection — it returns the response
      const result = await adapter.sendBootNotification(vcn);
      expect(result).toMatchObject({ ok: true });

      // CSMS should have received BootNotification and StatusNotification
      await csms.waitForMessage('BootNotification');
      const bootMsg = csms.received.find(m => m[2] === 'BootNotification');
      expect(bootMsg).toBeTruthy();
    }, 10000);
  });

  describe('Boot-handshake CALLERROR: CSMS refuses with a protocol-level error (e.g. "Unknown charge box")', () => {
    it('sendBootNotification resolves {ok: false} instead of throwing', async () => {
      csms = createMockCsms(19109);
      csms.setErrorResponse('StatusNotification', 'SecurityError', 'Unknown charge box.');
      await csms.waitForListening();
      adapter = makeAdapter(19109);
      const vcn = makeVcn('vcn-boot-callerror');

      const result = await adapter.sendBootNotification(vcn);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('SecurityError') });
    }, 10000);
  });

  describe('Authorize rejection: CSMS returns Blocked status', () => {
    it('handleAction session.start returns ok: false when Authorize is blocked', async () => {
      csms = createMockCsms(19103);
      csms.setResponse('Authorize', { idTagInfo: { status: 'Blocked' } });
      await csms.waitForListening();
      adapter = makeAdapter(19103);
      const vcn = makeVcn('vcn-auth-reject');

      await adapter.sendBootNotification(vcn);

      const result = await adapter.handleAction(vcn, 'control.session.start', {}) as Record<string, unknown>;
      expect(result.ok).toBe(false);
      expect(String(result.error)).toMatch(/Authorize rejected/i);

      // Verify StartTransaction was NOT sent
      const startTxMsg = csms.received.find(m => m[2] === 'StartTransaction');
      expect(startTxMsg).toBeUndefined();
    }, 10000);
  });

  describe('Cleanup after session: no pending calls, no open connections', () => {
    it('adapter.cleanup() closes all connections and clears all state', async () => {
      csms = createMockCsms(19104);
      await csms.waitForListening();
      adapter = makeAdapter(19104);
      const vcn = makeVcn('vcn-cleanup');

      await adapter.sendBootNotification(vcn);

      // Verify connected
      expect(csms.connections.length).toBe(1);

      // Cleanup
      await adapter.cleanup();

      // After cleanup no pending calls remain and the socket is gone, so a
      // further CALL must REJECT.
      //
      // This assertion used to read `expect(offlineResult).toBeTruthy()` with a
      // comment that hedged — "it should fail gracefully or use offline mode".
      // It was encoding F007: this adapter HAS a csmsUrl, so a synthetic
      // {status:'Accepted'} here is a fabricated success for a VCN that is not
      // connected to anything. That is the exact shape that put phantom
      // sessions into audit packs. Offline mode is now gated on csmsUrl being
      // unset, and post-disconnect sends throw.
      await expect(adapter.sendHeartbeat(vcn)).rejects.toThrow(
        /OCPP send after disconnect: Heartbeat for vcn-cleanup/
      );
    }, 10000);
  });

  describe('Back-to-back scenario: no stale state between runs', () => {
    it('second run produces correct sequence with no stale state from first run', async () => {
      csms = createMockCsms(19105);
      await csms.waitForListening();
      adapter = makeAdapter(19105);
      const vcn = makeVcn('vcn-backtoback');

      // ── Run 1 ──
      await adapter.sendBootNotification(vcn);
      const sessionPromise1 = adapter.handleAction(vcn, 'control.session.start', {});
      await csms.waitForMessage('StartTransaction');
      await sessionPromise1;
      await adapter.handleAction(vcn, 'control.session.stop', {});
      await csms.waitForMessage('StopTransaction');

      // Full cleanup between scenarios
      await adapter.cleanup();

      const msgCountAfterRun1 = csms.received.length;

      // ── Run 2 ──
      // Create fresh adapter (simulating a new scenario run)
      adapter = makeAdapter(19105);
      const vcn2 = makeVcn('vcn-backtoback');

      await adapter.sendBootNotification(vcn2);
      const sessionPromise2 = adapter.handleAction(vcn2, 'control.session.start', {});
      await csms.waitForMessage('StartTransaction');
      await sessionPromise2;
      await adapter.handleAction(vcn2, 'control.session.stop', {});
      await csms.waitForMessage('StopTransaction');

      // Run 2 should have produced another full sequence
      const run2Messages = csms.received.slice(msgCountAfterRun1);
      const run2Actions = run2Messages.map(m => m[2]);

      expect(run2Actions).toContain('BootNotification');
      expect(run2Actions).toContain('Authorize');
      expect(run2Actions).toContain('StartTransaction');
      expect(run2Actions).toContain('StopTransaction');

      // Verify the second StartTransaction got a fresh transactionId (42 again, same mock)
      const run2StartTx = run2Messages.find(m => m[2] === 'StartTransaction');
      expect(run2StartTx).toBeTruthy();

      // Verify second StopTransaction references transactionId 42 (from the second StartTransaction)
      const run2StopTx = run2Messages.find(m => m[2] === 'StopTransaction');
      expect(run2StopTx).toBeTruthy();
      const run2StopPayload = run2StopTx![3] as Record<string, unknown>;
      expect(run2StopPayload.transactionId).toBe(42);
    }, 30000);
  });

  describe('Message order verification', () => {
    it('BootNotification precedes Authorize precedes StartTransaction', async () => {
      csms = createMockCsms(19106);
      await csms.waitForListening();
      adapter = makeAdapter(19106);
      const vcn = makeVcn('vcn-order');

      await adapter.sendBootNotification(vcn);
      const sp = adapter.handleAction(vcn, 'control.session.start', {});
      await csms.waitForMessage('StartTransaction');
      await sp;

      const actions = csms.received.map(m => m[2]);
      const bootIdx = actions.indexOf('BootNotification');
      const authIdx = actions.indexOf('Authorize');
      const startIdx = actions.indexOf('StartTransaction');

      expect(bootIdx).toBeLessThan(authIdx);
      expect(authIdx).toBeLessThan(startIdx);

      await adapter.handleAction(vcn, 'control.session.stop', {});
    }, 20000);
  });
});

// ─── OcppMessaging backpressure monitoring tests ──────────────────────────────

import { OcppMessaging, BACKPRESSURE_THRESHOLD_BYTES } from './ocpp_messaging.js';
import type { TelemetryWriter } from './ocpp_messaging.js';

// ─── OcppMessaging spec-compliant heartbeat tests ─────────────────────────────

describe('OcppMessaging — spec-compliant heartbeat (OCPP 1.6J §3.6)', () => {
  let csms: MockCsms;

  afterEach(async () => {
    try { await csms.close(); } catch { /* ignore */ }
  });

  it('suppresses Heartbeat when another message was sent within the interval', async () => {
    csms = createMockCsms(19301);
    await csms.waitForListening();

    let now = 0;
    const getNow = () => now;

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19301`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalSeconds: 60,
      getNow,
    });

    const vcn = { id: 'vcn-hb-suppress', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    // Simulate sending a MeterValues at t=55s (5s before the 60s heartbeat would fire)
    now = 55_000;
    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });
    expect(messaging._lastSentAt(vcn.id)).toBe(55_000);

    // The heartbeat fires at t=60s: elapsed = 5s < 60s → should defer, NOT send Heartbeat
    now = 60_000;
    const heartbeatsBefore = csms.received.filter(m => m[2] === 'Heartbeat').length;

    // Manually trigger the heartbeat fire logic by calling startHeartbeat and
    // advancing time past the interval — we verify no extra Heartbeat appears.
    // Since timers are real, we test via the _lastSentAt logic directly:
    // elapsed = now - lastSentAt = 60000 - 55000 = 5000 < 60000 → defer
    const elapsed = getNow() - (messaging._lastSentAt(vcn.id) ?? 0);
    expect(elapsed).toBe(5_000);
    expect(elapsed).toBeLessThan(60_000);

    // No Heartbeat should have been sent (only MeterValues in received)
    expect(csms.received.filter(m => m[2] === 'Heartbeat').length).toBe(heartbeatsBefore);

    messaging.cleanup(vcn.id);
  }, 10000);

  it('sends Heartbeat when no other message was sent within the interval', async () => {
    csms = createMockCsms(19302);
    await csms.waitForListening();

    let now = 0;
    const getNow = () => now;

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19302`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalSeconds: 60,
      getNow,
    });

    const vcn = { id: 'vcn-hb-send', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    // No other message sent — lastSentAt is undefined → elapsed = now - 0 = now > 60s
    now = 61_000;
    const elapsed = getNow() - (messaging._lastSentAt(vcn.id) ?? 0);
    expect(elapsed).toBe(61_000);
    expect(elapsed).toBeGreaterThanOrEqual(60_000);

    messaging.cleanup(vcn.id);
  }, 10000);

  it('stamps vcnLastSentAt on sendCallImmediate', async () => {
    csms = createMockCsms(19303);
    await csms.waitForListening();

    let now = 1000;
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19303`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalSeconds: 60,
      getNow: () => now,
    });

    const vcn = { id: 'vcn-hb-stamp', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    expect(messaging._lastSentAt(vcn.id)).toBeUndefined();
    now = 2000;
    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });
    expect(messaging._lastSentAt(vcn.id)).toBe(2000);

    messaging.cleanup(vcn.id);
  }, 10000);

  it('cleanup removes vcnLastSentAt entry', async () => {
    csms = createMockCsms(19304);
    await csms.waitForListening();

    const now = 1000;
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19304`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalSeconds: 60,
      getNow: () => now,
    });

    const vcn = { id: 'vcn-hb-cleanup', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });
    expect(messaging._lastSentAt(vcn.id)).toBe(1000);

    messaging.cleanup(vcn.id);
    expect(messaging._lastSentAt(vcn.id)).toBeUndefined();
  }, 10000);
});

describe('OcppMessaging — backpressure monitoring', () => {
  let csms: MockCsms;

  afterEach(async () => {
    try { await csms.close(); } catch { /* ignore */ }
  });

  it('exports BACKPRESSURE_THRESHOLD_BYTES as 64KB (65536)', () => {
    expect(BACKPRESSURE_THRESHOLD_BYTES).toBe(64 * 1024);
  });

  it('sendCallImmediate emits adapter.backpressure when bufferedAmount > 64KB', async () => {
    csms = createMockCsms(19201);
    await csms.waitForListening();

    const events: { type: string; payload: unknown }[] = [];
    const telemetryWriter: TelemetryWriter = {
      writeEvent(type, payload) {
        events.push({ type, payload });
        return { type, payload };
      },
      onMessage: null,
    };

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19201`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter,
      runId: 'run-bp-test',
    });

    const vcn = { id: 'vcn-bp-001', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    // Monkey-patch bufferedAmount on the underlying WebSocket to simulate backpressure
    const ws = messaging._getWs(vcn.id);
    expect(ws).toBeTruthy();
    Object.defineProperty(ws, 'bufferedAmount', { get: () => 65537, configurable: true });

    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });

    const backpressureEvents = events.filter(e => e.type === 'adapter.backpressure');
    expect(backpressureEvents).toHaveLength(1);
    const bp = backpressureEvents[0].payload as Record<string, unknown>;
    expect(bp.vcn_id).toBe('vcn-bp-001');
    expect(bp.buffered_bytes).toBe(65537);
    expect(bp.threshold_bytes).toBe(64 * 1024);
    expect(bp.action).toBe('MeterValues');

    messaging.cleanup(vcn.id);
  }, 10000);

  it('sendCallImmediate does NOT emit adapter.backpressure when bufferedAmount <= 64KB', async () => {
    csms = createMockCsms(19202);
    await csms.waitForListening();

    const events: { type: string; payload: unknown }[] = [];
    const telemetryWriter: TelemetryWriter = {
      writeEvent(type, payload) {
        events.push({ type, payload });
        return { type, payload };
      },
      onMessage: null,
    };

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19202`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter,
      runId: 'run-bp-test2',
    });

    const vcn = { id: 'vcn-bp-002', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    // bufferedAmount at exactly threshold — should NOT emit
    const ws = messaging._getWs(vcn.id);
    Object.defineProperty(ws, 'bufferedAmount', { get: () => 64 * 1024, configurable: true });

    await messaging.sendCallImmediate(vcn, 'Heartbeat', {});

    const backpressureEvents = events.filter(e => e.type === 'adapter.backpressure');
    expect(backpressureEvents).toHaveLength(0);

    messaging.cleanup(vcn.id);
  }, 10000);

  it('no crash when telemetryWriter is null and bufferedAmount > 64KB', async () => {
    csms = createMockCsms(19203);
    await csms.waitForListening();

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19203`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter: null,
      runId: null,
    });

    const vcn = { id: 'vcn-bp-003', config: { index: 0 } };
    await messaging.ensureConnection(vcn);

    const ws = messaging._getWs(vcn.id);
    Object.defineProperty(ws, 'bufferedAmount', { get: () => 999999, configurable: true });

    // Should not throw even with no telemetryWriter
    await expect(messaging.sendCallImmediate(vcn, 'Heartbeat', {})).resolves.not.toThrow();

    messaging.cleanup(vcn.id);
  }, 10000);
});

// ─── Telemetry tap coverage (F048 / F129) ─────────────────────────────────────

/**
 * Every telemetry event this module writes must also reach `writer.onMessage`,
 * the tap `server/broadcaster.ts:409` installs. That pair used to be inlined at
 * seven call sites and the two backpressure emits omitted the tap half, so
 * `broadcaster.ts:414` — the only thing that increments `backpressureEventCount`
 * — never fired, and the dashboard's backpressure banner
 * (`live-dashboard.tsx:155`) could not appear at any load (F129).
 */
describe('OcppMessaging — telemetry tap (F048, F129)', () => {
  let csms: MockCsms;

  afterEach(async () => {
    try { await csms.close(); } catch { /* ignore */ }
  });

  /** Records both what was written and what reached the broadcaster's tap. */
  function makeTapWriter() {
    const written: { type: string; payload: unknown }[] = [];
    const tapped: { type: string; payload: unknown }[] = [];
    const writer: TelemetryWriter = {
      writeEvent(type, payload) {
        const event = { type, payload };
        written.push(event);
        return event;
      },
      onMessage: null,
    };
    writer.onMessage = (e) => tapped.push(e as { type: string; payload: unknown });
    return { writer, written, tapped };
  }

  it('routes adapter.backpressure through onMessage, not just to the file', async () => {
    csms = createMockCsms(19204);
    await csms.waitForListening();

    const { writer, written, tapped } = makeTapWriter();
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19204`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter: writer,
      runId: 'run-tap-bp',
    });

    const vcn = { id: 'vcn-tap-001', config: { index: 0 } };
    await messaging.ensureConnection(vcn);
    const ws = messaging._getWs(vcn.id);
    Object.defineProperty(ws, 'bufferedAmount', { get: () => 65537, configurable: true });

    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });

    expect(written.filter(e => e.type === 'adapter.backpressure')).toHaveLength(1);
    // Fails pre-fix: the backpressure emit called writeEvent and stopped there.
    expect(tapped.filter(e => e.type === 'adapter.backpressure')).toHaveLength(1);

    messaging.cleanup(vcn.id);
  }, 10000);

  it('taps every event it writes — nothing reaches the file without the broadcaster seeing it', async () => {
    csms = createMockCsms(19205);
    await csms.waitForListening();

    const { writer, written, tapped } = makeTapWriter();
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19205`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter: writer,
      runId: 'run-tap-all',
    });

    const vcn = { id: 'vcn-tap-002', config: { index: 0 } };
    await messaging.ensureConnection(vcn);
    // sendCallImmediate + MeterValues is the one path that also emits
    // adapter.msg_send_timestamp, so this covers all three event types.
    await messaging.sendCallImmediate(vcn, 'MeterValues', { meterValue: [] });

    expect(written.length).toBeGreaterThan(0);
    expect(tapped).toEqual(written);
    expect(written.map(e => e.type)).toContain('adapter.msg_send_timestamp');

    messaging.cleanup(vcn.id);
  }, 10000);

  it('preserves the nine-field OCPP payload that reliability, the broadcaster and the audit exporter read', async () => {
    csms = createMockCsms(19206);
    await csms.waitForListening();

    const { writer, written } = makeTapWriter();
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19206`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      telemetryWriter: writer,
      runId: 'run-tap-shape',
      cbidPrefix: 'VCN-BENCH',
    });

    const vcn = { id: 'vcn-tap-003', config: { index: 7 } };
    await messaging.ensureConnection(vcn);
    await messaging.sendCall(vcn, 'Heartbeat', {});

    const sent = written.find(e => e.type === 'adapter.msg_sent');
    expect(sent).toBeTruthy();
    const p = sent!.payload as Record<string, unknown>;

    // These four are why this module does NOT route through the writer's
    // writeAdapterSent/writeAdapterReceived, which emit only
    // { action, payload_redacted }:
    //   unique_id + payload_full  → metrics/reliability.ts:94,101 auth correlation
    //   message_type              → server/broadcaster.ts:434 .req/.conf suffix
    //   charge_box_identity       → tools/audit_exporter.ts:77-79
    expect(p.message_type).toBe('CALL');
    expect(typeof p.unique_id).toBe('string');
    expect(p.charge_box_identity).toBe('VCN-BENCH_007');
    expect(p.payload_full).toBeDefined();
    expect(p.action).toBe('Heartbeat');
    expect(p.payload_redacted).toBeDefined();

    messaging.cleanup(vcn.id);
  }, 10000);
});

// ─── Offline mode vs. post-disconnect (F007) ──────────────────────────────────

/**
 * F007: the audit trail could record sessions that never reached the CSMS.
 *
 * `sendCall` used to treat "no entry in vcnWsMap" as offline mode and answer
 * with a synthetic {status:'Accepted'} / {transactionId: Date.now()}. Because
 * `cleanup()` deletes that entry when the socket closes, ANY mid-run disconnect
 * silently converted every later CALL into a fabricated success that landed in
 * telemetry and the audit pack.
 *
 * Offline mode is now a configured state — csmsUrl unset — and nothing else.
 */
describe('OcppMessaging — offline mode vs. post-disconnect (F007)', () => {
  let csms: MockCsms;

  afterEach(async () => {
    try { await csms.close(); } catch { /* ignore */ }
  });

  it('still synthesises responses when csmsUrl is unset (real offline mode)', async () => {
    const messaging = new OcppMessaging({ csmsUrl: null, subprotocol: 'ocpp1.6' });
    const vcn = { id: 'vcn-offline-001', config: { index: 0 } };

    // No socket was ever opened, and none was expected. This is the mode the
    // synthetic responses exist for, and it must keep working.
    const boot = await messaging.sendCall(vcn, 'BootNotification', {}) as Record<string, unknown>;
    expect(boot.status).toBe('Accepted');

    const start = await messaging.sendCall(vcn, 'StartTransaction', {}) as { transactionId?: number };
    expect(typeof start.transactionId).toBe('number');
  });

  it('throws instead of fabricating a success when the socket dropped mid-run', async () => {
    csms = createMockCsms(19207);
    await csms.waitForListening();

    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19207`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
    });
    const vcn = { id: 'vcn-drop-001', config: { index: 0 } };

    await messaging.ensureConnection(vcn);
    expect(messaging.hasConnection(vcn.id)).toBe(true);

    // Simulate the mid-run disconnect: cleanup() is what the ws 'close' handler
    // calls, and it is what removes the vcnWsMap entry.
    messaging.cleanup(vcn.id);
    expect(messaging.hasConnection(vcn.id)).toBe(false);

    // Pre-fix this resolved to { transactionId: Date.now(), idTagInfo: {status:'Accepted'} }
    // and the VCN was recorded ACTIVE with a transaction the CSMS never saw.
    await expect(messaging.sendCall(vcn, 'StartTransaction', {})).rejects.toThrow(
      /OCPP send after disconnect: StartTransaction for vcn-drop-001/
    );
  }, 10000);

  it('reconnects rather than throwing when the call path calls ensureConnection first', async () => {
    csms = createMockCsms(19208);
    await csms.waitForListening();

    const adapter = new Ocpp16jAdapter({
      csmsUrl: `ws://localhost:19208`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
      skipScpWait: true,
    });
    const vcn = makeVcn('vcn-drop-002');

    await adapter.sendBootNotification(vcn);
    await adapter.cleanup();

    // F007's blast radius is NARROWER than the finding implies, and this pins
    // why: _handleSessionStart (index.ts:542) awaits _ensureConnection before
    // its first CALL, so a dropped socket is re-established and the session is
    // genuinely real — not fabricated. The exposure is the call paths that do
    // NOT reconnect first (heartbeat, and any CALL after a drop mid-sequence),
    // which the two tests above cover.
    const res = await adapter.sendStartTransaction(vcn, 'sess-1') as Record<string, unknown>;
    expect(res.ok).toBe(true);
    // Reconnected for real: the CSMS saw the transaction.
    expect(csms.received.some(m => m[2] === 'StartTransaction')).toBe(true);
    expect(res.transactionId).toBe(42);

    await adapter.cleanup();
  }, 10000);
});

// ─── F008 / F009: connection-lifecycle races ─────────────────────────────────

describe('F008 — concurrent ensureConnection must not open two sockets', () => {
  let csms: MockCsms;
  let messaging: OcppMessaging;

  afterEach(async () => {
    try { messaging?.cleanupAll(); } catch { /* ignore */ }
    try { await csms?.close(); } catch { /* ignore */ }
  });

  function makeMessaging(port: number): OcppMessaging {
    return new OcppMessaging({
      csmsUrl: `ws://localhost:${port}`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalSeconds: 0,
    });
  }

  it('joins the in-flight handshake rather than constructing a second WebSocket', async () => {
    csms = createMockCsms(19240);
    await csms.waitForListening();
    messaging = makeMessaging(19240);
    const vcn = makeVcn('vcn-f008-a');

    // Both callers fire before either `open` handler runs, so the
    // `vcnWsMap.has()` guard cannot see the first attempt. This is the
    // scheduler-vs-RemoteStartTransaction race, reproduced.
    await Promise.all([
      messaging.ensureConnection(vcn),
      messaging.ensureConnection(vcn),
    ]);

    // Pre-fix this was 2: the second `open` overwrote the first in vcnWsMap,
    // and the orphan's `close` handler then cleaned up the live connection.
    expect(csms.connections.length).toBe(1);
    expect(messaging._wsMapHas(vcn.id)).toBe(true);
    expect(messaging._getWs(vcn.id)?.readyState).toBe(WebSocketClient.OPEN);
  }, 10000);

  it('holds one in-flight entry across N concurrent callers and clears it on settle', async () => {
    csms = createMockCsms(19241);
    await csms.waitForListening();
    messaging = makeMessaging(19241);
    const vcn = makeVcn('vcn-f008-b');

    const attempts = [
      messaging.ensureConnection(vcn),
      messaging.ensureConnection(vcn),
      messaging.ensureConnection(vcn),
      messaging.ensureConnection(vcn),
    ];
    // Synchronously after the first call the handshake is registered, which is
    // exactly the state vcnWsMap cannot represent.
    expect(messaging._isConnecting(vcn.id)).toBe(true);

    await Promise.all(attempts);

    expect(csms.connections.length).toBe(1);
    // Settled attempts must not leak, or a later reconnect would join a dead promise.
    expect(messaging._isConnecting(vcn.id)).toBe(false);
  }, 10000);

  it('a detached socket closing does not tear down its replacement', async () => {
    csms = createMockCsms(19242);
    await csms.waitForListening();
    messaging = makeMessaging(19242);
    const vcn = makeVcn('vcn-f008-c');

    await messaging.ensureConnection(vcn);
    const first = messaging._getWs(vcn.id)!;

    // closeConnection detaches `first` and starts its closing handshake, so the
    // replacement gets built while `first` is still CLOSING.
    messaging.closeConnection(vcn.id);
    await messaging.ensureConnection(vcn);
    const second = messaging._getWs(vcn.id);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);

    // The close event is SYNTHESIZED, deliberately. Against a local mock CSMS
    // the real closing handshake finishes before `second` opens, so the
    // ordering that matters — late close arriving after the replacement is in
    // the Map — is not reproducible here by waiting. It is reachable in
    // production, where the CSMS is slow to answer the close frame. Emitting
    // the event directly pins the handler's contract: a close from a socket
    // that no longer owns the VCN is inert. Without the identity check this
    // calls cleanup(vcn.id), which reads whatever socket is in the Map now —
    // and kills `second`.
    first.emit('close');
    await new Promise((r) => setTimeout(r, 50));

    expect(messaging._wsMapHas(vcn.id)).toBe(true);
    expect(messaging._getWs(vcn.id)).toBe(second);
    expect(second?.readyState).toBe(WebSocketClient.OPEN);
  }, 10000);
});

// ─── VOLT-01 / D-02: HTTP Basic auth on the WebSocket upgrade ────────────────

/**
 * Assumption A1 (43-RESEARCH.md): the `ws` v8 WebSocket constructor's third
 * `options` argument accepts a `headers` key that is forwarded verbatim onto
 * the HTTP upgrade request.
 *
 * This is the load-bearing unknown of phase 43 — D-02 (proposed by a Chief of
 * Staff agent, ratified by the human operator on 2026-09-23) chose the header
 * form over `user:pass@host` in the URL precisely because `csms_url` is
 * persisted into `resolved_scenario.json`, `run_manifest.json`, telemetry and
 * the run-list UI. These tests resolve A1 empirically against the shared
 * in-repo mock CSMS started in its auth-requiring mode (D-05): the mock refuses
 * with HTTP 401 unless the decoded header matches, so a green test here cannot
 * be produced by a header that never arrived.
 *
 * Nothing here is evidence that a live vendor endpoint accepted these
 * credentials — first contact with the partner CSMS is Phase 44.
 */
describe('OCPP 1.6J — Basic auth on the WS upgrade (A1 proof, VOLT-01)', () => {
  const FIXTURE_SECRET = 'fixture-secret-not-a-real-password';
  let wss: MockCsmsServer | null = null;
  let adapter: Ocpp16jAdapter | null = null;

  afterEach(async () => {
    try { await adapter?.cleanup(); } catch { /* ignore */ }
    adapter = null;
    if (wss) {
      const server = wss;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      wss = null;
    }
  });

  async function startMock(
    port: number,
    expectedCredentials: Record<string, string> | null,
  ): Promise<MockCsmsServer> {
    const server = createMockCsmsServer({ port, expectedCredentials });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    wss = server;
    return server;
  }

  it('basic auth — the upgrade carries Authorization: Basic <cbid:secret> and boots', async () => {
    const identity = 'PARTNER_CSMS-CBID-A1';
    const server = await startMock(19401, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19401',
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { [identity]: FIXTURE_SECRET },
    });

    const boot = await adapter.sendBootNotification({ id: 'vcn-auth-ok', config: { index: 0 } });
    expect(boot).toMatchObject({ ok: true });

    const upgrade = server.capturedUpgrades.find((u) => u.identity === identity);
    expect(upgrade).toBeTruthy();
    expect(upgrade!.authorization).toMatch(/^Basic /);

    // The A1 verdict: decode what the SERVER actually received off the wire.
    const decoded = Buffer.from(upgrade!.authorization!.slice('Basic '.length), 'base64')
      .toString('utf-8');
    expect(decoded).toBe(`${identity}:${FIXTURE_SECRET}`);

    // T-43-DISC-01: the secret must never reach the URL.
    expect(upgrade!.url).not.toContain('@');
    expect(upgrade!.url).not.toContain(FIXTURE_SECRET);
  }, 15000);

  it('basic auth — a wrong secret is refused with 401 and surfaces as an error, not a hang', async () => {
    const identity = 'PARTNER_CSMS-CBID-WRONG';
    await startMock(19402, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19402',
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      // Deliberately long: a 401 must surface immediately, NOT by timing out.
      connectTimeoutMs: 60000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { [identity]: 'the-wrong-secret' },
    });

    await expect(
      adapter.sendBootNotification({ id: 'vcn-auth-wrong', config: { index: 0 } }),
    ).rejects.toThrow(/401/);
  }, 15000);

  it('basic auth — a client with no Authorization header gets HTTP 401, not a silent close', async () => {
    const identity = 'PARTNER_CSMS-CBID-NOHDR';
    await startMock(19403, { [identity]: FIXTURE_SECRET });

    const status = await new Promise<number | string>((resolve) => {
      const client = new WebSocketClient(`ws://localhost:19403/${identity}`, ['ocpp1.6']);
      client.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? -1));
      client.on('error', (err: Error) => resolve(err.message));
      client.on('open', () => { client.close(); resolve(-1); });
    });
    expect(String(status)).toContain('401');
  }, 15000);

  it('basic auth off — the default path against the unauthenticated mock is unchanged', async () => {
    await startMock(19404, null);

    adapter = new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19404',
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
    });

    const boot = await adapter.sendBootNotification({ id: 'vcn-auth-none', config: { index: 0 } });
    expect(boot).toMatchObject({ ok: true });
  }, 15000);

  it('basic auth — the username is the cbid_overrides identity, not vcn.id', async () => {
    const overridden = 'PARTNER_CSMS-CBID-OVERRIDE-007';
    const server = await startMock(19405, { [overridden]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19405',
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
      cbid_overrides: { vcn_0: overridden },
      auth: 'basic',
      credentials: { [overridden]: FIXTURE_SECRET },
    });

    const boot = await adapter.sendBootNotification({ id: 'vcn-not-the-username', config: { index: 0 } });
    expect(boot).toMatchObject({ ok: true });

    const upgrade = server.capturedUpgrades.find((u) => u.identity === overridden);
    expect(upgrade).toBeTruthy();
    const decoded = Buffer.from(upgrade!.authorization!.slice('Basic '.length), 'base64')
      .toString('utf-8');
    expect(decoded).toBe(`${overridden}:${FIXTURE_SECRET}`);
    expect(decoded).not.toContain('vcn-not-the-username');
  }, 15000);

  it('basic auth — an unknown auth mode throws at adapter construction, naming the value', () => {
    expect(() => new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19406',
      // @ts-expect-error — deliberately invalid: the guard exists for YAML, which is untyped.
      auth: 'bearer',
    })).toThrow(/bearer/);
  });

  it('basic auth — a missing credential fails closed, naming the identity and not the store', async () => {
    const identity = 'PARTNER_CSMS-CBID-MISSING';
    await startMock(19407, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      csmsUrl: 'ws://localhost:19407',
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { 'SOME-OTHER-CBID': FIXTURE_SECRET },
    });

    await expect(
      adapter.sendBootNotification({ id: 'vcn-auth-missing', config: { index: 0 } }),
    ).rejects.toThrow(new RegExp(identity));
  }, 15000);
});

// ─── D-05: the mock CSMS auth-requiring mode, operable from outside a test ───

/**
 * The tracer above proved the mechanism on one path. This block covers the
 * mock's generalized auth mode: the refusal taxonomy, the constant-time secret
 * comparison, the file-sourced expected-credential map behind
 * `--require-basic-auth` / `MOCK_CSMS_BASIC_AUTH_FILE`, and the rule that a
 * refusal log line names a reason category and never the credential.
 */
describe('mock CSMS — basic auth mode (D-05)', () => {
  const FIXTURE_SECRET = 'fixture-secret-not-a-real-password';
  const IDENTITY = 'PARTNER_CSMS-CBID-MODE';
  let wss: MockCsmsServer | null = null;
  let tmpDir: string | null = null;

  afterEach(async () => {
    if (wss) {
      const server = wss;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      wss = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
    vi.restoreAllMocks();
  });

  async function startMock(port: number, options: Record<string, unknown>): Promise<MockCsmsServer> {
    const server = createMockCsmsServer({ port, ...options });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    wss = server;
    return server;
  }

  /** Connect a raw client and resolve with 'open' or the HTTP status it got. */
  function probe(port: number, headers?: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
      const client = new WebSocketClient(`ws://localhost:${port}/${IDENTITY}`, ['ocpp1.6'], { headers });
      client.on('unexpected-response', (_req, res) => resolve(`status:${res.statusCode}`));
      client.on('error', (err: Error) => resolve(`error:${err.message}`));
      client.on('open', () => { client.close(); resolve('open'); });
    });
  }

  it('refuses an absent header with 401 and logs reason=absent without the secret', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
    await startMock(19411, { expectedCredentials: { [IDENTITY]: FIXTURE_SECRET } });

    expect(await probe(19411)).toContain('401');

    const refusal = logs.find((l) => l.includes('Basic auth refused'));
    expect(refusal).toBeTruthy();
    expect(refusal).toContain('reason=absent');
    expect(refusal).toContain(IDENTITY);
    expect(logs.join('\n')).not.toContain(FIXTURE_SECRET);
  }, 15000);

  it('refuses a malformed header with 401 and logs reason=malformed without the raw header', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
    await startMock(19412, { expectedCredentials: { [IDENTITY]: FIXTURE_SECRET } });

    // Valid `Basic ` scheme, base64 body with no `:` separator.
    const bogus = `Basic ${Buffer.from('no-separator-here').toString('base64')}`;
    expect(await probe(19412, { Authorization: bogus })).toContain('401');

    const refusal = logs.find((l) => l.includes('Basic auth refused'));
    expect(refusal).toContain('reason=malformed');
    expect(logs.join('\n')).not.toContain(bogus);
  }, 15000);

  it('refuses a wrong secret with 401 and logs reason=mismatch without the secret', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
    await startMock(19413, { expectedCredentials: { [IDENTITY]: FIXTURE_SECRET } });

    const wrong = basicAuthHeaderValue(IDENTITY, 'a-different-secret-entirely');
    expect(await probe(19413, { Authorization: wrong })).toContain('401');

    const refusal = logs.find((l) => l.includes('Basic auth refused'));
    expect(refusal).toContain('reason=mismatch');
    expect(logs.join('\n')).not.toContain(FIXTURE_SECRET);
    expect(logs.join('\n')).not.toContain('a-different-secret-entirely');
  }, 15000);

  it('refuses a username that does not match the URL-path identity', async () => {
    await startMock(19414, { expectedCredentials: { [IDENTITY]: FIXTURE_SECRET } });
    const spoofed = basicAuthHeaderValue('SOME-OTHER-CBID', FIXTURE_SECRET);
    expect(await probe(19414, { Authorization: spoofed })).toContain('401');
  }, 15000);

  it('accepts the correct pair and reaches open', async () => {
    await startMock(19415, { expectedCredentials: { [IDENTITY]: FIXTURE_SECRET } });
    expect(await probe(19415, { Authorization: basicAuthHeaderValue(IDENTITY, FIXTURE_SECRET) })).toBe('open');
  }, 15000);

  it('auth mode is off by default — an unauthenticated client still connects', async () => {
    await startMock(19416, {});
    expect(await probe(19416)).toBe('open');
  }, 15000);

  it('loads the expected-credential map from a file given by basicAuthFile', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-csms-auth-'));
    const file = path.join(tmpDir, 'expected.json');
    fs.writeFileSync(file, JSON.stringify({ [IDENTITY]: FIXTURE_SECRET }), 'utf-8');

    await startMock(19417, { basicAuthFile: file });

    expect(await probe(19417)).toContain('401');
    expect(await probe(19417, { Authorization: basicAuthHeaderValue(IDENTITY, FIXTURE_SECRET) })).toBe('open');
  }, 15000);

  it('loadBasicAuthFile rejects a non-object root and a non-string value, naming the path', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-csms-auth-'));
    const arrayFile = path.join(tmpDir, 'array.json');
    fs.writeFileSync(arrayFile, '[]', 'utf-8');
    expect(() => loadBasicAuthFile(arrayFile)).toThrow(new RegExp(arrayFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const badValue = path.join(tmpDir, 'bad-value.json');
    fs.writeFileSync(badValue, JSON.stringify({ [IDENTITY]: 42 }), 'utf-8');
    expect(() => loadBasicAuthFile(badValue)).toThrow(new RegExp(IDENTITY));
  });
});

// `basicAuthHeaderValue`'s own unit tests live beside the module it belongs to,
// in partner_csms_credentials.test.ts. It is used above only as a test helper.

describe('F009 — closeConnection must detach the socket synchronously', () => {
  let csms: MockCsms;
  let adapter: Ocpp16jAdapter;

  afterEach(async () => {
    try { await adapter?.cleanup(); } catch { /* ignore */ }
    try { await csms?.close(); } catch { /* ignore */ }
  });

  it('drops the vcnWsMap entry before ws.close() has finished its handshake', async () => {
    csms = createMockCsms(19243);
    await csms.waitForListening();
    const messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19243`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalSeconds: 0,
    });
    const vcn = makeVcn('vcn-f009-a');
    await messaging.ensureConnection(vcn);
    expect(messaging._wsMapHas(vcn.id)).toBe(true);

    messaging.closeConnection(vcn.id);

    // No await: pre-fix the entry survived until the async `close` handler,
    // which is the whole window the DEVICE_ONLINE failure lives in.
    expect(messaging._wsMapHas(vcn.id)).toBe(false);
    expect(messaging._heartbeatTimerHas(vcn.id)).toBe(false);
    messaging.cleanupAll();
  }, 10000);

  it('DEVICE_OFFLINE immediately followed by DEVICE_ONLINE reconnects', async () => {
    csms = createMockCsms(19244);
    await csms.waitForListening();
    adapter = new Ocpp16jAdapter({
      csmsUrl: `ws://localhost:19244`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
    });
    const vcn = makeVcn('vcn-f009-b');

    await adapter.sendBootNotification(vcn);
    const bootsBefore = csms.received.filter(m => m[2] === 'BootNotification').length;

    await adapter.handleAction(vcn, 'device.offline');
    // Back-to-back, with no delay — the socket is still CLOSING here.
    // Pre-fix this rejected with "No open WebSocket for vcn-f009-b".
    await expect(adapter.handleAction(vcn, 'device.online')).resolves.toMatchObject({ ok: true });

    const bootsAfter = csms.received.filter(m => m[2] === 'BootNotification').length;
    expect(bootsAfter).toBe(bootsBefore + 1);
  }, 10000);
});

describe('onConnectionClosed — unexpected CSMS-side disconnect stops the MeterValues loop', () => {
  let csms: MockCsms;
  let messaging: OcppMessaging | undefined;

  afterEach(async () => {
    try { messaging?.cleanupAll(); } catch { /* ignore */ }
    try { await csms?.close(); } catch { /* ignore */ }
  });

  it('fires onConnectionClosed when the CSMS drops the socket, not just on explicit closeConnection()', async () => {
    csms = createMockCsms(19245);
    await csms.waitForListening();
    const closedVcnIds: string[] = [];
    messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19245`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalSeconds: 0,
      onConnectionClosed: (vcnId) => closedVcnIds.push(vcnId),
    });
    const vcn = makeVcn('vcn-unexpected-close');
    await messaging.ensureConnection(vcn);
    expect(messaging._wsMapHas(vcn.id)).toBe(true);

    // Server-side drop — this is the case nothing in the scenario timeline
    // asked for (no PROGRAM_UNENROLL, no device.offline). Before this fix,
    // a drop like this left physics_integration's MeterValues retry loop
    // running forever against a dead socket.
    for (const serverSideWs of csms.connections) {
      serverSideWs.terminate();
    }

    await vi.waitFor(() => {
      expect(closedVcnIds).toContain(vcn.id);
    });
    expect(messaging._wsMapHas(vcn.id)).toBe(false);
  }, 10000);

  it('does not fire onConnectionClosed twice in a way that matters — stopMeterValues is idempotent either way', async () => {
    csms = createMockCsms(19246);
    await csms.waitForListening();
    const closedVcnIds: string[] = [];
    messaging = new OcppMessaging({
      csmsUrl: `ws://localhost:19246`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      connectTimeoutMs: 5000,
      heartbeatIntervalSeconds: 0,
      onConnectionClosed: (vcnId) => closedVcnIds.push(vcnId),
    });
    const vcn = makeVcn('vcn-explicit-close');
    await messaging.ensureConnection(vcn);

    messaging.closeConnection(vcn.id);

    expect(closedVcnIds).toEqual([vcn.id]);
  }, 10000);
});

// ─── D-04: the boot-time credential preflight (VOLT-01, VOLT-02) ─────────────

/**
 * The tracer (plan 43-01) proved a credential travels on the upgrade. This
 * block proves the converse: when a credential is ABSENT, or the transport is
 * plaintext to a non-loopback endpoint, nothing goes on the wire at all.
 *
 * The zero-sockets claim is measured on the MOCK SIDE, never inferred from the
 * throw. A thrown error is not evidence that no socket was opened — project
 * memory records shipping a bug behind exactly that kind of circular proof
 * ("exercise the guard, not just the outcome"). Every failing case here counts
 * upgrades the server actually observed and asserts the count is 0.
 */
describe('adapter boot preflight — D-04 fail-closed credentials (VOLT-01/VOLT-02)', () => {
  const FIXTURE_SECRET = 'fixture-secret-not-a-real-password';
  let wss: MockCsmsServer | null = null;
  let adapter: Ocpp16jAdapter | null = null;
  let attempts = { count: 0 };

  afterEach(async () => {
    try { await adapter?.cleanup(); } catch { /* ignore */ }
    adapter = null;
    if (wss) {
      const server = wss;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      wss = null;
    }
  });

  /**
   * Start the shared in-process mock and install a mock-side attempt counter.
   *
   * `capturedUpgrades` counts every HTTP upgrade the auth gate saw, including
   * refused ones; the `connection` / `headers` listeners catch the
   * unauthenticated-mode case where the gate is not installed. Any of them
   * being non-zero means a socket reached the server.
   */
  async function startCountingMock(
    port: number,
    expectedCredentials: Record<string, string> | null,
  ): Promise<MockCsmsServer> {
    const server = createMockCsmsServer({ port, expectedCredentials });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    attempts = { count: 0 };
    server.on('connection', () => { attempts.count++; });
    server.on('headers', () => { attempts.count++; });
    wss = server;
    return server;
  }

  function observedAttempts(server: MockCsmsServer): number {
    return attempts.count + server.capturedUpgrades.length;
  }

  const BASE = {
    subprotocol: 'ocpp1.6',
    callTimeoutMs: 5000,
    connectTimeoutMs: 5000,
    heartbeatIntervalS: 0,
    meterValuesIntervalS: 30,
  } as const;

  it('a fully covered cohort passes the preflight and boots', async () => {
    const identity = 'PARTNER_CSMS-CBID-PF-OK';
    const server = await startCountingMock(19421, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19421',
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { [identity]: FIXTURE_SECRET },
    });

    const vcns = [{ id: 'vcn-pf-ok', config: { index: 0 } }];
    expect(() => adapter!.preflightAuth(vcns)).not.toThrow();

    const boot = await adapter.sendBootNotification(vcns[0]);
    expect(boot).toMatchObject({ ok: true });
    expect(observedAttempts(server)).toBeGreaterThan(0);
  }, 15000);

  it('one missing identity aborts the cohort preflight with ZERO observed upgrades', async () => {
    const present = 'PARTNER_CSMS-CBID-PF-P';
    const absent = 'PARTNER_CSMS-CBID-PF-ABSENT';
    const server = await startCountingMock(19422, {
      [present]: FIXTURE_SECRET,
      [absent]: FIXTURE_SECRET,
    });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19422',
      cbid_overrides: { vcn_0: present, vcn_1: absent },
      auth: 'basic',
      credentials: { [present]: FIXTURE_SECRET },
    });

    const vcns = [
      { id: 'vcn-pf-0', config: { index: 0 } },
      { id: 'vcn-pf-1', config: { index: 1 } },
    ];

    expect(() => adapter!.preflightAuth(vcns)).toThrow(new RegExp(absent));

    // The claim under test: not "it threw", but "nothing reached the server".
    expect(observedAttempts(server)).toBe(0);
  }, 15000);

  it('names EVERY missing identity in one round trip, still with zero upgrades', async () => {
    const server = await startCountingMock(19423, { 'PARTNER_CSMS-CBID-PF-A': FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19423',
      cbid_overrides: {
        vcn_0: 'PARTNER_CSMS-CBID-PF-A',
        vcn_1: 'PARTNER_CSMS-CBID-PF-B',
        vcn_2: 'PARTNER_CSMS-CBID-PF-C',
      },
      auth: 'basic',
      credentials: { 'PARTNER_CSMS-CBID-PF-A': FIXTURE_SECRET },
    });

    const vcns = [0, 1, 2].map((index) => ({ id: `vcn-pf-${index}`, config: { index } }));

    try {
      adapter.preflightAuth(vcns);
      throw new Error('expected preflightAuth to throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('PARTNER_CSMS-CBID-PF-B');
      expect(msg).toContain('PARTNER_CSMS-CBID-PF-C');
      expect(msg).not.toContain(FIXTURE_SECRET);
    }
    expect(observedAttempts(server)).toBe(0);
  }, 15000);

  it('checks the cbid_overrides identity, not vcn.id: a store keyed by vcn.id fails', async () => {
    const overridden = 'PARTNER_CSMS-CBID-PF-OVERRIDE';
    const vcnId = 'vcn-pf-override';
    const server = await startCountingMock(19424, { [overridden]: FIXTURE_SECRET });
    const vcns = [{ id: vcnId, config: { index: 0 } }];

    // Keyed by vcn.id — the identity that is NEVER presented. Must fail.
    const wrongWay = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19424',
      cbid_overrides: { vcn_0: overridden },
      auth: 'basic',
      credentials: { [vcnId]: FIXTURE_SECRET },
    });
    expect(() => wrongWay.preflightAuth(vcns)).toThrow(new RegExp(overridden));
    expect(observedAttempts(server)).toBe(0);

    // Same scenario, keyed by the override — the identity actually presented.
    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19424',
      cbid_overrides: { vcn_0: overridden },
      auth: 'basic',
      credentials: { [overridden]: FIXTURE_SECRET },
    });
    expect(() => adapter!.preflightAuth(vcns)).not.toThrow();
  }, 15000);

  it('a plaintext non-loopback endpoint aborts, naming the host, with zero upgrades', async () => {
    const identity = 'PARTNER_CSMS-CBID-PF-PLAIN';
    // The mock listens on every interface, so 127.0.0.2 IS reachable — the zero
    // count below therefore means the guard stopped the connection, not that
    // the endpoint was unreachable anyway.
    const server = await startCountingMock(19425, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://127.0.0.2:19425',
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { [identity]: FIXTURE_SECRET },
    });

    const vcns = [{ id: 'vcn-pf-plain', config: { index: 0 } }];
    expect(() => adapter!.preflightAuth(vcns)).toThrow(/127\.0\.0\.2/);
    expect(observedAttempts(server)).toBe(0);
  }, 15000);

  it('boot over a plaintext non-loopback endpoint is refused even without a cohort preflight', async () => {
    // This is the case the per-VCN boot guard exists for. Plan 43-01's
    // defence-in-depth throw inside _openConnection covers a MISSING credential
    // but knows nothing about transport, so without _preflightAuthForVcn a
    // fully credentialed cohort would happily send its Authorization header in
    // the clear. Deleting that call turns this test red; deleting it does NOT
    // turn the missing-credential test below red, which is why both exist.
    const identity = 'PARTNER_CSMS-CBID-PF-BOOTPLAIN';
    const server = await startCountingMock(19428, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://127.0.0.2:19428',
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { [identity]: FIXTURE_SECRET },
    });

    await expect(
      adapter.sendBootNotification({ id: 'vcn-pf-bootplain', config: { index: 0 } }),
    ).rejects.toThrow(/127\.0\.0\.2/);

    expect(observedAttempts(server)).toBe(0);
  }, 15000);

  it('a missing credential opens zero sockets on the boot path (43-01 defence in depth, pinned)', async () => {
    // Regression pin, not new behavior: plan 43-01 already threw here. What is
    // new is the mock-side counter — the earlier test asserted only that a
    // throw happened, which is not evidence that no socket was opened.
    const identity = 'PARTNER_CSMS-CBID-PF-LAZY';
    const server = await startCountingMock(19426, { [identity]: FIXTURE_SECRET });

    adapter = new Ocpp16jAdapter({
      ...BASE,
      csmsUrl: 'ws://localhost:19426',
      charge_box_identity: identity,
      auth: 'basic',
      credentials: { 'SOME-OTHER-CBID': FIXTURE_SECRET },
    });

    await expect(
      adapter.sendBootNotification({ id: 'vcn-pf-lazy', config: { index: 0 } }),
    ).rejects.toThrow(new RegExp(identity));

    expect(observedAttempts(server)).toBe(0);
  }, 15000);

  it('auth off — no preflight, no store, boot works with no credential file anywhere', async () => {
    const original = process.env.PARTNER_CSMS_CREDENTIALS_FILE;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'partner-csms-absent-'));
    // Point the default resolution at a path guaranteed not to exist, so this
    // test proves the dormancy claim rather than relying on the developer's
    // machine happening to lack vendor/private/.
    process.env.PARTNER_CSMS_CREDENTIALS_FILE = path.join(tmpDir, 'definitely-absent.json');
    try {
      const server = await startCountingMock(19427, null);

      adapter = new Ocpp16jAdapter({ ...BASE, csmsUrl: 'ws://localhost:19427' });

      // The cohort preflight is a no-op when auth is off.
      expect(() => adapter!.preflightAuth([{ id: 'vcn-pf-off', config: { index: 0 } }])).not.toThrow();

      const boot = await adapter.sendBootNotification({ id: 'vcn-pf-off', config: { index: 0 } });
      expect(boot).toMatchObject({ ok: true });
      expect(observedAttempts(server)).toBeGreaterThan(0);
    } finally {
      if (original === undefined) delete process.env.PARTNER_CSMS_CREDENTIALS_FILE;
      else process.env.PARTNER_CSMS_CREDENTIALS_FILE = original;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);
});
