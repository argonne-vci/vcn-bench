// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Runtime Metrics Collector for VCN-BENCH
 * Collects CPU, memory, and event loop lag samples during scenario execution
 */

import { cpus } from 'os';
import process from 'process';

export class RuntimeMetricsCollector {
  constructor(sampleIntervalMs = 100) {
    this.sampleIntervalMs = sampleIntervalMs;
    this.samples = [];
    this.intervalHandle = null;
    this.lastCpuUsage = null;
    this.lastSampleTime = null;
    this.lagCheckHandle = null;
    this.lastLagTime = null;
    this.lagSamples = [];
    // Wall-clock tick drift samples populated by DeterministicScheduler.run()
    // via recordSchedulerDrift(ms). Each sample = |actual_interval - expected_interval|
    // measured against Date.now(), independent of handler execution time.
    this.schedulerDriftMs = [];
  }

  /**
   * Record a single scheduler-tick wall-clock drift sample.
   * Negative values are clamped to 0 (monotone-safe).
   * @param {number} ms — absolute drift in milliseconds
   */
  recordSchedulerDrift(ms) {
    this.schedulerDriftMs.push(Math.max(0, ms));
  }

  start() {
    // WR-08: clear any samples carried over from a prior start/stop cycle.
    // start() previously only set cursor fields, so a subsequent start()
    // after stop() would fuse the new window's getSummary() across both
    // runs. reset() nulls cursors too, which the assignments below
    // immediately re-initialize for the new window.
    this.reset();
    this.lastCpuUsage = process.cpuUsage();
    this.lastSampleTime = Date.now();
    this.lastLagTime = Date.now();

    this.intervalHandle = setInterval(() => {
      this.collectSample();
    }, this.sampleIntervalMs);

    this.lagCheckHandle = setInterval(() => {
      const now = Date.now();
      const expectedInterval = 10;
      const actualInterval = now - this.lastLagTime;
      const lag = Math.max(0, actualInterval - expectedInterval);
      this.lagSamples.push(lag);
      this.lastLagTime = now;
    }, 10);
  }

  stop() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.lagCheckHandle) {
      clearInterval(this.lagCheckHandle);
      this.lagCheckHandle = null;
    }
  }

  collectSample() {
    const now = Date.now();
    const elapsed = now - this.lastSampleTime;
    
    const currentCpuUsage = process.cpuUsage(this.lastCpuUsage);
    const cpuPercent = ((currentCpuUsage.user + currentCpuUsage.system) / 1000) / elapsed * 100;
    
    const memUsage = process.memoryUsage();
    const rssMb = memUsage.rss / (1024 * 1024);
    const heapUsedMb = memUsage.heapUsed / (1024 * 1024);
    
    const recentLag = this.lagSamples.slice(-10);
    const avgLagMs = recentLag.length > 0 
      ? recentLag.reduce((a, b) => a + b, 0) / recentLag.length 
      : 0;

    this.samples.push({
      timestamp: now,
      cpu_pct: Math.min(100, Math.max(0, cpuPercent)),
      rss_mb: rssMb,
      heap_used_mb: heapUsedMb,
      event_loop_lag_ms: avgLagMs
    });

    this.lastCpuUsage = process.cpuUsage();
    this.lastSampleTime = now;
    this.lagSamples = [];
  }

  getSummary() {
    if (this.samples.length === 0) {
      return {
        sample_count: 0,
        cpu_pct: { avg: 0, max: 0, p95: 0 },
        rss_mb: { avg: 0, max: 0 },
        event_loop_lag_ms: { avg: 0, max: 0, p95: 0 },
        schedulerDriftMs: [...this.schedulerDriftMs],
        eventLoopLagMs: [],
      };
    }

    const cpuValues = this.samples.map(s => s.cpu_pct);
    const rssValues = this.samples.map(s => s.rss_mb);
    const lagValues = this.samples.map(s => s.event_loop_lag_ms);

    return {
      sample_count: this.samples.length,
      cpu_pct: {
        avg: this.average(cpuValues),
        max: Math.max(...cpuValues),
        p95: this.percentile(cpuValues, 95)
      },
      rss_mb: {
        avg: this.average(rssValues),
        max: Math.max(...rssValues)
      },
      event_loop_lag_ms: {
        avg: this.average(lagValues),
        max: Math.max(...lagValues),
        p95: this.percentile(lagValues, 95)
      },
      schedulerDriftMs: [...this.schedulerDriftMs],
      // Per-100ms averaged lag values — already retained in this.samples. Expose
      // as eventLoopLagMs so platform_health.ts computes P99 of windowed averages.
      eventLoopLagMs: this.samples.map(s => s.event_loop_lag_ms),
    };
  }

  getRawSamples() {
    return [...this.samples];
  }

  reset() {
    this.samples = [];
    this.lagSamples = [];
    this.lastCpuUsage = null;
    this.lastSampleTime = null;
    this.schedulerDriftMs = [];
  }

  average(arr) {
    if (arr.length === 0) return 0;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }

  percentile(arr, p) {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const index = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, index)];
  }
}
