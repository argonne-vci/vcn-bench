// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CR-01 + CR-03 — RemoteStopTransaction cleanup contract and connectorId.
 *
 * Proves:
 *   CR-01: CSMS-initiated RemoteStopTransaction performs the full FOUND-06
 *          cleanup contract (physicsIntegration.cleanup + setPhysicsUpdater(null)),
 *          matching _handleSessionStop's teardown ordering.
 *   CR-03: sendStatusNotification emits the configured connectorId, not a
 *          hardcoded 1.
 *
 * Port: 19420 (dedicated — no other test file uses this port range).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { Ocpp16jAdapter } from './index.js';

// ─── In-process Mock CSMS (same pattern as ocpp_messaging.test.ts) ────────────

type OcppMessage = [number, string, string?, unknown?];

interface MockCsms {
  wss: WebSocketServer;
  received: OcppMessage[];
  connections: WebSocket[];
  close: () => Promise<void>;
  waitForListening: () => Promise<void>;
  waitForMessage: (
    actionName: string,
    opts?: { timeoutMs?: number; where?: (payload: Record<string, unknown>) => boolean },
  ) => Promise<OcppMessage>;
  sendCall: (action: string, payload: object) => void;
  setResponse: (action: string, response: object) => void;
  port: number;
}

function createMockCsms(port: number, autoRespond = true): MockCsms {
  const received: OcppMessage[] = [];
  const connections: WebSocket[] = [];
  const responseOverrides: Record<string, object> = {};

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
      if (type !== 2 || !autoRespond) return;

      const response = responseOverrides[action as string] ?? defaultResponses[action as string] ?? {};
      ws.send(JSON.stringify([3, uid, response]));
    });
  });

  const sendCall = (action: string, payload: object) => {
    for (const ws of connections) {
      const uid = `mock-csms-${Date.now()}`;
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

  /**
   * Resolve when a matching CALL has been received.
   *
   * `where` matters (F131): this resolves on the FIRST match, and a single
   * sequence can send the same action more than once. RemoteStopTransaction
   * emits StatusNotification(SuspendedEV) → StopTransaction →
   * StatusNotification(Available), so a bare wait for 'StatusNotification'
   * returns the SuspendedEV one — before the stop has even been sent — and the
   * caller's assertions then race the still-running teardown. Pass `where` to
   * pin the specific occurrence you mean.
   */
  const waitForMessage = (
    actionName: string,
    opts: { timeoutMs?: number; where?: (payload: Record<string, unknown>) => boolean } = {},
  ): Promise<OcppMessage> =>
    new Promise((resolve, reject) => {
      const { timeoutMs = 10000, where } = opts;
      const find = () =>
        received.find(
          (m) => m[2] === actionName && (!where || where((m[3] ?? {}) as Record<string, unknown>)),
        );

      const first = find();
      if (first) {
        resolve(first);
        return;
      }

      // `interval` is created first so the timeout can clear it; its own callback
      // references `timer`, which is assigned synchronously on the next line and
      // so is always bound by the time the callback can run (>= 20ms later).
      const interval = setInterval(() => {
        const found = find();
        if (found) {
          clearInterval(interval);
          clearTimeout(timer);
          resolve(found);
        }
      }, 20);

      const timer = setTimeout(() => {
        // Clear the poller too — leaving it running leaks a timer per timeout.
        clearInterval(interval);
        reject(new Error(`Timed out waiting for ${actionName} after ${timeoutMs}ms. Got: ${JSON.stringify(received.map(m => m[2]))}`));
      }, timeoutMs);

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

  return { wss, received, connections, close, waitForListening, sendCall, waitForMessage, setResponse, port };
}

// ─── Test Helpers ─────────────────────────────────────────────────────────────

function makeVcn(id = 'vcn-remote-stop-001') {
  const calls: unknown[] = [];
  return {
    id,
    config: { index: 0 },
    setPhysicsUpdater: (fn: unknown) => { calls.push(fn); },
    __updaterCalls: calls,
  };
}

function makeAdapter(port: number, connectorId = 1): Ocpp16jAdapter {
  return new Ocpp16jAdapter({
    csmsUrl: `ws://localhost:${port}`,
    subprotocol: 'ocpp1.6',
    callTimeoutMs: 5000,
    heartbeatIntervalS: 0,
    meterValuesIntervalS: 30,
    skipScpWait: true,
    connector_id: connectorId,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('RemoteStopTransaction — CR-01 cleanup contract + CR-03 connectorId', () => {
  let csms: MockCsms;
  let adapter: Ocpp16jAdapter;

  afterEach(async () => {
    try { await adapter.cleanup(); } catch { /* ignore */ }
    try { await csms.close(); } catch { /* ignore */ }
  });

  it('CR-01 happy path: RemoteStopTransaction cleans up physics simulator and clears updater', async () => {
    csms = createMockCsms(19420);
    await csms.waitForListening();
    adapter = makeAdapter(19420);
    const vcn = makeVcn('vcn-remote-cr01-happy');
    const vcnId = vcn.id;

    // Boot + session start (skipScpWait=true so session start resolves immediately)
    await adapter.sendBootNotification(vcn);
    await adapter.handleAction(vcn, 'control.session.start', {});

    // PRECONDITION: physics simulator must be set after session start
    expect((adapter as any).physicsIntegration._simulatorHas(vcnId)).toBe(true);

    // Clear received messages so we can detect StopTransaction cleanly
    csms.received.length = 0;

    // CSMS sends RemoteStopTransaction — transactionId 42 is the mock's default
    csms.sendCall('RemoteStopTransaction', { transactionId: 42 });

    // The adapter must send StopTransaction back (OCPP sequence must not be broken)
    const stopTxMsg = await csms.waitForMessage('StopTransaction');
    expect(stopTxMsg).toBeTruthy();
    expect(stopTxMsg[2]).toBe('StopTransaction');

    // Allow the async IIFE to complete. Must pin status:'Available' — the IIFE
    // sends StatusNotification(SuspendedEV) BEFORE StopTransaction, so a bare
    // wait here matched that one and the assertions below raced the teardown.
    // Passed in isolation, failed under full-suite load (F131).
    const finalStatus = await csms.waitForMessage('StatusNotification', {
      where: (p) => p.status === 'Available',
    });
    // Pins the diagnosis: the FIRST StatusNotification in the buffer is
    // SuspendedEV, so an unfiltered wait resolves on the wrong one.
    const firstStatus = csms.received.find((m) => m[2] === 'StatusNotification');
    expect((firstStatus![3] as Record<string, string>).status).toBe('SuspendedEV');
    expect((finalStatus[3] as Record<string, string>).status).toBe('Available');

    // CR-01: simulator must be gone after remote stop
    expect((adapter as any).physicsIntegration._simulatorHas(vcnId)).toBe(false);

    // CR-01: setPhysicsUpdater must have been called with null exactly once
    const updaterCalls = vcn.__updaterCalls;
    const nullCalls = updaterCalls.filter(c => c === null);
    expect(nullCalls.length).toBe(1);
  }, 20000);

  it('CR-01 negative control: mismatched transactionId is Rejected; simulator survives', async () => {
    csms = createMockCsms(19421);
    await csms.waitForListening();
    adapter = makeAdapter(19421);
    const vcn = makeVcn('vcn-remote-cr01-neg');
    const vcnId = vcn.id;

    await adapter.sendBootNotification(vcn);
    await adapter.handleAction(vcn, 'control.session.start', {});

    // PRECONDITION
    expect((adapter as any).physicsIntegration._simulatorHas(vcnId)).toBe(true);

    csms.received.length = 0;

    // Send RemoteStopTransaction with WRONG transactionId (999 !== 42)
    csms.sendCall('RemoteStopTransaction', { transactionId: 999 });

    // Wait briefly for the adapter to respond (Rejected CALLRESULT)
    // The adapter should respond synchronously before the async IIFE runs
    await new Promise(resolve => setTimeout(resolve, 500));

    // Find the CALLRESULT for RemoteStopTransaction — should be Rejected
    const remoteStopResult = csms.received.find(m => m[0] === 3) as [3, string, Record<string, unknown>] | undefined;
    expect(remoteStopResult).toBeTruthy();
    expect(remoteStopResult![2].status).toBe('Rejected');

    // CR-01 negative: simulator must STILL be present (no cleanup on rejected path)
    expect((adapter as any).physicsIntegration._simulatorHas(vcnId)).toBe(true);
  }, 15000);

  it('F049: remote stop waits for the in-flight CALLRESULT before sending the stop sequence', async () => {
    csms = createMockCsms(19423);
    await csms.waitForListening();
    adapter = makeAdapter(19423);
    const vcn = makeVcn('vcn-remote-f049');

    await adapter.sendBootNotification(vcn);
    await adapter.handleAction(vcn, 'control.session.start', {});
    csms.received.length = 0;

    // Hold a call "in flight" for the first few polls. The drain loop lives in
    // _handleSessionStop; before F049 the remote-stop path had its own copy of
    // the teardown with no drain, so this stub was never consulted and
    // SuspendedEV went out on top of the pending call.
    const messaging = (adapter as any).ocppMessaging;
    const realHasPendingCall = messaging.hasPendingCall.bind(messaging);
    let pendingPolls = 3;
    messaging.hasPendingCall = (vcnId: string) =>
      pendingPolls-- > 0 ? true : realHasPendingCall(vcnId);

    csms.sendCall('RemoteStopTransaction', { transactionId: 42 });
    await csms.waitForMessage('StopTransaction');

    // The drain loop must have been polled, and nothing may have been sent
    // while it still reported a call outstanding.
    expect(pendingPolls).toBeLessThanOrEqual(0);
    const firstSent = csms.received.find(m => m[0] === 2);
    expect(firstSent?.[2]).toBe('StatusNotification');
    expect((firstSent![3] as Record<string, unknown>).status).toBe('SuspendedEV');
  }, 20000);

  it('CR-03: adapter with connector_id:2 emits StatusNotification with connectorId 2', async () => {
    csms = createMockCsms(19422);
    await csms.waitForListening();
    adapter = makeAdapter(19422, 2);
    const vcn = makeVcn('vcn-remote-cr03');

    await adapter.sendBootNotification(vcn);

    // Direct call to the public sendStatusNotification method
    await adapter.sendStatusNotification(vcn, 'Charging');

    // Find the StatusNotification with status === 'Charging'
    const chargingNotif = csms.received.find(
      m => m[2] === 'StatusNotification' && (m[3] as Record<string, unknown>)?.status === 'Charging'
    );
    expect(chargingNotif).toBeTruthy();
    expect((chargingNotif![3] as Record<string, unknown>).connectorId).toBe(2);
  }, 10000);
});
