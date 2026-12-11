// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scale Regression Test — CI runs against in-process mock CSMS.
 *
 * For full-fidelity scale validation against the production CSMS:
 *   1. docker compose -f tools/internal/docker-compose.citrineos.yml up -d --wait
 *   2. npx tsx tools/internal/citrineos-verify.ts  (confirm OCPP 1.6 connectivity)
 *   3. npx tsx tools/vcn-bench.js scale-test --vcns 1000 --csms ws://localhost:8092
 *
 * CitrineOS is the primary scale-test target. This Vitest test uses
 * mock CSMS for CI portability only.
 *
 * SCALE-01 Criteria: MeterValues drift P99 < 500ms at 150 VCNs.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';
import { Ocpp16jAdapter } from './index.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// ─── Constants ────────────────────────────────────────────────────────────────

const VCN_COUNT = 150;
const METER_VALUES_INTERVAL_S = 10;
const METER_VALUES_ROUNDS = 3; // 3 intervals = 30s simulated at real-time
const TEST_PORT = 19300;

// Acceleration factor: run the MeterValues intervals at reduced wall-clock time.
// We want the test to complete in CI within 60s budget.
// 3 rounds at 10s real-time = 30s, plus boot/session overhead ~15s = ~45s.
// Using real-time is fine for CI at 3 rounds.

// ─── In-process Mock CSMS ─────────────────────────────────────────────────────

interface MockCsms {
  wss: WebSocketServer;
  meterValuesSent: { vcnId: string; ts: number }[];
  close: () => Promise<void>;
  waitForListening: () => Promise<void>;
}

function createScaleMockCsms(port: number): MockCsms {
  const meterValuesSent: { vcnId: string; ts: number }[] = [];

  const wss = new WebSocketServer({
    port,
    handleProtocols(protocols: Set<string>) {
      if (protocols.has('ocpp1.6')) return 'ocpp1.6';
      return false;
    },
  });

  wss.on('connection', (ws: WebSocket, req) => {
    // Extract VCN ID from URL path: /ocpp16j/<id> or /<id>
    const urlPath = (req as { url?: string }).url ?? '/';
    const parts = urlPath.split('/').filter(Boolean);
    let vcnId = 'unknown';
    if (parts.length >= 2 && parts[0] === 'ocpp16j') {
      vcnId = decodeURIComponent(parts[1]);
    } else if (parts.length >= 1) {
      vcnId = decodeURIComponent(parts[parts.length - 1]);
    }

    const captured = vcnId;

    ws.on('message', (data: Buffer | string) => {
      let msg: [number, string, string?, unknown?];
      try {
        msg = JSON.parse(data.toString()) as [number, string, string?, unknown?];
      } catch {
        return;
      }

      const [type, uid, action] = msg;
      if (type !== 2) return; // Only respond to CALLs

      // Track MeterValues receive timestamps (wall-clock)
      if (action === 'MeterValues') {
        meterValuesSent.push({ vcnId: captured, ts: Date.now() });
      }

      // Default OCPP 1.6 responses
      const responses: Record<string, object> = {
        BootNotification: { status: 'Accepted', currentTime: new Date().toISOString(), interval: 300 },
        StatusNotification: {},
        Authorize: { idTagInfo: { status: 'Accepted' } },
        StartTransaction: { transactionId: Math.floor(Math.random() * 1_000_000) + 1, idTagInfo: { status: 'Accepted' } },
        MeterValues: {},
        StopTransaction: { idTagInfo: { status: 'Accepted' } },
        Heartbeat: { currentTime: new Date().toISOString() },
      };

      const resp = responses[action as string] ?? {};

      // After StartTransaction: send SetChargingProfile so session starts cleanly
      if (action === 'StartTransaction') {
        const txResp = resp as { transactionId: number; idTagInfo: object };
        ws.send(JSON.stringify([3, uid, resp]));

        // Inject a minimal SetChargingProfile so the adapter SCP waiter resolves
        const scpUid = `csms-scp-${Date.now()}-${Math.random()}`;
        const scpPayload = {
          connectorId: 1,
          csChargingProfiles: {
            chargingProfileId: 1,
            transactionId: txResp.transactionId,
            stackLevel: 0,
            chargingProfilePurpose: 'TxProfile',
            chargingProfileKind: 'Relative',
            chargingSchedule: {
              chargingRateUnit: 'A',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 16, numberPhases: 1 }],
            },
          },
        };
        ws.send(JSON.stringify([2, scpUid, 'SetChargingProfile', scpPayload]));
        return; // Already sent response above
      }

      ws.send(JSON.stringify([3, uid, resp]));
    });

    ws.on('error', () => { /* ignore per-socket errors */ });
  });

  const waitForListening = (): Promise<void> =>
    new Promise<void>((resolve) => {
      // @types/ws omits `listening`, but ws sets it at runtime once bound.
      if ((wss as unknown as { listening?: boolean }).listening) resolve();
      else wss.once('listening', resolve);
    });

  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wss.clients.forEach(ws => { try { ws.terminate(); } catch { /* ignore */ } });
      wss.close(() => resolve());
    });

  return { wss, meterValuesSent, close, waitForListening };
}

