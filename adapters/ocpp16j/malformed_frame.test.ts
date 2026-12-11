// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F096 — inbound frame validation at the primary external trust boundary.
 *
 * Before this, the only runtime check past `JSON.parse` was `Array.isArray`.
 * Every member was taken on a bare cast, so a CSMS sending `[2, null, 42, "str"]`
 * propagated `action = 42` into the dispatch switch and `payload = "str"` into
 * `_handleInboundCall`. Nothing crashed — the `default` branch absorbed it —
 * which is exactly why it survived this long.
 *
 * These push raw frames down a real WebSocket rather than calling the private
 * validator, because the defect was that nothing validated on the live path.
 *
 * Port: 19460 (dedicated — no other test file uses this range).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { Ocpp16jAdapter } from './index.js';

const PORT = 19460;

interface RawCsms {
  wss: WebSocketServer;
  /** Every frame the charger sent us, already JSON-parsed. */
  received: unknown[][];
  conn: Promise<WebSocket>;
  sendRaw: (frame: unknown) => Promise<void>;
  close: () => Promise<void>;
}

function createRawCsms(port: number): RawCsms {
  const received: unknown[][] = [];
  const sockets: WebSocket[] = [];
  const wss = new WebSocketServer({ port });

  let resolveConn: (ws: WebSocket) => void;
  const conn = new Promise<WebSocket>((r) => { resolveConn = r; });

  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (data: Buffer | string) => {
      let msg: unknown;
      try { msg = JSON.parse(typeof data === 'string' ? data : data.toString()); } catch { return; }
      if (Array.isArray(msg)) received.push(msg);
      // Answer BootNotification so the adapter reaches a connected state.
      if (msg && Array.isArray(msg) && msg[0] === 2 && msg[2] === 'BootNotification') {
        ws.send(JSON.stringify([3, msg[1], {
          status: 'Accepted', currentTime: new Date().toISOString(), interval: 300,
        }]));
      } else if (Array.isArray(msg) && msg[0] === 2) {
        ws.send(JSON.stringify([3, msg[1], {}]));
      }
    });
    resolveConn(ws);
  });

  return {
    wss,
    received,
    conn,
    async sendRaw(frame: unknown) {
      (await conn).send(JSON.stringify(frame));
      // One turn of the event loop is enough for the charger to process and reply.
      await new Promise((r) => setTimeout(r, 60));
    },
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) { try { s.terminate(); } catch { /* ignore */ } }
      wss.close(() => resolve());
    }),
  };
}

describe('inbound OCPP frame validation', () => {
  let csms: RawCsms;
  let adapter: Ocpp16jAdapter;

  afterEach(async () => {
    vi.restoreAllMocks();
    try { await adapter.cleanup(); } catch { /* ignore */ }
    try { await csms.close(); } catch { /* ignore */ }
  });

  /** Boot a charger connected to the raw CSMS and drain the boot traffic. */
  async function boot() {
    csms = createRawCsms(PORT);
    adapter = new Ocpp16jAdapter({
      csmsUrl: `ws://localhost:${PORT}`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 5000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: 30,
    });
    const vcn = { id: 'vcn-test-001', config: { index: 0 } };
    await adapter.sendBootNotification(vcn as never);
    await new Promise((r) => setTimeout(r, 80));
    csms.received.length = 0; // drop boot/status traffic
    return vcn;
  }

  /** CALLERROR frames the charger sent back. */
  const callErrors = () => csms.received.filter((m) => m[0] === 4);

  it('rejects the exact frame from the finding: [2, null, 42, "str"]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([2, null, 42, 'str']);

    expect(warn.mock.calls.some((c) => String(c[0]).includes('rejecting malformed frame'))).toBe(true);
    // uniqueId is not a string, so there is nothing to address a CALLERROR to.
    expect(callErrors()).toHaveLength(0);
  });

  it('answers a CALL with a bad action with a well-formed CALLERROR', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([2, 'uid-1', 42, {}]);

    const errs = callErrors();
    expect(errs).toHaveLength(1);
    // OCPP 1.6J CALLERROR is FIVE elements: [4, id, code, description, details].
    // The pre-existing sendResponse() builds a 3-element frame, which is why this
    // path got its own sender (F096).
    expect(errs[0]).toHaveLength(5);
    expect(errs[0][1]).toBe('uid-1');
    expect(errs[0][2]).toBe('FormationViolation');
    expect(typeof errs[0][3]).toBe('string');
  });

  it('rejects a CALL whose payload is a string, not an object', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([2, 'uid-2', 'RemoteStartTransaction', 'not-an-object']);

    expect(callErrors()).toHaveLength(1);
    expect(callErrors()[0][2]).toBe('FormationViolation');
  });

  it('rejects a truncated CALL', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([2, 'uid-3', 'TriggerMessage']); // payload missing

    expect(callErrors()).toHaveLength(1);
  });

  it('does not answer a malformed CALLRESULT — replying would be protocol noise', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([3, 'uid-4', 'payload-should-be-an-object']);

    expect(warn.mock.calls.some((c) => String(c[0]).includes('rejecting malformed frame'))).toBe(true);
    expect(callErrors()).toHaveLength(0);
  });

  it('still accepts well-formed inbound CALLs', async () => {
    // The guard must not break the real path. GetConfiguration is answered by
    // the adapter's inbound dispatch, so a CALLRESULT proves it got through.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([2, 'uid-ok', 'GetConfiguration', {}]);

    expect(callErrors()).toHaveLength(0);
    const results = csms.received.filter((m) => m[0] === 3 && m[1] === 'uid-ok');
    expect(results).toHaveLength(1);
  });

  it('tolerates a CALLRESULT with a null payload — real CSMSs send those', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();

    await csms.sendRaw([3, 'uid-5', null]);

    expect(warn.mock.calls.some((c) => String(c[0]).includes('rejecting malformed frame'))).toBe(false);
  });
});
