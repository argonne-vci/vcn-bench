// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Clock Abstraction for VCN-BENCH
 * Tracks both logical time (scenario time) and wall clock time.
 *
 * Real time only. Accelerated mode was removed 2026-09-10 — see createClock below.
 * The logical/wall timestamp SPLIT stays: ~40 call sites read `ts.logical_s` and
 * `tools/audit_exporter.ts` reads `ts.wall_clock`. They are numerically equal now, but the
 * field pair is load-bearing and must not be collapsed.
 */

/**
 * Kept as a one-member enum rather than deleted outright: `mode` is written into every
 * `run_manifest.json` (`time.mode`) and archived manifests read it back. Removing the constant
 * would churn the contract for no gain.
 */
export const ClockMode = {
  REAL_TIME: 'real_time'
};

export class RealClock {
  constructor() {
    this.mode = ClockMode.REAL_TIME;
    this.speed = 1;
    this.startWallTime = null;
    this.startLogicalTime = null;
  }

  start(startTime = null) {
    this.startWallTime = Date.now();
    this.startLogicalTime = startTime ? new Date(startTime).getTime() : this.startWallTime;
  }

  wallNow() {
    return Date.now();
  }

  wallNowIso() {
    return new Date().toISOString();
  }

  logicalNow() {
    if (!this.startWallTime) return Date.now();
    const wallElapsed = Date.now() - this.startWallTime;
    return this.startLogicalTime + wallElapsed;
  }

  logicalNowIso() {
    return new Date(this.logicalNow()).toISOString();
  }

  logicalNowSeconds() {
    return this.logicalNow() / 1000;
  }

  elapsedLogical() {
    if (!this.startLogicalTime) return 0;
    return this.logicalNow() - this.startLogicalTime;
  }

  elapsedWall() {
    if (!this.startWallTime) return 0;
    return Date.now() - this.startWallTime;
  }

  async sleepUntilLogical(targetLogicalMs, isCancelled) {
    const now = this.logicalNow();
    if (targetLogicalMs <= now) return;
    const waitTime = targetLogicalMs - now;
    return new Promise(resolve => {
      const timer = setTimeout(resolve, waitTime);
      if (isCancelled) {
        const poll = setInterval(() => {
          if (isCancelled()) { clearTimeout(timer); clearInterval(poll); resolve(); }
        }, 200);
        setTimeout(() => clearInterval(poll), waitTime + 100);
      }
    });
  }

  async sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  now() {
    return this.logicalNow();
  }

  nowIso() {
    return this.logicalNowIso();
  }

  getTimestamps() {
    return {
      logical_s: this.logicalNowSeconds(),
      iso: this.logicalNowIso(),
      wall_clock: this.wallNowIso()
    };
  }
}

/**
 * Accelerated time mode was removed 2026-09-10. It was unreachable from the UI, used by zero of
 * 79 archived runs, and its only live consumer — the EV-model validator — was ported to drive
 * `EvPhysicsSimulator` directly (`tools/ev-sim-drive.ts`), which made that check 270x faster AND
 * more accurate, because acceleration had forced it to skip every setpoint transition.
 *
 * `mode` and `options` are still accepted so existing callers and scenario YAML with a `time:`
 * block keep working; both are now ignored. An unknown mode is NOT an error — old scenarios
 * saying `mode: accelerated` should degrade to real time, not fail to load.
 */
export function createClock(_mode = ClockMode.REAL_TIME, _options = {}) {
  return new RealClock();
}