// ─── Percentile Helper ────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

// ─── Test State ───────────────────────────────────────────────────────────────

let csms: MockCsms | null = null;
let adapter: Ocpp16jAdapter | null = null;

afterAll(async () => {
  if (adapter) {
    try { await adapter.cleanup(); } catch { /* ignore */ }
  }
  if (csms) {
    try { await csms.close(); } catch { /* ignore */ }
  }
});

// ─── Scale Regression Test ────────────────────────────────────────────────────

describe('scale regression', () => {
  it('150 VCNs complete with timing fidelity', async () => {
    // Start event loop lag monitor before the test
    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();

    // Create in-process mock CSMS
    csms = createScaleMockCsms(TEST_PORT);
    await csms.waitForListening();

    // Create adapter with short MeterValues interval for test speed
    adapter = new Ocpp16jAdapter({
      csmsUrl: `ws://localhost:${TEST_PORT}`,
      subprotocol: 'ocpp1.6',
      callTimeoutMs: 15000,
      heartbeatIntervalS: 0,
      meterValuesIntervalS: METER_VALUES_INTERVAL_S,
    });

    // Build VCN list
    const vcns = Array.from({ length: VCN_COUNT }, (_, i) => ({
      id: `vcn-scale-${String(i).padStart(4, '0')}`,
      config: { index: i },
    }));

    // ── Phase 1: Boot all VCNs (staggered to avoid thundering herd) ──────────
    const BOOT_STAGGER_MS = 10; // 10ms stagger = 1.5s total for 150 VCNs

    const bootPromises: Promise<unknown>[] = [];
    for (let i = 0; i < vcns.length; i++) {
      const vcn = vcns[i];
      const delay = i * BOOT_STAGGER_MS;
      const p = new Promise<void>(resolve => setTimeout(resolve, delay))
        .then(() => adapter!.sendBootNotification(vcn));
      bootPromises.push(p);
    }

    await Promise.all(bootPromises);

    // ── Phase 2: Start sessions for all VCNs ─────────────────────────────────
    // Stagger session starts to avoid overwhelming the mock CSMS
    const SESSION_STAGGER_MS = 5;
    const sessionStartPromises: Promise<unknown>[] = [];

    for (let i = 0; i < vcns.length; i++) {
      const vcn = vcns[i];
      const delay = i * SESSION_STAGGER_MS;
      const p = new Promise<void>(resolve => setTimeout(resolve, delay))
        .then(() => adapter!.handleAction(vcn, 'control.session.start', {}));
      sessionStartPromises.push(p);
    }

    await Promise.all(sessionStartPromises);

    // ── Phase 3: Let MeterValues run for METER_VALUES_ROUNDS intervals ────────
    // MeterValues interval is METER_VALUES_INTERVAL_S seconds.
    // Wait for (rounds + 0.5) intervals to ensure all VCNs have sent at least N rounds.
    const waitMs = (METER_VALUES_ROUNDS + 0.5) * METER_VALUES_INTERVAL_S * 1000;
    await new Promise<void>(resolve => setTimeout(resolve, waitMs));

    // ── Phase 4: Stop all sessions ────────────────────────────────────────────
    const stopPromises: Promise<unknown>[] = [];
    for (const vcn of vcns) {
      stopPromises.push(
        adapter!.handleAction(vcn, 'control.session.stop', {}).catch(() => { /* ignore stop errors */ })
      );
    }
    await Promise.allSettled(stopPromises);

    // Stop event loop monitor
    histogram.disable();

    // ── Compute MeterValues drift ─────────────────────────────────────────────
    // Group MeterValues by VCN, sort by timestamp, compute inter-arrival deltas.
    // Expected interval: METER_VALUES_INTERVAL_S * 1000 ms.
    // Drift = |actual_interval - expected_interval|.

    const expectedIntervalMs = METER_VALUES_INTERVAL_S * 1000;
    const driftSamples: number[] = [];

    const byVcn = new Map<string, number[]>();
    for (const { vcnId, ts } of csms.meterValuesSent) {
      if (!byVcn.has(vcnId)) byVcn.set(vcnId, []);
      byVcn.get(vcnId)!.push(ts);
    }

    for (const [, timestamps] of byVcn) {
      timestamps.sort((a, b) => a - b);
      for (let i = 1; i < timestamps.length; i++) {
        const actualInterval = timestamps[i] - timestamps[i - 1];
        const drift = Math.abs(actualInterval - expectedIntervalMs);
        driftSamples.push(drift);
      }
    }

    driftSamples.sort((a, b) => a - b);

    const driftP50 = percentile(driftSamples, 0.5);
    const driftP95 = percentile(driftSamples, 0.95);
    const driftP99 = percentile(driftSamples, 0.99);

    // ── Compute event loop lag percentiles ────────────────────────────────────
    const nsToMs = (ns: number) => ns / 1_000_000;
    const lagP99 = nsToMs(histogram.percentile(99));

    // ── Verify SCALE-01 criteria ──────────────────────────────────────────────
    const totalMeterValues = csms.meterValuesSent.length;
    const vcnsWithData = byVcn.size;

    // Log summary for diagnostics
    console.log(`\n  Scale Regression Results:`);
    console.log(`    VCNs: ${VCN_COUNT} | MeterValues received: ${totalMeterValues} | VCNs with data: ${vcnsWithData}`);
    if (driftSamples.length > 0) {
      console.log(`    Drift: P50=${driftP50.toFixed(0)}ms | P95=${driftP95.toFixed(0)}ms | P99=${driftP99.toFixed(0)}ms`);
    } else {
      console.log(`    Drift: no inter-arrival samples (need >= 2 MeterValues per VCN)`);
    }
    console.log(`    Event loop lag P99: ${lagP99.toFixed(1)}ms`);

    // SCALE-01: At least a significant fraction of VCNs must have sent MeterValues
    // (some may miss due to stagger timing at test boundaries — allow 70% minimum)
    expect(vcnsWithData).toBeGreaterThan(VCN_COUNT * 0.7);

    // SCALE-01: MeterValues drift P99 < 500ms (per locked decision)
    // Only assert if we have inter-arrival samples (need >= 2 rounds per VCN)
    if (driftSamples.length > 0) {
      expect(driftP99).toBeLessThan(500);
    }

    // Reasonable CI bound for event loop lag P99
    expect(lagP99).toBeLessThan(200);
  }, 60000); // 60s timeout for 150 concurrent connections
});
