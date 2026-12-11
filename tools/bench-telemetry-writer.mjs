#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Telemetry-writer scale benchmark.
 *
 * Exists to keep F017 closed. F017 claimed the writer's
 * per-event `appendFileSync` was "the single most likely cause of the tick
 * drift and MeterValues catch-up the scale tests measure" at 1000 VCNs. It is
 * not: measured 2026-09-01, tick drift is IDENTICAL with the writer on and off
 * (P99 1ms either way) at 19,931 writes/sec. Re-run this before re-opening it.
 *
 *   npx tsx tools/bench-telemetry-writer.mjs                  # writer on
 *   NO_WRITER=1 npx tsx tools/bench-telemetry-writer.mjs      # control
 *   VCNS=500 RUN_MS=10000 npx tsx tools/bench-telemetry-writer.mjs
 *
 * Env: VCNS (1000), RUN_MS (20000), SAMPLE_MS (50), NO_WRITER, LABEL.
 * Prints one JSON line. No CSMS needed.
 *
 * WHY THIS EXISTS RATHER THAN A TEST: neither existing scale harness touches
 * this code path. `adapters/ocpp16j/scale_regression.test.ts` never constructs
 * a TelemetryWriter, and `tools/scale-test.ts` has no scheduler at all — the
 * 20k writes/sec come from `vcn_runtime/scheduler.js:121`, which only
 * `bridge.startRun` and the CLI `run` command drive. A 1000-VCN scale-test PASS
 * says nothing about writePowerOutput. This drives that loop directly.
 */
import { fileURLToPath } from 'url';
import { dirname, resolve as pathResolve } from 'path';
const REPO = pathResolve(dirname(fileURLToPath(import.meta.url)), '..');
const { DeterministicScheduler } = await import(`${REPO}/vcn_runtime/scheduler.js`);
const { VCN } = await import(`${REPO}/vcn_runtime/vcn.js`);
const { createClock } = await import(`${REPO}/vcn_runtime/clock.js`);
const { TelemetryWriter } = await import(`${REPO}/telemetry/writer.js`);
import { mkdtempSync, statSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const VCN_COUNT = Number(process.env.VCNS ?? 1000);
const RUN_MS = Number(process.env.RUN_MS ?? 20000);
const SAMPLE_MS = Number(process.env.SAMPLE_MS ?? 50);
const LABEL = process.env.LABEL ?? 'run';
const NO_WRITER = process.env.NO_WRITER === '1';

const dir = mkdtempSync(join(tmpdir(), 'f017s-'));
const path = join(dir, 'events.jsonl');
const writer = new TelemetryWriter(path);
writer.init();

const clock = createClock('real_time', { speed: 1 });
const startIso = new Date().toISOString();
clock.start(startIso);
writer.setClock(clock);

// Minimal drift collector matching RuntimeMetricsCollector's interface.
const drifts = [];
const runtimeMetrics = { recordSchedulerDrift: (d) => drifts.push(d) };

// VCNs held at a steady setpoint so getPowerOutput() is > 0 and every tick
// actually writes — the worst case the finding describes.
const vcns = [];
for (let i = 0; i < VCN_COUNT; i++) {
  const v = new VCN(`vcn-${String(i).padStart(4, '0')}`, {});
  v.setState('enrolled', 'bench');
  v.setState('active', 'bench');
  v.currentSetpointKw = 7.2;
  v.setpointAssigned = true;
  v.currentPowerKw = 7.2;
  vcns.push(v);
}

const sched = new DeterministicScheduler(12345);
sched.setBaseLogicalTime(clock.logicalNow());
// Two no-op events bracketing the window, so the inter-event sample loop runs
// for the whole duration.
sched.schedule(RUN_MS, 'bench.marker', async () => ({ ok: true }), {});
sched.schedule(RUN_MS + 10, 'bench.end', async () => ({ ok: true }), {});

const t0 = process.hrtime.bigint();
await sched.run(clock, NO_WRITER ? null : writer, 'bench-run', {
  vcns,
  sampleIntervalMs: SAMPLE_MS,
  runtimeMetrics,
});
const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
if (typeof writer.flush === 'function') writer.flush();
await writer.close();

drifts.sort((a, b) => a - b);
const pct = (p) => (drifts.length ? drifts[Math.min(drifts.length - 1, Math.floor(drifts.length * p))] : 0);
const bytes = NO_WRITER ? 0 : statSync(path).size;
const expectedTicks = Math.floor(RUN_MS / SAMPLE_MS);

console.log(JSON.stringify({
  label: LABEL,
  vcns: VCN_COUNT,
  writer: !NO_WRITER,
  elapsed_ms: Math.round(elapsedMs),
  ticks_expected: expectedTicks,
  ticks_observed: drifts.length + 1,
  events_written: writer.eventCount,
  writes_per_sec: Math.round(writer.eventCount / (elapsedMs / 1000)),
  tick_drift_p50_ms: +pct(0.5).toFixed(1),
  tick_drift_p95_ms: +pct(0.95).toFixed(1),
  tick_drift_p99_ms: +pct(0.99).toFixed(1),
  tick_drift_max_ms: +(drifts[drifts.length - 1] ?? 0).toFixed(1),
  mb_written: +(bytes / 1048576).toFixed(1),
  peak_rss_mb: Math.round(process.memoryUsage().rss / 1048576),
}));

rmSync(dir, { recursive: true, force: true });
