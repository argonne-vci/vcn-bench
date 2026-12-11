// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Deterministic Scheduler for VCN-BENCH
 * Priority queue by scheduled logical time with deterministic tie-breaking
 * Clock-agnostic by construction: schedules on logical time only.
 */

export class DeterministicScheduler {
  constructor(seed = 0) {
    this.seed = seed;
    this.queue = [];
    this.sequenceCounter = 0;
    this.executedEvents = [];
    this.baseLogicalTime = null;
  }

  setBaseLogicalTime(baseTime) {
    this.baseLogicalTime = baseTime;
  }

  schedule(offsetMs, eventType, handler, context = {}) {
    const scheduledLogicalMs = this.baseLogicalTime + offsetMs;
    
    const event = {
      offsetMs: offsetMs,
      scheduledLogicalMs: scheduledLogicalMs,
      sequenceNumber: this.sequenceCounter++,
      eventType: eventType,
      handler: handler,
      context: context
    };

    this.insertSorted(event);
    return event;
  }

  /**
   * Insert into the time-ordered queue.
   *
   * F105: this was a linear scan, making queue construction O(n^2) — about 4.5
   * million comparisons for 3,000 scheduled events before a run even starts.
   * Now a binary search for the same insertion point.
   *
   * The ordering is UNCHANGED and that matters: the queue is sorted by
   * (scheduledLogicalMs, sequenceNumber), and sequenceNumber is what keeps
   * same-instant events in the order they were scheduled. Reordering those
   * would change run output. The search below finds the first element that
   * sorts strictly after `event` — exactly where the old loop broke.
   */
  insertSorted(event) {
    let lo = 0;
    let hi = this.queue.length;

    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const existing = this.queue[mid];
      const existingIsAfter =
        existing.scheduledLogicalMs > event.scheduledLogicalMs ||
        (existing.scheduledLogicalMs === event.scheduledLogicalMs &&
          existing.sequenceNumber > event.sequenceNumber);

      if (existingIsAfter) hi = mid;
      else lo = mid + 1;
    }

