// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scale Test Module for VCN-BENCH
 *
 * Runs a minimal built-in scenario against any CSMS to measure:
 *   - MeterValues drift (P50/P95/P99)
 *   - Event loop lag (P50/P95/P99)
 *   - Peak memory (RSS + heapUsed)
 *   - Backpressure event count
 *
 * Usage (via vcn-bench CLI):
 *   npx tsx tools/vcn-bench.js scale-test --csms ws://localhost:9000 --vcns 10 --duration 5
 */

import { monitorEventLoopDelay } from 'node:perf_hooks';
// @ts-expect-error — JS module without type declarations (F094)
import { createClock } from '../vcn_runtime/clock.js';
// @ts-expect-error — JS module without type declarations (F094)
import { createVcnCohort } from '../vcn_runtime/vcn.js';
import { createAdapter } from '../adapters/index.js';
// @ts-expect-error — JS module without type declarations (F094)
import { TelemetryWriter } from '../telemetry/writer.js';
// @ts-expect-error — JS module without type declarations (F094)
import { generateRunId } from '../core/utils/ids.js';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScaleTestOptions {
  csms: string;
  vcns: number;
  duration: number;
  meterInterval: number;
  concurrency: number;
  skipScpWait?: boolean;
}

interface ScaleTestMetrics {
  meterValuesDrift: { p50: number; p95: number; p99: number };
  eventLoopLag: { p50: number; p95: number; p99: number };
  memory: { peakRssMb: number; peakHeapMb: number };
  backpressure: { events: number; affectedVcns: Set<string> };
  scheduler: { total: number; succeeded: number; failed: number; failures: string[] };
  meterValuesCount: number;
  vcnsWithData: number;
}

// ─── Percentile Helper ────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

// ─── Scale Test Runner ────────────────────────────────────────────────────────

