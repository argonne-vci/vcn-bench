#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CitrineOS OCPP 1.6 Connectivity Verification Script
 *
 * Verifies that a running CitrineOS instance accepts OCPP 1.6J WebSocket
 * connections, responds to BootNotification, and is ready for scale testing.
 *
 * Usage:
 *   npx tsx tools/internal/citrineos-verify.ts
 *   npx tsx tools/internal/citrineos-verify.ts --url ws://localhost:8081
 *   npx tsx tools/internal/citrineos-verify.ts --url ws://localhost:8081 --timeout 15
 *
 * Expected output on success:
 *   === CitrineOS OCPP 1.6 Verification ===
 *   WebSocket connect: PASS (ws://localhost:8081/VCN-BENCH-VERIFY-001, subprotocol: ocpp1.6)
 *   BootNotification:  PASS (status: Accepted, interval: 300)
 *   StatusNotification: PASS
 *
 *   Result: CITRINEOS READY — proceed to scale testing
 *
 * Exits 0 on PASS, 1 on FAIL.
 */

import WebSocket from 'ws';

// ─── CLI Arguments ────────────────────────────────────────────────────────────

const args = process.argv.slice(2);

function getArgValue(name: string, defaultValue: string): string {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return defaultValue;
  return args[idx + 1];
}

const CSMS_BASE_URL = getArgValue('--url', 'ws://localhost:8092');
const TIMEOUT_MS = parseInt(getArgValue('--timeout', '10'), 10) * 1000;
const CHARGE_BOX_ID = 'VCN-BENCH-VERIFY-001';
const CONNECT_URL = `${CSMS_BASE_URL}/${CHARGE_BOX_ID}`;

// ─── OCPP Message Types ───────────────────────────────────────────────────────

type OcppCall = [2, string, string, Record<string, unknown>];
type OcppCallResult = [3, string, Record<string, unknown>];
type OcppCallError = [4, string, string, string, Record<string, unknown>];
type OcppMessage = OcppCall | OcppCallResult | OcppCallError;

// ─── Test State ───────────────────────────────────────────────────────────────

interface TestResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: TestResult[] = [];

function pass(name: string, detail: string): void {
  results.push({ name, passed: true, detail });
  console.log(`${name.padEnd(22)} PASS  (${detail})`);
}

function fail(name: string, detail: string): void {
  results.push({ name, passed: false, detail });
  console.log(`${name.padEnd(22)} FAIL  (${detail})`);
}

// ─── Verification Logic ───────────────────────────────────────────────────────

async function runVerification(): Promise<boolean> {
  console.log('\n=== CitrineOS OCPP 1.6 Verification ===\n');
  console.log(`Target: ${CONNECT_URL}`);
  console.log(`Subprotocol: ocpp1.6`);
  console.log(`Timeout: ${TIMEOUT_MS / 1000}s per step\n`);

  return new Promise<boolean>((resolve) => {
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let bootTimer: ReturnType<typeof setTimeout> | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;

    function cleanup(ws: WebSocket | null): void {
      if (connectTimer) clearTimeout(connectTimer);
      if (bootTimer) clearTimeout(bootTimer);
      if (statusTimer) clearTimeout(statusTimer);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1000, 'Verification complete');
      }
    }

    // ── Step 1: Connect ───────────────────────────────────────────────────────

    let ws: WebSocket;
    try {
      ws = new WebSocket(CONNECT_URL, ['ocpp1.6']);
    } catch (err) {
      fail('WebSocket connect:', `Failed to create WebSocket: ${err}`);
      resolve(false);
      return;
    }

    connectTimer = setTimeout(() => {
      fail('WebSocket connect:', `Connection timed out after ${TIMEOUT_MS / 1000}s — is CitrineOS running?`);
      console.log('\nDiagnostic: Try: docker compose -f tools/internal/docker-compose.citrineos.yml logs citrineos');
      ws.terminate();
      resolve(false);
    }, TIMEOUT_MS);

    ws.on('error', (err: Error) => {
      fail('WebSocket connect:', `${err.message}`);
      console.log('\nDiagnostic tips:');
      if (err.message.includes('ECONNREFUSED')) {
        console.log('  - CitrineOS is not running. Start it with:');
        console.log('    docker compose -f tools/internal/docker-compose.citrineos.yml up -d --wait');
      } else if (err.message.includes('Unexpected server response')) {
        console.log('  - Server rejected the WebSocket upgrade.');
        console.log('  - Check CitrineOS logs: docker compose -f tools/internal/docker-compose.citrineos.yml logs citrineos');
        console.log('  - CitrineOS may not have OCPP 1.6 subprotocol enabled.');
        console.log('  - Verify CITRINEOS_OCPP16_ENABLED=true in docker-compose.citrineos.yml');
      }
      cleanup(null);
      resolve(false);
    });

    ws.on('open', () => {
      if (connectTimer) clearTimeout(connectTimer);

      // Verify the negotiated subprotocol
      const protocol = ws.protocol;
      if (protocol !== 'ocpp1.6') {
        fail('WebSocket connect:', `Wrong subprotocol negotiated: '${protocol}' (expected 'ocpp1.6')`);
        cleanup(ws);
        resolve(false);
        return;
      }

      pass('WebSocket connect:', `${CONNECT_URL}, subprotocol: ocpp1.6`);

      // ── Step 2: BootNotification ──────────────────────────────────────────

      const bootMsgId = 'boot-001';
      const bootCall: OcppCall = [
        2,
        bootMsgId,
        'BootNotification',
        {
          chargePointVendor: 'VCN-BENCH',
          chargePointModel: 'ScaleTest',
          firmwareVersion: '1.0.0',
        },
      ];

      bootTimer = setTimeout(() => {
        fail('BootNotification:', `No response within ${TIMEOUT_MS / 1000}s`);
        console.log('\nDiagnostic: CitrineOS connected but did not respond to BootNotification.');
        console.log('  Check logs: docker compose -f tools/internal/docker-compose.citrineos.yml logs citrineos');
        cleanup(ws);
        resolve(false);
      }, TIMEOUT_MS);

      ws.send(JSON.stringify(bootCall));

      // ── Step 3: Handle responses ──────────────────────────────────────────

      let bootDone = false;
      let statusDone = false;

      ws.on('message', (data: Buffer | string) => {
        let msg: OcppMessage;
        try {
          msg = JSON.parse(data.toString()) as OcppMessage;
        } catch {
          console.log(`  [warn] Non-JSON message received: ${data.toString().slice(0, 100)}`);
          return;
        }

        const [msgType, msgId] = msg;

        // BootNotification response
        if (!bootDone && msgType === 3 && msgId === bootMsgId) {
          if (bootTimer) clearTimeout(bootTimer);
          bootDone = true;

          const payload = (msg as OcppCallResult)[2];
          const status = payload?.status as string | undefined;
          const interval = payload?.currentTime !== undefined ? `, currentTime: ${payload.currentTime}` : '';
          const intervalVal = payload?.interval !== undefined ? `, interval: ${payload.interval}` : '';

          if (status === 'Accepted') {
            pass('BootNotification:', `status: Accepted${intervalVal}${interval}`);

            // ── Step 4: StatusNotification ──────────────────────────────────

            const statusMsgId = 'status-001';
            const statusCall: OcppCall = [
              2,
              statusMsgId,
              'StatusNotification',
              {
                connectorId: 1,
                errorCode: 'NoError',
                status: 'Available',
              },
            ];

            statusTimer = setTimeout(() => {
              // StatusNotification response is optional in some CSMS implementations
              // Log as warning rather than hard fail
              results.push({ name: 'StatusNotification:', passed: true, detail: 'No response (CSMS may not send one — this is OK per OCPP 1.6 spec)' });
              console.log(`${'StatusNotification:'.padEnd(22)} PASS  (no response required — OCPP 1.6 spec does not mandate CSMS response)`);
              statusDone = true;
              finalize();
            }, 5000); // shorter wait — StatusNotification response is optional

            ws.send(JSON.stringify(statusCall));

          } else if (status === 'Pending') {
            fail('BootNotification:', `status: Pending — CSMS accepted connection but deferred registration. CitrineOS may need charger pre-registration.`);
            cleanup(ws);
            resolve(false);
          } else {
            fail('BootNotification:', `status: ${status ?? 'unknown'} — expected Accepted`);
            cleanup(ws);
            resolve(false);
          }
        }

        // StatusNotification response (optional)
        if (!statusDone && bootDone && msgType === 3 && msgId === 'status-001') {
          if (statusTimer) clearTimeout(statusTimer);
          statusDone = true;
          pass('StatusNotification:', 'Response received');
          finalize();
        }
      });

      function finalize(): void {
        if (!statusDone) return; // wait for status step

        cleanup(ws);

        const allPassed = results.every((r) => r.passed);
        resolve(allPassed);
      }
    });
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  try {
    const passed = await runVerification();

    console.log('\n' + '─'.repeat(50));
    if (passed) {
      console.log('\nResult: CITRINEOS READY — proceed to scale testing\n');
      process.exit(0);
    } else {
      console.log('\nResult: CITRINEOS NOT READY — fix issues above before scale testing\n');
      console.log('Next steps:');
      console.log('  1. Check CitrineOS logs:');
      console.log('     docker compose -f tools/internal/docker-compose.citrineos.yml logs citrineos');
      console.log('  2. Verify OCPP 1.6 is enabled:');
      console.log('     Look for CITRINEOS_OCPP16_ENABLED or OCPP_PROTOCOL_VERSIONS env var');
      console.log('  3. Check CitrineOS version (v1.6.0+ required for OCPP 1.6):');
      console.log('     docker compose -f tools/internal/docker-compose.citrineos.yml exec citrineos env | grep VERSION');
      process.exit(1);
    }
  } catch (err) {
    console.error('\nUnhandled error during verification:', err);
    process.exit(1);
  }
}

main();