    this.queue.splice(lo, 0, event);
  }

  peek() {
    return this.queue.length > 0 ? this.queue[0] : null;
  }

  dequeue() {
    return this.queue.shift();
  }

  isEmpty() {
    return this.queue.length === 0;
  }

  size() {
    return this.queue.length;
  }

  async run(clock, telemetryWriter, runId, options = {}) {
    const results = [];
    const { vcns = [], sampleIntervalMs = 50, onPowerSample, runtimeMetrics, isCancelled } = options;

    let lastSampleLogicalMs = clock.logicalNow();

    // Wall-clock tick-drift collector (Phase 14-02).
    // Records |actual_wall_interval - expected_interval| at each sample tick BEFORE
    // invoking the per-VCN handler — so handler execution time never contaminates the
    // measurement. This is the data source for `scheduler_tick_drift_p99_ms`.
    const driftEnabled =
      runtimeMetrics && typeof runtimeMetrics.recordSchedulerDrift === 'function';
    // Initialize to null so the first sample tick is skipped (no prior interval
    // to measure against). Subsequent ticks measure |actual_interval - expected|.
    let lastTickWallMs = null;

    while (!this.isEmpty()) {
      if (isCancelled && isCancelled()) break;
      const event = this.peek();

      if (vcns.length > 0 && sampleIntervalMs > 0) {
        let nextSampleTime = lastSampleLogicalMs + sampleIntervalMs;

        while (nextSampleTime <= event.scheduledLogicalMs) {
          await clock.sleepUntilLogical(nextSampleTime, isCancelled);
          if (isCancelled && isCancelled()) break;
          const sampleLogicalMs = clock.logicalNow();
          const deltaS = (sampleLogicalMs - lastSampleLogicalMs) / 1000;

          // Record wall-clock drift BEFORE the per-VCN handler loop runs,
          // so the drift measures scheduler cadence, not handler latency.
          // Skip the first tick (no prior wall-clock interval to measure).
          if (driftEnabled) {
            const nowWall = Date.now();
            if (lastTickWallMs !== null) {
              const actualInterval = nowWall - lastTickWallMs;
              const drift = Math.abs(actualInterval - sampleIntervalMs);
              runtimeMetrics.recordSchedulerDrift(drift);
            }
            lastTickWallMs = nowWall;
          }

          for (const vcn of vcns) {
            vcn.updatePowerModel(sampleLogicalMs / 1000, deltaS);
            const output = vcn.getPowerOutput();
            
            if (telemetryWriter && (output.power_kw > 0 || output.setpoint_kw > 0 || output.envelope)) {
              telemetryWriter.writePowerOutput(
                vcn.id,
                output,
                { runId: runId, timestamps: clock.getTimestamps() }
              );
            }
            if (onPowerSample && typeof onPowerSample === 'function') {
              onPowerSample(vcn.id, sampleLogicalMs / 1000, output.power_kw, output.target_kw);
            }
          }

          lastSampleLogicalMs = sampleLogicalMs;
          nextSampleTime = lastSampleLogicalMs + sampleIntervalMs;
        }
      }
      
      if (isCancelled && isCancelled()) break;
      await clock.sleepUntilLogical(event.scheduledLogicalMs, isCancelled);
      if (isCancelled && isCancelled()) break;

      // Drain all events at the same logical time and run them concurrently.
      // Same-offset events are semantically simultaneous; awaiting them serially
      // causes O(N) wall-clock blowup (e.g. 1000 program.enroll at offset_ms=0
      // taking 6 min instead of ~30s). Each event targets a distinct VCN so
      // there is no cross-event shared mutable state.
      const targetLogicalMs = event.scheduledLogicalMs;
      const batch = [];
      while (!this.isEmpty() && this.peek().scheduledLogicalMs === targetLogicalMs) {
        batch.push(this.dequeue());
      }

      const dispatchLogicalMs = clock.logicalNow();
      const dispatchTimestamps = clock.getTimestamps();

      if (telemetryWriter) {
        for (const batchEvent of batch) {
          telemetryWriter.writeExecuted(
            batchEvent.scheduledLogicalMs,
            dispatchLogicalMs,
            batchEvent.eventType,
            {
              runId: runId,
              vcnId: batchEvent.context.vcnId || null,
              timestamps: dispatchTimestamps,
            }
          );
        }
      }

      const batchResults = await Promise.all(
        batch.map(async (batchEvent) => {
          const dispatchErrorMs = dispatchLogicalMs - batchEvent.scheduledLogicalMs;
          try {
            const result = await batchEvent.handler(batchEvent.context);
            return { event: batchEvent, dispatchLogicalMs, errorMs: dispatchErrorMs, result, success: true };
          } catch (error) {
            return { event: batchEvent, dispatchLogicalMs, errorMs: dispatchErrorMs, error: error.message, success: false };
          }
        })
      );

      for (const r of batchResults) {
        results.push(r);
        // F105: record the event's identity and timing ONLY. Spreading `r.event`
        // dragged `handler` and `context` along, and the handler closure captures
        // the VCN and the adapter — so the whole object graph for every event that
        // ever ran was pinned in memory for the length of the run.
        this.executedEvents.push({
          offsetMs: r.event.offsetMs,
          scheduledLogicalMs: r.event.scheduledLogicalMs,
          sequenceNumber: r.event.sequenceNumber,
          eventType: r.event.eventType,
          dispatchLogicalMs: r.dispatchLogicalMs,
          errorMs: r.errorMs,
        });
      }

      if (vcns.length > 0) {
        const afterLogicalMs = clock.logicalNow();

        // Sub-step the event-boundary gap at sampleIntervalMs resolution so
        // ramp curves (e.g. the start ramp of each VCN) are captured at the
        // same density as the inter-event tick loop above.
        const subStepMs = sampleIntervalMs;
        let subLogicalMs = lastSampleLogicalMs + subStepMs;
        while (subLogicalMs < afterLogicalMs) {
          const subDeltaS = subStepMs / 1000;
          for (const vcn of vcns) {
            vcn.updatePowerModel(subLogicalMs / 1000, subDeltaS);
            const output = vcn.getPowerOutput();
            if (telemetryWriter && (output.power_kw > 0 || output.setpoint_kw > 0 || output.envelope)) {
              telemetryWriter.writePowerOutput(
                vcn.id,
                output,
                { runId: runId, timestamps: { logical_s: subLogicalMs / 1000, iso: new Date(subLogicalMs).toISOString(), wall_clock: new Date().toISOString() } }
              );
            }
          }
          subLogicalMs += subStepMs;
        }

        // Final step to the exact event-boundary time.
        const finalDeltaS = (afterLogicalMs - (subLogicalMs - subStepMs)) / 1000;
        for (const vcn of vcns) {
          vcn.updatePowerModel(afterLogicalMs / 1000, finalDeltaS);
          const output = vcn.getPowerOutput();
          if (telemetryWriter && (output.power_kw > 0 || output.setpoint_kw > 0 || output.envelope)) {
            telemetryWriter.writePowerOutput(
              vcn.id,
              output,
              { runId: runId, timestamps: clock.getTimestamps() }
            );
          }
          if (onPowerSample && typeof onPowerSample === 'function') {
            onPowerSample(vcn.id, afterLogicalMs / 1000, output.power_kw, output.target_kw);
          }
        }
        lastSampleLogicalMs = afterLogicalMs;
      }
    }

    return results;
  }

  getExecutedEvents() {
    return this.executedEvents;
  }

  reset() {
    this.queue = [];
    this.sequenceCounter = 0;
    this.executedEvents = [];
    this.baseLogicalTime = null;
  }
}