export async function runScaleTest(opts: ScaleTestOptions): Promise<void> {
  // meterInterval is part of ScaleTestOptions but the adapter owns the MeterValues
  // cadence, so it is intentionally not destructured here.
  const { csms, vcns: vcnCount, duration, concurrency, skipScpWait } = opts;

  console.log('');
  console.log('┌─────────────────────────────────────────────────┐');
  console.log('│  VCN-BENCH Scale Test                               │');
  console.log('└─────────────────────────────────────────────────┘');
  console.log('');
  console.log(`  VCNs: ${vcnCount} | Duration: ${duration}s | Concurrency: ${concurrency} | CSMS: ${csms}${skipScpWait ? ' | Skip SCP Wait' : ''}`);
  console.log('');

  // ── Temp output directory ──────────────────────────────────────────────────

  const outDir = join(tmpdir(), `vcn-bench-scale-test-${Date.now()}`);
  mkdirSync(join(outDir, 'telemetry'), { recursive: true });

  // ── Telemetry writer ───────────────────────────────────────────────────────

  const telemetryPath = join(outDir, 'telemetry', 'events.jsonl');
  const telemetryWriter = new TelemetryWriter(telemetryPath);
  telemetryWriter.init();

  const runId = generateRunId(12345);
  const startTimeIso = new Date().toISOString();
  telemetryWriter.writeRunStarted(runId, 'scale-test', 12345, startTimeIso);

  // ── Clock (real-time for wall-clock accuracy in scale test) ────────────────

  const clock = createClock('real_time', { speed: 1 });
  clock.start(startTimeIso);
  telemetryWriter.setClock(clock);

  // ── VCN cohort ────────────────────────────────────────────────────────────

  console.log(`  Creating ${vcnCount} VCNs...`);
  const vcnList = createVcnCohort(vcnCount, 12345, {});

  // ── Adapter (OCPP 1.6J pointing at --csms target) ─────────────────────────

  const adapter = createAdapter('ocpp16j', {
    csmsUrl: csms,
    meterValuesIntervalS: 5,
    connectTimeoutMs: 10000,
    callTimeoutMs: 15000,
    voltageV: 240, // NA L2 split-phase; must be one of bridge.ts VALID_NOMINAL_VOLTAGES (230 is not)
    perVcnIdTag: true,
    skipScpWait: !!skipScpWait,
  });
  adapter.setTelemetryWriter(telemetryWriter);
  adapter.setRunId(runId);
  adapter.setClock(clock);

  // Wire VCNs to adapter
  for (const vcn of vcnList) {
    vcn.setAdapter(adapter);
    vcn.setTelemetryWriter(telemetryWriter);
    vcn.setRunId(runId);
  }

  const SETPOINT_KW = 7;
  const actionResults: { action: string; vcnId: string; success: boolean; error?: string }[] = [];

  // ── Event loop lag monitor ─────────────────────────────────────────────────

  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  // ── Memory sampling ────────────────────────────────────────────────────────

  let peakRssBytes = 0;
  let peakHeapBytes = 0;

  const memSampler = setInterval(() => {
    const mem = process.memoryUsage();
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
    if (mem.heapUsed > peakHeapBytes) peakHeapBytes = mem.heapUsed;
  }, 2000);

  const initMem = process.memoryUsage();
  peakRssBytes = initMem.rss;
  peakHeapBytes = initMem.heapUsed;

  // ── Helper: run action across all VCNs with bounded concurrency ─────────────

  async function runBatched(actionName: string, fn: (vcn: any) => Promise<any>): Promise<void> {
    let completed = 0;
    let failed = 0;

    if (concurrency <= 1) {
      // Sequential path (concurrency=1, needed for CSMS backends with a low
      // per-connection throughput ceiling)
      for (const vcn of vcnList) {
        try {
          await fn(vcn);
          actionResults.push({ action: actionName, vcnId: vcn.id, success: true });
          completed++;
        } catch (err: any) {
          actionResults.push({ action: actionName, vcnId: vcn.id, success: false, error: err.message });
          failed++;
        }
        process.stdout.write(`\r  ${actionName}: ${completed + failed}/${vcnList.length}...`);
      }
    } else {
      // Batched parallel path
      for (let i = 0; i < vcnList.length; i += concurrency) {
        const batch = vcnList.slice(i, i + concurrency);
        await Promise.allSettled(batch.map(async (vcn: any) => {
          try {
            await fn(vcn);
            actionResults.push({ action: actionName, vcnId: vcn.id, success: true });
            completed++;
          } catch (err: any) {
            actionResults.push({ action: actionName, vcnId: vcn.id, success: false, error: err.message });
            failed++;
          }
        }));
        process.stdout.write(`\r  ${actionName}: ${completed + failed}/${vcnList.length}...`);
      }
    }
    const status = failed > 0 ? `${completed} ok, ${failed} failed` : `${completed} ok`;
    process.stdout.write(`\r  ${actionName}: ${status}          \n`);
  }

  // ── Helper: run action across all VCNs concurrently ──────────────────────────

  async function runParallel(actionName: string, fn: (vcn: any) => Promise<any>): Promise<void> {
    let completed = 0;
    let failed = 0;

    await Promise.allSettled(vcnList.map(async (vcn: any) => {
      try {
        await fn(vcn);
        actionResults.push({ action: actionName, vcnId: vcn.id, success: true });
        completed++;
      } catch (err: any) {
        actionResults.push({ action: actionName, vcnId: vcn.id, success: false, error: err.message });
        failed++;
      }
    }));
    const status = failed > 0 ? `${completed} ok, ${failed} failed` : `${completed} ok`;
    console.log(`  ${actionName}: ${status}`);
  }

  // ── Execute test phases ──────────────────────────────────────────────────────

  console.log('');
  console.log('  Running test...');

  // Phase 1: Enroll — sequential for low-throughput CSMS backends (concurrency=1), batched for mock CSMS
  await runBatched('program.enroll', (vcn) => vcn.executeAction('program.enroll', {}));

  // Phase 2: Start sessions — sequential for low-throughput CSMS backends, batched for mock CSMS
  await runBatched('control.session.start', (vcn) =>
    vcn.executeAction('control.session.start', { setpoint_kw: SETPOINT_KW })
  );

  // Phase 2b: Set initial setpoint on all VCNs in parallel (connections already established)
  await runParallel('control.setpoint', (vcn) =>
    vcn.executeAction('control.setpoint', { setpoint_kw: SETPOINT_KW })
  );

  // Phase 3: Let MeterValues flow for the configured duration
  console.log(`  Waiting ${duration}s for MeterValues...`);
  const startWait = Date.now();
  await new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startWait) / 1000);
      const remaining = duration - elapsed;
      if (remaining <= 0) {
        clearInterval(tick);
        resolve();
      } else if (remaining % 10 === 0 || remaining <= 5) {
        process.stdout.write(`\r  ${remaining}s remaining...   `);
      }
    }, 1000);
  });
  process.stdout.write('\r                              \r');

  // Phase 4: Send updated setpoint in parallel (validates setpoint change mid-run)
  const UPDATED_SETPOINT_KW = 5;
  await runParallel('control.setpoint.update', (vcn) =>
    vcn.executeAction('control.setpoint', { setpoint_kw: UPDATED_SETPOINT_KW, command_id: randomUUID() })
  );

  // Phase 5: Stop all sessions (sequential — StopTransaction needs CSMS response)
  await runBatched('control.session.stop', (vcn) => vcn.executeAction('control.session.stop', {}));

  // ── Stop monitors ──────────────────────────────────────────────────────────

  histogram.disable();
  clearInterval(memSampler);

  // Cleanup adapter connections
  // F091: the 'ocpp16j' overload returns Ocpp16jAdapter, which always has
  // cleanup — no cast, no guard, and tsc holds us to it.
  await adapter.cleanup();

  // ── Collect results ────────────────────────────────────────────────────────

  const succeeded = actionResults.filter((r) => r.success).length;
  const failed = actionResults.filter((r) => !r.success).length;
  const failures = actionResults
    .filter((r) => !r.success)
    .slice(0, 5)
    .map((r) => `${r.action}: ${r.error}`);

  // ── Collect metrics from telemetry events ──────────────────────────────────

  const metrics = await collectMetrics(telemetryPath, histogram, 5 * 1000);
  metrics.memory.peakRssMb = peakRssBytes / (1024 * 1024);
  metrics.memory.peakHeapMb = peakHeapBytes / (1024 * 1024);
  metrics.scheduler = { total: actionResults.length, succeeded, failed, failures };

  // ── Print report ───────────────────────────────────────────────────────────

  printReport(opts, metrics);

  // Determine pass/fail
  const hasData = metrics.meterValuesCount > 0;
  const driftOk = metrics.meterValuesDrift.p99 < 500;
  const noSchedulerFailures = failed === 0;
  const passed = hasData && driftOk && noSchedulerFailures;
  process.exit(passed ? 0 : 1);
}

