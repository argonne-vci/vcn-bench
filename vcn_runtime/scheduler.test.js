// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi } from 'vitest';
import { DeterministicScheduler } from './scheduler.js';
import { RuntimeMetricsCollector } from './runtime_metrics.js';

// ---------------------------------------------------------------------------
// RuntimeMetricsCollector — wall-clock tick drift collector
// ---------------------------------------------------------------------------

describe('RuntimeMetricsCollector — scheduler tick drift', () => {
  it('exposes schedulerDriftMs as an array', () => {
    const rm = new RuntimeMetricsCollector(100);
    expect(Array.isArray(rm.schedulerDriftMs)).toBe(true);
    expect(rm.schedulerDriftMs.length).toBe(0);
  });

  it('recordSchedulerDrift(ms) pushes ms onto the array', () => {
    const rm = new RuntimeMetricsCollector(100);
    rm.recordSchedulerDrift(3);
    rm.recordSchedulerDrift(7);
    expect(rm.schedulerDriftMs).toEqual([3, 7]);
  });

  it('recordSchedulerDrift clamps negative values to 0 (monotone-safe)', () => {
    const rm = new RuntimeMetricsCollector(100);
    rm.recordSchedulerDrift(-5);
    rm.recordSchedulerDrift(0);
    rm.recordSchedulerDrift(2);
    expect(rm.schedulerDriftMs).toEqual([0, 0, 2]);
  });

  it('reset() clears schedulerDriftMs', () => {
    const rm = new RuntimeMetricsCollector(100);
    rm.recordSchedulerDrift(1);
    rm.recordSchedulerDrift(2);
    rm.reset();
    expect(rm.schedulerDriftMs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// DeterministicScheduler — wall-clock drift recording in tick loop
// ---------------------------------------------------------------------------

/**
 * Test clock that:
 *  - advances `logicalNow()` deterministically each call
 *  - sleeps real wall-clock time during sleepUntilLogical (default behavior
 *    sleeps `target - now` wall ms (this fake predates the removal of accelerated
 *    time mode, when a speed divisor applied; speed is always 1 now), meaning
 *    real-time)
 *
 * The scheduler uses Date.now() internally to measure tick drift, so we let
 * sleepUntilLogical actually advance real wall-clock by the requested amount.
 */
function makeRealtimeClock(startLogicalMs = 0, speed = 1) {
  let logicalMs = startLogicalMs;
  return {
    start() {},
    logicalNow: () => logicalMs,
    getTimestamps: () => ({ logical_ms: logicalMs, wall_ms: Date.now() }),
    async sleepUntilLogical(targetLogicalMs) {
      const delta = Math.max(0, targetLogicalMs - logicalMs);
      logicalMs = targetLogicalMs;
      if (delta > 0 && speed > 0) {
        await new Promise((resolve) => setTimeout(resolve, delta / speed));
      }
    },
  };
}

/**
 * Test clock that advances logical time without wall-clock sleeping.
 * Useful when we want to control wall-clock drift independently.
 */
function makeInstantClock(startLogicalMs = 0) {
  let logicalMs = startLogicalMs;
  return {
    start() {},
    logicalNow: () => logicalMs,
    getTimestamps: () => ({ logical_ms: logicalMs, wall_ms: Date.now() }),
    async sleepUntilLogical(targetLogicalMs) {
      logicalMs = targetLogicalMs;
    },
  };
}

describe('DeterministicScheduler — wall-clock tick drift recording', () => {
  it('records drift on every sample tick into runtimeMetrics.schedulerDriftMs', async () => {
    const rm = new RuntimeMetricsCollector(100);
    const clock = makeRealtimeClock(0, 1);
    const scheduler = new DeterministicScheduler(0);
    scheduler.setBaseLogicalTime(clock.logicalNow());

    // Schedule one terminal event 250ms out, so the sample loop runs ~5x at 50ms cadence.
    scheduler.schedule(250, 'test.event', async () => 'done');

    const vcn = {
      id: 'vcn_1',
      updatePowerModel: () => {},
      getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, envelope: null }),
    };

    await scheduler.run(clock, null, 'test-run', {
      vcns: [vcn],
      sampleIntervalMs: 50,
      runtimeMetrics: rm,
    });

    // At least 3 drift samples should have been recorded.
    // (Sample ticks fire at logical 50,100,150,200ms before event at 250ms = 4 ticks;
    // first tick has no prior interval to measure so produces 0 recordings → 3 recordings.)
    expect(rm.schedulerDriftMs.length).toBeGreaterThanOrEqual(3);
  });

  it('records small drift values when cadence is honored (handler runtime does NOT contaminate)', async () => {
    const rm = new RuntimeMetricsCollector(100);
    const clock = makeRealtimeClock(0, 1);
    const scheduler = new DeterministicScheduler(0);
    scheduler.setBaseLogicalTime(clock.logicalNow());

    scheduler.schedule(200, 'test.event', async () => 'done');

    const vcn = {
      id: 'vcn_1',
      updatePowerModel: () => {},
      getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, envelope: null }),
    };

    await scheduler.run(clock, null, 'test-run', {
      vcns: [vcn],
      sampleIntervalMs: 50,
      runtimeMetrics: rm,
    });

    expect(rm.schedulerDriftMs.length).toBeGreaterThan(0);

    // Every recorded drift should be small (cadence-honoring runs report < 50ms).
    // We're not asserting <10ms because CI/CPU variance under realtime sleeps can spike;
    // the critical invariant is <<sampleInterval, proving cadence not handler time is measured.
    for (const drift of rm.schedulerDriftMs) {
      expect(drift).toBeGreaterThanOrEqual(0);
      expect(drift).toBeLessThan(50);
    }
  });

  it('measures drift from wall clock (Date.now), not from accumulated handler runtime', async () => {
    // Use instant clock so logical time doesn't pace wall time.
    // Stub Date.now so we control the wall clock entirely and assert drift = |actual - expected|.
    const dateNowSpy = vi.spyOn(Date, 'now');
    let wall = 1_000_000;
    dateNowSpy.mockImplementation(() => wall);

    try {
      const rm = new RuntimeMetricsCollector(100);
      const clock = makeInstantClock(0);
      const scheduler = new DeterministicScheduler(0);
      scheduler.setBaseLogicalTime(clock.logicalNow());

      // Schedule a terminal event 300ms logical out.
      scheduler.schedule(300, 'test.event', async () => 'done');

      const ticks = [];
      const vcn = {
        id: 'vcn_1',
        updatePowerModel: () => {
          // Each sample tick: advance wall by exactly 50ms (perfect cadence).
          ticks.push(wall);
          wall += 50;
        },
        getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, envelope: null }),
      };

      await scheduler.run(clock, null, 'test-run', {
        vcns: [vcn],
        sampleIntervalMs: 50,
        runtimeMetrics: rm,
      });

      // With perfect 50ms wall cadence and 50ms expected interval, drift = 0 on every tick.
      expect(rm.schedulerDriftMs.length).toBeGreaterThan(0);
      for (const drift of rm.schedulerDriftMs) {
        expect(drift).toBe(0);
      }
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('records a large drift on the catch-up tick after a 5s wall-clock stall, then returns to small drift', async () => {
    // This is the critical invariant: a blocked handler shifts the wall clock, the next
    // tick observes the large gap, but subsequent ticks at normal cadence return small drifts.
    // We model "blocking" as a wall-clock jump between ticks.
    const dateNowSpy = vi.spyOn(Date, 'now');
    let wall = 2_000_000;
    dateNowSpy.mockImplementation(() => wall);

    try {
      const rm = new RuntimeMetricsCollector(100);
      const clock = makeInstantClock(0);
      const scheduler = new DeterministicScheduler(0);
      scheduler.setBaseLogicalTime(clock.logicalNow());

      scheduler.schedule(400, 'test.event', async () => 'done');

      let tickIndex = 0;
      const vcn = {
        id: 'vcn_1',
        updatePowerModel: () => {
          // Tick 0: normal start.
          // Tick 1: normal 50ms.
          // Tick 2: simulate 5s stall (5050ms advance) BEFORE this tick observes wall.
          // Ticks 3+: back to 50ms cadence.
          if (tickIndex === 2) {
            wall += 5000; // stall on top of next 50ms
          }
          wall += 50;
          tickIndex++;
        },
        getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, envelope: null }),
      };

      await scheduler.run(clock, null, 'test-run', {
        vcns: [vcn],
        sampleIntervalMs: 50,
        runtimeMetrics: rm,
      });

      // At least one drift value must be large (catching up the 5s stall).
      const hasLargeDrift = rm.schedulerDriftMs.some((d) => d >= 4900);
      expect(hasLargeDrift).toBe(true);

      // After the stall, subsequent drifts return to small (~0ms).
      const lastDrift = rm.schedulerDriftMs[rm.schedulerDriftMs.length - 1];
      expect(lastDrift).toBeLessThan(50);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('does not record drift when runtimeMetrics is not provided (back-compat)', async () => {
    const clock = makeRealtimeClock(0, 1);
    const scheduler = new DeterministicScheduler(0);
    scheduler.setBaseLogicalTime(clock.logicalNow());

    scheduler.schedule(150, 'test.event', async () => 'done');

    const vcn = {
      id: 'vcn_1',
      updatePowerModel: () => {},
      getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, envelope: null }),
    };

    // Without runtimeMetrics option, run() must not throw.
    const results = await scheduler.run(clock, null, 'test-run', {
      vcns: [vcn],
      sampleIntervalMs: 50,
    });

    expect(results.length).toBe(1);
    expect(results[0].success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DeterministicScheduler — model.power_output emission under dense events
// ---------------------------------------------------------------------------

describe('DeterministicScheduler — model.power_output emission under dense events', () => {
  it('emits power_output at >=80% cadence even when events are spaced <sampleIntervalMs', async () => {
    const clock = makeInstantClock(0);
    const scheduler = new DeterministicScheduler(0);
    scheduler.setBaseLogicalTime(0);

    // Schedule 30 events at 10ms spacing (< 50ms sample interval) over 300ms.
    const durationMs = 300;
    for (let i = 1; i <= 30; i++) {
      scheduler.schedule(i * 10, 'test.event', async () => 'done');
    }

    const powerOutputWrites = [];
    const mockWriter = {
      writePowerOutput: (vcnId, output, opts) => powerOutputWrites.push({ vcnId, output }),
      writeExecuted: () => {},
    };

    const vcn = {
      id: 'vcn_1',
      updatePowerModel: () => {},
      getPowerOutput: () => ({ power_kw: 10, setpoint_kw: 10, target_kw: 10, envelope: null, vcn_state: 'active' }),
    };

    await scheduler.run(clock, mockWriter, 'test-run', {
      vcns: [vcn],
      sampleIntervalMs: 50,
    });

    // Expect at least 80% coverage: floor(300ms / 50ms * 0.8) = floor(4.8) = 4 writes minimum.
    const expectedMinWrites = Math.floor((durationMs / 50) * 0.8);
    expect(powerOutputWrites.length).toBeGreaterThanOrEqual(expectedMinWrites);
  });

  it('emits power_output for envelope-only VCNs (zero power) during dense events', async () => {
    const clock = makeInstantClock(0);
    const scheduler = new DeterministicScheduler(0);
    scheduler.setBaseLogicalTime(0);

    // Schedule 10 events at 10ms spacing over 100ms.
    for (let i = 1; i <= 10; i++) {
      scheduler.schedule(i * 10, 'test.event', async () => 'done');
    }

    const powerOutputWrites = [];
    const mockWriter = {
      writePowerOutput: (vcnId, output, opts) => powerOutputWrites.push({ vcnId, output }),
      writeExecuted: () => {},
    };

    // Envelope-only VCN: zero power/setpoint but has an envelope (activation-latency case).
    // Validates Pitfall 4 from RESEARCH.md: output.envelope truthy triggers writePowerOutput.
    const vcn = {
      id: 'vcn_2',
      updatePowerModel: () => {},
      getPowerOutput: () => ({ power_kw: 0, setpoint_kw: 0, target_kw: 0, envelope: { limit: 5 }, vcn_state: 'active' }),
    };

    await scheduler.run(clock, mockWriter, 'test-run', {
      vcns: [vcn],
      sampleIntervalMs: 50,
    });

    // Must emit at least 1 write during 100ms of dense events with an active envelope.
    expect(powerOutputWrites.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// F105 — insertSorted binary search + executedEvents retention
// ---------------------------------------------------------------------------

/**
 * The queue is ordered by (scheduledLogicalMs, sequenceNumber), and
 * sequenceNumber is what keeps same-instant events in scheduling order.
 * Replacing the linear scan with a binary search must not change that ordering
 * by even one pair — the run output depends on it.
 *
 * So the reference here is the ORIGINAL linear-scan algorithm, reproduced
 * verbatim, and the two are compared on the same inputs. A pinned literal
 * expectation would not catch a subtle tie-break regression; this does.
 */
function linearScanOrder(events) {
  const queue = [];
  for (const event of events) {
    let insertIndex = queue.length;
    for (let i = 0; i < queue.length; i++) {
      const existing = queue[i];
      if (event.scheduledLogicalMs < existing.scheduledLogicalMs) { insertIndex = i; break; }
      if (event.scheduledLogicalMs === existing.scheduledLogicalMs &&
          event.sequenceNumber < existing.sequenceNumber) { insertIndex = i; break; }
    }
    queue.splice(insertIndex, 0, event);
  }
  return queue;
}

describe('DeterministicScheduler — insertSorted (F105)', () => {
  /** Schedule `offsets` and return the queue's (time, seq) order. */
  function scheduleAll(offsets) {
    const s = new DeterministicScheduler();
    for (const off of offsets) s.schedule(off, 'test.event', async () => {});
    return s.queue.map((e) => [e.scheduledLogicalMs, e.sequenceNumber]);
  }

  /** The same offsets run through the old linear-scan algorithm. */
  function referenceOrder(offsets) {
    const events = offsets.map((off, i) => ({ scheduledLogicalMs: off, sequenceNumber: i }));
    return linearScanOrder(events).map((e) => [e.scheduledLogicalMs, e.sequenceNumber]);
  }

  it('matches the linear scan on already-sorted input', () => {
    const offsets = Array.from({ length: 200 }, (_, i) => i * 10);
    expect(scheduleAll(offsets)).toEqual(referenceOrder(offsets));
  });

  it('matches the linear scan on reverse-sorted input', () => {
    const offsets = Array.from({ length: 200 }, (_, i) => (200 - i) * 10);
    expect(scheduleAll(offsets)).toEqual(referenceOrder(offsets));
  });

  it('matches the linear scan when every event shares one timestamp', () => {
    // Pure tie-break case: ordering here is decided entirely by sequenceNumber.
    const offsets = Array(100).fill(5000);
    expect(scheduleAll(offsets)).toEqual(referenceOrder(offsets));
  });

  it('matches the linear scan on shuffled input with heavy duplication', () => {
    // Deterministic pseudo-shuffle over a small set of distinct times, so ties
    // are frequent and interleaved — the case a bad binary search gets wrong.
    const offsets = [];
    let x = 7;
    for (let i = 0; i < 500; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      offsets.push((x % 20) * 1000);
    }
    expect(scheduleAll(offsets)).toEqual(referenceOrder(offsets));
  });

  it('keeps the queue sorted by (time, sequence) throughout', () => {
    const s = new DeterministicScheduler();
    let x = 11;
    for (let i = 0; i < 300; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      s.schedule((x % 50) * 100, 'test.event', async () => {});
      for (let j = 1; j < s.queue.length; j++) {
        const a = s.queue[j - 1], b = s.queue[j];
        const ordered =
          a.scheduledLogicalMs < b.scheduledLogicalMs ||
          (a.scheduledLogicalMs === b.scheduledLogicalMs && a.sequenceNumber < b.sequenceNumber);
        expect(ordered).toBe(true);
      }
    }
  });

  it('does not retain handler or context on executed events', async () => {
    // The handler closure captures the VCN and the adapter, so keeping it pinned
    // the whole object graph of every event that ever ran for the run's length.
    const s = new DeterministicScheduler();
    const bigContext = { payload: 'x'.repeat(1000) };
    s.schedule(0, 'test.event', async () => {}, bigContext);

    await s.run(makeRealtimeClock(), null, 'test-run', { vcns: [], sampleIntervalMs: 50 });

    for (const e of s.getExecutedEvents()) {
      expect(e).not.toHaveProperty('handler');
      expect(e).not.toHaveProperty('context');
      // The identity and timing fields must survive — that is the point of keeping it.
      expect(e).toHaveProperty('eventType');
      expect(e).toHaveProperty('sequenceNumber');
      expect(e).toHaveProperty('scheduledLogicalMs');
    }
  });
});