// ─── Metrics Collection from Telemetry ────────────────────────────────────────

async function collectMetrics(
  telemetryPath: string,
  histogram: ReturnType<typeof monitorEventLoopDelay>,
  expectedIntervalMs: number
): Promise<ScaleTestMetrics> {
  // Parse telemetry events from JSONL file
  const { readFileSync, existsSync } = await import('fs');

  const driftSamples: number[] = [];
  const vcnMeterValueTimestamps = new Map<string, number[]>();
  const backpressureVcns = new Set<string>();
  let backpressureCount = 0;

  if (existsSync(telemetryPath)) {
    const lines = readFileSync(telemetryPath, 'utf-8').split('\n').filter(Boolean);

    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        const eventType = event?.event_type ?? event?.type ?? '';

        // Track MeterValues send timestamps per VCN for drift calculation
        if (eventType === 'adapter.msg_sent') {
          const action = event?.payload?.action ?? '';
          if (action === 'MeterValues' || action === 'MeterValues_response') {
            const vcnId = event?.vcn_id ?? event?.vcnId ?? '';
            const ts = new Date(event?.ts?.iso ?? event?.timestamp).getTime();
            if (isNaN(ts)) continue;
            if (!vcnMeterValueTimestamps.has(vcnId)) {
              vcnMeterValueTimestamps.set(vcnId, []);
            }
            vcnMeterValueTimestamps.get(vcnId)!.push(ts);
          }
        }

        // Count backpressure events
        if (eventType === 'adapter.backpressure') {
          backpressureCount++;
          const vcnId = event?.vcn_id ?? event?.vcnId ?? '';
          if (vcnId) backpressureVcns.add(vcnId);
        }
      } catch {
        // Skip malformed lines
      }
    }

    // Compute MeterValues drift: delta between actual intervals vs. expected interval
    // (expected interval = meterInterval seconds)
    for (const [, timestamps] of vcnMeterValueTimestamps) {
      if (timestamps.length < 2) continue;
      timestamps.sort((a, b) => a - b);
      // Drift = deviation of actual interval from expected interval
      for (let i = 1; i < timestamps.length; i++) {
        const actualIntervalMs = timestamps[i] - timestamps[i - 1];
        driftSamples.push(Math.abs(actualIntervalMs - expectedIntervalMs));
      }
    }
  }

  // Event loop lag from histogram (values in nanoseconds, convert to ms)
  driftSamples.sort((a, b) => a - b);

  // histogram percentiles are in nanoseconds
  const nsToMs = (ns: number) => ns / 1_000_000;

  // Collect lag samples from histogram
  // histogram.percentile returns nanoseconds
  const lagP50 = nsToMs(histogram.percentile(50));
  const lagP95 = nsToMs(histogram.percentile(95));
  const lagP99 = nsToMs(histogram.percentile(99));

  // Count total MeterValues and VCNs with data
  let totalMeterValues = 0;
  for (const [, timestamps] of vcnMeterValueTimestamps) {
    totalMeterValues += timestamps.length;
  }

  return {
    meterValuesDrift: {
      p50: driftSamples.length > 0 ? percentile(driftSamples, 0.5) : 0,
      p95: driftSamples.length > 0 ? percentile(driftSamples, 0.95) : 0,
      p99: driftSamples.length > 0 ? percentile(driftSamples, 0.99) : 0,
    },
    eventLoopLag: {
      p50: lagP50,
      p95: lagP95,
      p99: lagP99,
    },
    memory: {
      peakRssMb: 0, // filled in by caller after clearInterval
      peakHeapMb: 0,
    },
    backpressure: {
      events: backpressureCount,
      affectedVcns: backpressureVcns,
    },
    scheduler: { total: 0, succeeded: 0, failed: 0, failures: [] },
    meterValuesCount: totalMeterValues,
    vcnsWithData: vcnMeterValueTimestamps.size,
  };
}

// ─── Report Printer ────────────────────────────────────────────────────────────

function printReport(opts: ScaleTestOptions, metrics: ScaleTestMetrics): void {
  const { csms, vcns, duration } = opts;
  const { meterValuesDrift, eventLoopLag, memory, backpressure, scheduler, meterValuesCount, vcnsWithData } = metrics;

  const hasData = meterValuesCount > 0;
  const driftOk = meterValuesDrift.p99 < 500;
  const noFailures = scheduler.failed === 0;
  const passed = hasData && driftOk && noFailures;

  console.log('');
  console.log('=== Scale Test Report ===');
  console.log(`VCNs: ${vcns} | Duration: ${duration}s | CSMS: ${csms}`);
  console.log('');
  console.log('OCPP Actions:');
  console.log(`  Scheduled: ${scheduler.total} | Succeeded: ${scheduler.succeeded} | Failed: ${scheduler.failed}`);
  if (scheduler.failed > 0) {
    console.log('  First failures:');
    for (const f of scheduler.failures) {
      console.log(`    - ${f}`);
    }
  }
  console.log('');
  console.log('MeterValues:');
  console.log(`  Total: ${meterValuesCount} | VCNs with data: ${vcnsWithData}/${vcns}`);
  if (hasData) {
    console.log(`  Drift — P50: ${meterValuesDrift.p50.toFixed(0)}ms | P95: ${meterValuesDrift.p95.toFixed(0)}ms | P99: ${meterValuesDrift.p99.toFixed(0)}ms`);
  } else {
    console.log('  WARNING: No MeterValues received — CSMS may not be processing messages');
  }
  console.log('');
  console.log('Event Loop Lag:');
  console.log(`  P50: ${eventLoopLag.p50.toFixed(1)}ms | P95: ${eventLoopLag.p95.toFixed(1)}ms | P99: ${eventLoopLag.p99.toFixed(1)}ms`);
  console.log('');
  console.log('Memory:');
  console.log(`  Peak RSS: ${memory.peakRssMb.toFixed(0)} MB | Peak Heap: ${memory.peakHeapMb.toFixed(0)} MB`);
  console.log('');
  console.log('Backpressure:');
  console.log(`  Events: ${backpressure.events} | Affected VCNs: ${backpressure.affectedVcns.size}`);
  console.log('');

  if (!passed) {
    const reasons: string[] = [];
    if (!hasData) reasons.push('no MeterValues received');
    if (!driftOk) reasons.push(`drift P99 ${meterValuesDrift.p99.toFixed(0)}ms >= 500ms`);
    if (!noFailures) reasons.push(`${scheduler.failed} scheduler action(s) failed`);
    console.log(`Result: FAIL (${reasons.join(', ')})`);
  } else {
    console.log('Result: PASS');
  }
  console.log('');
}
