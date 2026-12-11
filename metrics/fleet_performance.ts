// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type {
  TelemetryEvent,
  FleetPerformanceResult,
  CategoryStatus,
  PowerSample,
  SetpointWindow,
  ScenarioLike,
} from './types.js';
// F045: these two readers are SHARED with energy.ts. They used to be private
// copies in both files, which is how the F013 rebase drift happened.
import { worstStatus, extractPowerSamples, extractSetpointWindows } from './types.js';
import type { SiteLimitStep, SiteLimitSchedule } from '../shared/schema.js';

/**
 * Category 3 — Fleet Performance
 *
 * Computes bid fulfillment (3.2), sustained delivery (3.3), fleet availability (3.1),
 * rebound behavior (3.4), and peak load reduction (3.5).
 */

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------



function samplesInWindow(
  samples: PowerSample[],
  tStartS: number,
  tEndS: number | null,
): PowerSample[] {
  return samples.filter(
    (s) => s.logicalS >= tStartS && (tEndS === null || s.logicalS < tEndS),
  );
}

/** Group samples by timestamp, summing power across VCNs at each timestamp. */
function fleetPowerByTs(samples: PowerSample[]): Map<number, number> {
  const byTs = new Map<number, number>();
  for (const s of samples) {
    byTs.set(s.logicalS, (byTs.get(s.logicalS) ?? 0) + s.powerKw);
  }
  return byTs;
}

function countDistinctVcns(samples: PowerSample[]): number {
  const vcns = new Set<string>();
  for (const s of samples) {
    if (s.vcnId != null) vcns.add(s.vcnId);
  }
  return vcns.size || 1;
}

// ---------------------------------------------------------------------------
// Metric 3.1 — Fleet Availability (scheduled adherence)
//
// Priority 0 — Scheduled adherence (scenario-aware):
//   When the scenario declares per-VCN session windows (control.session.start
//   or program.enroll_then_session blocks), compute what fraction of *scheduled*
//   charging time was actually delivered. Intervals with no scheduled sessions
//   are excluded from both numerator and denominator, so a VCN that finishes
//   its planned session on time scores 100% rather than penalising it for
//   being absent after its session ends.
//
// Priority 1 — Snapshot path (no scenario sessions):
//   Skip enrollment ramp by finding first snapshot where ≥90% VCNs are active,
//   then compute time-weighted average availability to run_completed.
//
// Priority 2 — State-transition fallback:
//   Per-VCN session retention (time spent active / window from first-active).
// ---------------------------------------------------------------------------

// Threshold at which we consider the fleet "fully enrolled" for stability purposes.
const ENROLLMENT_COMPLETE_RATE = 0.90;

interface ScheduledSession {
  arrivalLogicalS: number;
  departureLogicalS: number;
}

/**
 * Extract per-VCN session windows from a resolved scenario timeline, converting
 * run-relative offset_ms to absolute logical seconds using runStartLogicalS.
 *
 * Handles the same three shapes as score.ts:extractFleetSessions():
 * (a) control.session.start / control.session.stop pairs
 * (b) program.enroll_then_session with params.session_duration_ms
 * (c) control.session.start with params.session_duration_ms but no paired stop
 */
function extractScheduledSessions(
  scenario: unknown,
  runStartLogicalS: number,
): ScheduledSession[] {
  if (!scenario || typeof scenario !== 'object') return [];
  const timeline = (scenario as Record<string, unknown>)['timeline'];
  if (!Array.isArray(timeline)) return [];

  const sessions: ScheduledSession[] = [];

  // (a) Collect start offsets for control.session.start events
  const startOffsetByTarget = new Map<string, number>(); // target → offset_ms
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action === 'control.session.start' || type === 'control.session.start') {
      const target = ev['target'] as string | undefined;
      const offset = ev['offset_ms'];
      if (typeof target === 'string' && typeof offset === 'number' && Number.isFinite(offset)) {
        startOffsetByTarget.set(target, offset);
      }
    }
  }

  // (a) Pair with control.session.stop
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action !== 'control.session.stop' && type !== 'control.session.stop') continue;
    const target = ev['target'] as string | undefined;
    const stopOffset = ev['offset_ms'];
    if (typeof target !== 'string' || typeof stopOffset !== 'number' || !Number.isFinite(stopOffset)) continue;
    const startOffset = startOffsetByTarget.get(target);
    if (startOffset === undefined) continue;
    const arrivalLogicalS = runStartLogicalS + startOffset / 1000;
    const departureLogicalS = runStartLogicalS + stopOffset / 1000;
    if (departureLogicalS > arrivalLogicalS) {
      sessions.push({ arrivalLogicalS, departureLogicalS });
    }
  }

  // (b) program.enroll_then_session
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action !== 'program.enroll_then_session' && type !== 'program.enroll_then_session') continue;
    const offset = ev['offset_ms'];
    const params = ev['params'] as Record<string, unknown> | undefined;
    const duration = params?.['session_duration_ms'];
    if (typeof offset !== 'number' || !Number.isFinite(offset)) continue;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) continue;
    const arrivalLogicalS = runStartLogicalS + offset / 1000;
    sessions.push({ arrivalLogicalS, departureLogicalS: arrivalLogicalS + duration / 1000 });
  }

  // (c) control.session.start with params.session_duration_ms and no paired stop
  const pairedTargets = new Set<string>();
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action === 'control.session.stop' || type === 'control.session.stop') {
      const target = ev['target'] as string | undefined;
      if (target) pairedTargets.add(target);
    }
  }
  for (const e of timeline) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as Record<string, unknown>;
    const action = ev['action'];
    const type = ev['type'];
    if (action !== 'control.session.start' && type !== 'control.session.start') continue;
    const target = ev['target'] as string | undefined;
    if (typeof target === 'string' && pairedTargets.has(target)) continue;
    const offset = ev['offset_ms'];
    const params = ev['params'] as Record<string, unknown> | undefined;
    const duration = params?.['session_duration_ms'];
    if (typeof offset !== 'number' || !Number.isFinite(offset)) continue;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) continue;
    const arrivalLogicalS = runStartLogicalS + offset / 1000;
    sessions.push({ arrivalLogicalS, departureLogicalS: arrivalLogicalS + duration / 1000 });
  }

  return sessions;
}

/**
 * Count how many scheduled sessions are active (arrival ≤ t < departure) at time t.
 */
function scheduledCountAt(sessions: ScheduledSession[], t: number): number {
  let count = 0;
  for (const s of sessions) {
    if (s.arrivalLogicalS <= t && t < s.departureLogicalS) count++;
  }
  return count;
}

/**
 * Interval-based scheduled-adherence algorithm.
 *
 * Builds a sorted list of "breakpoint" timestamps (all session arrivals/departures
 * and all vcn.state_transition timestamps). Between consecutive breakpoints both
 * scheduled_count and actual_active_count are constant. For each interval where
 * scheduled_count > 0, accumulate min(actual, scheduled) * dt into numerator and
 * scheduled * dt into denominator. Gap intervals (scheduled_count = 0) are excluded.
 */
function computeScheduledAdherence(
  sessions: ScheduledSession[],
  transitionEvents: TelemetryEvent[],
): { pct: number; status: CategoryStatus } {
  // Build breakpoints from session boundaries + transition timestamps
  const bpSet = new Set<number>();
  for (const s of sessions) {
    bpSet.add(s.arrivalLogicalS);
    bpSet.add(s.departureLogicalS);
  }
  for (const e of transitionEvents) bpSet.add(e.ts.logical_s);

  const breakpoints = [...bpSet].sort((a, b) => a - b);

  // Replay state transitions to get active VCN count at each breakpoint
  const stateOf = new Map<string, string>(); // vcn_id → current state
  const sortedTransitions = [...transitionEvents].sort((a, b) => a.ts.logical_s - b.ts.logical_s);
  let txIdx = 0;

  let numerator = 0;
  let denominator = 0;

  for (let i = 0; i < breakpoints.length - 1; i++) {
    const t = breakpoints[i];
    const dt = breakpoints[i + 1] - t;
    if (dt <= 0) continue;

    // Apply all transitions that occurred at or before t
    while (txIdx < sortedTransitions.length && sortedTransitions[txIdx].ts.logical_s <= t) {
      const tx = sortedTransitions[txIdx];
      const toState = ((tx.payload['to_state'] as string | undefined) ?? '').toLowerCase();
      if (tx.vcn_id) stateOf.set(tx.vcn_id, toState);
      txIdx++;
    }

    const actualActive = [...stateOf.values()].filter((s) => s === 'active').length;
    const scheduled = scheduledCountAt(sessions, t);
    if (scheduled > 0) {
      numerator += Math.min(actualActive, scheduled) * dt;
      denominator += scheduled * dt;
    }
  }

  if (denominator <= 0) {
    // No scheduled intervals observed — full credit
    return { pct: 100, status: 'PASS' };
  }

  const pct = Math.round((numerator / denominator) * 10000) / 100;
  const status: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 90 ? 'WARN' : 'FAIL';
  return { pct, status };
}

function computeFleetAvailability(events: TelemetryEvent[], scenario?: unknown): {
  pct: number | undefined;
  status: CategoryStatus | null;
} {
  // Priority 0: scenario-aware scheduled adherence
  const runStarted = events.find((e) => e.event_type === 'runtime.run_started');
  if (runStarted && scenario) {
    const sessions = extractScheduledSessions(scenario, runStarted.ts.logical_s);
    if (sessions.length > 0) {
      const transitions = events.filter((e) => e.event_type === 'vcn.state_transition' && e.vcn_id != null);
      const { pct, status } = computeScheduledAdherence(sessions, transitions);
      return { pct, status };
    }
  }

  // Priority 1: fleet.availability_snapshot events
  const snapshots = events
    .filter((e) => e.event_type === 'fleet.availability_snapshot' &&
                   typeof (e.payload.availability_rate as number) === 'number')
    .sort((a, b) => a.ts.logical_s - b.ts.logical_s);

  if (snapshots.length > 0) {
    const runEnd = events.find((e) => e.event_type === 'runtime.run_completed')?.ts.logical_s;

    const rawPoints = snapshots.map((s) => ({
      t: s.ts.logical_s,
      r: (s.payload.availability_rate as number),
    }));

    const steadyIdx = rawPoints.findIndex((p) => p.r >= ENROLLMENT_COMPLETE_RATE);
    const points = steadyIdx >= 0 ? rawPoints.slice(steadyIdx) : rawPoints;

    const extended = [...points];
    if (runEnd !== undefined && extended[extended.length - 1].t < runEnd) {
      extended.push({ t: runEnd, r: extended[extended.length - 1].r });
    }

    const span = extended[extended.length - 1].t - extended[0].t;
    let pct: number;
    if (span <= 0) {
      pct = extended[0].r * 100;
    } else {
      let area = 0;
      for (let i = 0; i < extended.length - 1; i++) {
        const dt = extended[i + 1].t - extended[i].t;
        area += ((extended[i].r + extended[i + 1].r) / 2) * dt;
      }
      pct = (area / span) * 100;
    }
    const status: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 90 ? 'WARN' : 'FAIL';
    return { pct: Math.round(pct * 100) / 100, status };
  }

  // Priority 2: per-VCN session retention from vcn.state_transition events.
  const transitions = events
    .filter((e) => e.event_type === 'vcn.state_transition' && e.vcn_id != null)
    .sort((a, b) => a.ts.logical_s - b.ts.logical_s);

  if (transitions.length === 0) return { pct: undefined, status: null };

  const lastTs = transitions[transitions.length - 1].ts.logical_s;

  const vcnActiveStart = new Map<string, number>();
  const vcnFirstActive = new Map<string, number>();
  const vcnActiveSeconds = new Map<string, number>();

  for (const e of transitions) {
    const vcnId = e.vcn_id!;
    const toState = e.payload['to_state'] as string;
    const ts = e.ts.logical_s;

    if (toState === 'active') {
      vcnActiveStart.set(vcnId, ts);
      if (!vcnFirstActive.has(vcnId)) vcnFirstActive.set(vcnId, ts);
    } else if (vcnActiveStart.has(vcnId)) {
      const start = vcnActiveStart.get(vcnId)!;
      vcnActiveSeconds.set(vcnId, (vcnActiveSeconds.get(vcnId) ?? 0) + (ts - start));
      vcnActiveStart.delete(vcnId);
    }
  }
  for (const [vcnId, start] of vcnActiveStart) {
    vcnActiveSeconds.set(vcnId, (vcnActiveSeconds.get(vcnId) ?? 0) + (lastTs - start));
  }

  if (vcnFirstActive.size === 0) return { pct: undefined, status: null };

  let totalRetention = 0;
  for (const [vcnId, firstActive] of vcnFirstActive) {
    const window = lastTs - firstActive;
    if (window <= 0) { totalRetention += 100; continue; }
    const active = vcnActiveSeconds.get(vcnId) ?? 0;
    totalRetention += Math.min(100, (active / window) * 100);
  }

  const pct = totalRetention / vcnFirstActive.size;
  const rounded = Math.round(pct * 100) / 100;
  const status: CategoryStatus = rounded >= 95 ? 'PASS' : rounded >= 90 ? 'WARN' : 'FAIL';
  return { pct: rounded, status };
}

// ---------------------------------------------------------------------------
// Metric 3.2 — Bid Fulfillment
// ---------------------------------------------------------------------------

function computeBidFulfillment(
  samples: PowerSample[],
  windows: SetpointWindow[],
): { pct: number | undefined; status: CategoryStatus | null } {
  if (samples.length === 0 || windows.length === 0) return { pct: undefined, status: null };

  interface WindowResult {
    pct: number;
    status: CategoryStatus;
  }
  const windowResults: WindowResult[] = [];

  for (const w of windows) {
    const inWindow = samplesInWindow(samples, w.tStartS, w.tEndS);
    if (inWindow.length === 0) continue;

    const vcnCount = countDistinctVcns(inWindow);
    const byTs = fleetPowerByTs(inWindow);
    const actualFleetKw = [...byTs.values()].reduce((a, b) => a + b, 0) / byTs.size;
    const targetFleetKw = w.targetKw * vcnCount;

    let fulfillPct = 0;
    if (targetFleetKw > 0) {
      fulfillPct = Math.min(100, (actualFleetKw / targetFleetKw) * 100);
    }
    fulfillPct = Math.round(fulfillPct * 100) / 100;

    let wStatus: CategoryStatus;
    if (fulfillPct >= 95) wStatus = 'PASS';
    else if (fulfillPct >= 90) wStatus = 'WARN';
    else wStatus = 'FAIL';

    windowResults.push({ pct: fulfillPct, status: wStatus });
  }

  if (windowResults.length === 0) return { pct: undefined, status: null };

  const mean = windowResults.reduce((a, b) => a + b.pct, 0) / windowResults.length;
  const overall = worstStatus(windowResults.map((r) => r.status));

  return { pct: Math.round(mean * 100) / 100, status: overall };
}

// ---------------------------------------------------------------------------
// Metric 3.3 — Sustained Delivery
// ---------------------------------------------------------------------------

function computeSustainedDelivery(
  samples: PowerSample[],
  windows: SetpointWindow[],
): { pct: number | undefined; status: CategoryStatus | null } {
  if (samples.length === 0 || windows.length === 0) return { pct: undefined, status: null };

  interface WindowResult {
    complianceRate: number;
    status: CategoryStatus;
  }
  const windowResults: WindowResult[] = [];

  for (const w of windows) {
    const inWindow = samplesInWindow(samples, w.tStartS, w.tEndS);
    if (inWindow.length === 0) continue;

    const vcnCount = countDistinctVcns(inWindow);
    const targetFleetKw = w.targetKw * vcnCount;
    const complianceFloor = targetFleetKw * (1 - w.complianceThresholdPct / 100);

    // Get distinct timestamps, sorted
    const timestamps = [...new Set(inWindow.map((s) => s.logicalS))].sort((a, b) => a - b);
    const byTs = fleetPowerByTs(inWindow);

    let compliantCount = 0;
    for (const ts of timestamps) {
      const fleetKw = byTs.get(ts) ?? 0;
      if (fleetKw >= complianceFloor) compliantCount++;
    }

    const complianceRate =
      timestamps.length > 0
        ? Math.round((compliantCount / timestamps.length) * 10000) / 100
        : 0;

    let wStatus: CategoryStatus;
    if (complianceRate >= 90) wStatus = 'PASS';
    else if (complianceRate >= 80) wStatus = 'WARN';
    else wStatus = 'FAIL';

    windowResults.push({ complianceRate, status: wStatus });
  }

  if (windowResults.length === 0) return { pct: undefined, status: null };

  const mean =
    windowResults.reduce((a, b) => a + b.complianceRate, 0) / windowResults.length;
  const overall = worstStatus(windowResults.map((r) => r.status));

  return { pct: Math.round(mean * 100) / 100, status: overall };
}

// ---------------------------------------------------------------------------
// Metric 3.4 — Rebound Behavior
// ---------------------------------------------------------------------------

function findReleaseTime(scenario: unknown, runStartLogicalS = 0): number | null {
  if (!scenario || typeof scenario !== 'object') return null;
  const s = scenario as ScenarioLike;
  const timeline = s.timeline;
  if (!Array.isArray(timeline)) return null;

  // `action` is what the loader writes; `type` is the legacy fixture shape (F001).
  // Produced scenarios emit one stop per VCN, so the FIRST stop is the release
  // point — that is when curtailment lifts and the rebound spike can begin.
  for (const event of timeline) {
    const verb = (event['action'] ?? event['type']) as string | undefined;
    if (verb !== 'control.session.stop' && verb !== 'session.stop') continue;
    if (typeof event['t_s'] === 'number') return event['t_s'] + runStartLogicalS;
    if (typeof event['offset_ms'] === 'number') return event['offset_ms'] / 1000 + runStartLogicalS;
  }
  return null;
}

function computeRebound(
  samples: PowerSample[],
  scenario: unknown,
  runStartLogicalS = 0,
): { severityPct: number | undefined; status: CategoryStatus | null } {
  if (samples.length === 0) return { severityPct: undefined, status: null };

  const releaseTs = findReleaseTime(scenario, runStartLogicalS);
  if (releaseTs === null) return { severityPct: undefined, status: null };

  const byTs = fleetPowerByTs(samples);

  // Baseline: 60s before release
  const preObsS = 60;
  const baselineStart = releaseTs - preObsS;
  const baselineSamples = [...byTs.entries()]
    .filter(([ts]) => ts >= baselineStart && ts <= releaseTs)
    .map(([, kw]) => kw);

  if (baselineSamples.length === 0) return { severityPct: undefined, status: null };

  const baselineKw = baselineSamples.reduce((a, b) => a + b, 0) / baselineSamples.length;

  // Post-release: up to 300s after release
  const recoveryWindow = 300;
  const postSamples = [...byTs.entries()]
    .filter(([ts]) => ts >= releaseTs && ts <= releaseTs + recoveryWindow)
    .map(([, kw]) => kw);

  if (postSamples.length === 0) {
    return { severityPct: 0, status: 'PASS' };
  }

  const maxPostKw = Math.max(...postSamples);
  const spikeKw = Math.max(0, maxPostKw - baselineKw);
  const spikePct = baselineKw > 0 ? (spikeKw / baselineKw) * 100 : 0;
  const roundedPct = Math.round(spikePct * 1000) / 1000;

  let status: CategoryStatus;
  if (spikePct > 20) status = 'FAIL';
  else if (spikePct > 10) status = 'WARN';
  else status = 'PASS';

  return { severityPct: roundedPct, status };
}

// ---------------------------------------------------------------------------
// Metric 3.5 — Peak Load Reduction
// ---------------------------------------------------------------------------

function computePeakLoadReduction(
  samples: PowerSample[],
  scenario: unknown,
): { pct: number | undefined; status: CategoryStatus | null } {
  if (samples.length === 0) return { pct: undefined, status: null };

  // Find first managed event (session.start or session.setpoint)
  if (!scenario || typeof scenario !== 'object') return { pct: undefined, status: null };
  const s = scenario as ScenarioLike;
  const timeline = s.timeline;
  if (!Array.isArray(timeline)) return { pct: undefined, status: null };

  // Accepts both the produced (`action`) and legacy (`type`) vocabularies — F001.
  const MANAGED = new Set([
    'control.session.start', 'control.setpoint',
    'session.start', 'session.setpoint',
  ]);
  let firstManagedS: number | null = null;
  for (const event of timeline) {
    if (!MANAGED.has((event['action'] ?? event['type']) as string)) continue;
    let ts: number;
    if (typeof event['t_s'] === 'number') {
      ts = event['t_s'];
    } else if (typeof event['offset_ms'] === 'number') {
      ts = event['offset_ms'] / 1000;
    } else {
      ts = 0;
    }
    if (firstManagedS === null || ts < firstManagedS) firstManagedS = ts;
  }

  if (firstManagedS === null) return { pct: undefined, status: null };

  const baselineSamples = samples.filter((s) => s.logicalS < firstManagedS!);
  const managedSamples = samples.filter((s) => s.logicalS >= firstManagedS!);

  if (baselineSamples.length === 0 || managedSamples.length === 0) {
    return { pct: undefined, status: null };
  }

  // Fleet peak for each window
  const baselineByTs = fleetPowerByTs(baselineSamples);
  const managedByTs = fleetPowerByTs(managedSamples);

  const unmanagePeak = Math.max(...baselineByTs.values());
  const managedPeak = Math.max(...managedByTs.values());

  if (unmanagePeak <= 0) return { pct: undefined, status: null };

  const reductionPct = ((unmanagePeak - managedPeak) / unmanagePeak) * 100;
  const roundedPct = Math.round(reductionPct * 1000) / 1000;

  return { pct: roundedPct, status: 'PASS' };
}

// ---------------------------------------------------------------------------
// Metric 3.6 — Site Cap Compliance (Opti-VGI / curtailment scenarios)
//
// Used when no explicit setpoint windows exist. Computes the fraction of
// per-VCN power samples where the VCN's power ≤ the envelope it received.
// Derives the per-VCN cap from control.envelope_received events.
// ---------------------------------------------------------------------------

function computeSiteCapCompliance(
  events: TelemetryEvent[],
  powerSamples: PowerSample[],
): { pct: number | undefined; status: CategoryStatus | null } {
  // Build per-VCN envelope history: [{ts, maxKw}] sorted ascending
  const envelopeHistory = new Map<string, Array<{ ts: number; maxKw: number }>>();
  for (const e of events) {
    if (e.event_type !== 'control.envelope_received' || e.vcn_id == null) continue;
    const maxKw = e.payload['max_kw'] as number | undefined;
    if (maxKw == null) continue;
    if (!envelopeHistory.has(e.vcn_id)) envelopeHistory.set(e.vcn_id, []);
    envelopeHistory.get(e.vcn_id)!.push({ ts: e.ts.logical_s, maxKw });
  }

  if (envelopeHistory.size === 0) return { pct: undefined, status: null };

  // Sort each VCN's envelope history
  for (const hist of envelopeHistory.values()) {
    hist.sort((a, b) => a.ts - b.ts);
  }

  let compliant = 0;
  let total = 0;

  for (const sample of powerSamples) {
    if (sample.vcnId == null) continue;
    const hist = envelopeHistory.get(sample.vcnId);
    if (!hist || hist.length === 0) continue;

    // Find the most recent envelope at or before this sample's timestamp
    let cap: number | null = null;
    for (let i = hist.length - 1; i >= 0; i--) {
      if (hist[i].ts <= sample.logicalS) {
        cap = hist[i].maxKw;
        break;
      }
    }
    if (cap == null) continue;

    total++;
    // Allow 5% tolerance above cap
    if (sample.powerKw <= cap * 1.05) compliant++;
  }

  if (total === 0) return { pct: undefined, status: null };

  const pct = Math.round((compliant / total) * 10000) / 100;
  const status: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 90 ? 'WARN' : 'FAIL';
  return { pct, status };
}

// ---------------------------------------------------------------------------
// getActiveCap — canonical schedule-lookup helper (REVIEWS MED #7)
//
// Exported so Plans 03 (bridge validation) and 05 (chart derivation) can
// import the same canonical helper and prevent semantic drift.
//
// Timebase contract (REVIEWS HIGH #5):
// - `bucketElapsedS` is the run-relative logical second (0-indexed from run_started event).
//   Callers pass `bucketSec` directly; the accumulator's per-second buckets are ALREADY
//   run-relative because bucketing starts at the run_started event's t_s.
// - Do NOT subtract `runStartLogicalS` here — that would double-subtract and produce
//   negative elapsed values, silently misaligning the cap window.
// - Schedule offsets (`offset_s`) are ALSO run-relative from D-04 ("first step at offset_s: 0").
// - Therefore comparison `step.offset_s <= bucketElapsedS` is direct and unit-consistent.
// ---------------------------------------------------------------------------

export function getActiveCap(
  bucketElapsedS: number,
  schedule: SiteLimitStep[] | undefined,
  flatCap: number | undefined,
): number | undefined {
  if (schedule && schedule.length > 0) {
    // schedule must be sorted ascending by offset_s (enforced by builder serializer + sidecar).
    let cap: number | undefined;
    for (const step of schedule) {
      if (step.offset_s <= bucketElapsedS) {
        cap = step.kw;
      } else {
        break;
      }
    }
    return cap;
  }
  return flatCap;
}

// ---------------------------------------------------------------------------
// Metric 3.7 — Fleet Site Cap Compliance
//
// Validates that the aggregate fleet power stayed within a declared site cap
// (kW) throughout the run. Populated only when siteCapKw is explicitly
// provided at run time — not inferred from the scenario YAML.
//
// Algorithm: sum power_kw across all VCNs per logical timestamp. Count the
// fraction of timestamps where fleet total ≤ siteCapKw (5% tolerance).
// PASS ≥ 95%, WARN ≥ 80%, FAIL otherwise.
// ---------------------------------------------------------------------------

/**
 * Schedule-aware fleet cap compliance (D-06): per-timestamp active cap from schedule.
 * Uses getActiveCap(bucketSec, schedule, flatCap) where bucketSec = Math.floor(logicalS).
 * Timebase contract: logicalS is run-relative; see getActiveCap comment (REVIEWS HIGH #5).
 * When no schedule is present, activeCap === flatCap → byte-identical to computeFleetCapCompliance.
 */
function computeFleetCapComplianceWithSchedule(
  samples: PowerSample[],
  siteCapKw: number | undefined,
  siteLimitSchedule: SiteLimitSchedule | undefined,
): { pct: number | undefined; status: CategoryStatus | null } {
  if (samples.length === 0) return { pct: undefined, status: null };

  const byTs = fleetPowerByTs(samples);
  if (byTs.size === 0) return { pct: undefined, status: null };

  let compliant = 0;
  let total = 0;
  for (const [logicalS, fleetKw] of byTs) {
    const bucketSec = Math.floor(logicalS);
    // getActiveCap(bucketSec, ...) — bucketSec is run-relative (REVIEWS HIGH #5)
    const activeCap = getActiveCap(bucketSec, siteLimitSchedule, siteCapKw);
    // CR-05: buckets before the first schedule step have no cap to comply with —
    // excluding them from BOTH numerator and denominator (previously denominator-only).
    if (activeCap === undefined) continue;
    total++;
    if (fleetKw <= activeCap * 1.05) compliant++;
  }

  if (total === 0) return { pct: undefined, status: null };
  const pct = Math.round((compliant / total) * 10000) / 100;
  const status: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 80 ? 'WARN' : 'FAIL';
  return { pct, status };
}

// ---------------------------------------------------------------------------
// Streaming accumulator
// ---------------------------------------------------------------------------

export interface FleetPerformanceStreamAccumulator {
  streamingAccumulate(event: TelemetryEvent): void;
  finalize(): FleetPerformanceResult;
}

/**
 * Factory that creates a streaming accumulator for Category 3 (Fleet Performance).
 *
 * scenario and siteCapKw are captured at construction time so window boundaries,
 * release time, and site cap are known before streaming begins.
 *
 * D-04: fleet_cap_compliance_pct uses 1-second bucket carry-forward:
 *   - vcnPower Map tracks last-known power_kw per VCN.
 *   - When a model.power_output event crosses a second-boundary (floor(ts) changes),
 *     we snapshot the current fleet sum into fleetCapBuckets BEFORE updating vcnPower.
 *   - In finalize(), flush the trailing bucket, then count compliant bucket snapshots.
 *
 * State is O(N_vcns) + O(N_seconds_in_run) — never O(N_events).
 */
export function createFleetPerformanceAccumulator(
  scenario?: unknown,
  siteCapKw?: number,
  siteLimitSchedule?: SiteLimitSchedule,
): FleetPerformanceStreamAccumulator {
  // Pre-compute windows and release time from scenario at construction
  // Built with t0 = 0 and REBASED when runtime.run_started arrives (see below).
  // run_started precedes every power sample, and the window bucket maps are still
  // empty at that point, so nothing is lost by rebasing then.
  let windows = extractSetpointWindows(scenario);
  let releaseTs = findReleaseTime(scenario);

  // Determine first managed second from scenario for peak load reduction
  let firstManagedS: number | null = null;
  if (scenario && typeof scenario === 'object') {
    const s = scenario as { timeline?: Array<Record<string, unknown>> };
    const timeline = s.timeline;
    if (Array.isArray(timeline)) {
      // Accepts both the produced (`action`) and legacy (`type`) vocabularies — F001.
      const MANAGED = new Set([
        'control.session.start', 'control.setpoint',
        'session.start', 'session.setpoint',
      ]);
      for (const event of timeline) {
        if (!MANAGED.has((event['action'] ?? event['type']) as string)) continue;
        let ts: number;
        if (typeof event['t_s'] === 'number') ts = event['t_s'];
        else if (typeof event['offset_ms'] === 'number') ts = event['offset_ms'] / 1000;
        else ts = 0;
        if (firstManagedS === null || ts < firstManagedS) firstManagedS = ts;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 32: SCORE-06 diagnostic state variables
  // -------------------------------------------------------------------------
  // Rebound: distinct VCN IDs seen in post-release power events
  const reboundVcnSet = new Set<string>();
  // Fleet cap breach tracking (additive alongside existing fleetCapBuckets scoring)
  let capBreachCount = 0;
  let capLargestBreachKw = 0;
  let capLargestBreachTs = -1;
  // Bid fulfillment worst-interval tracking
  let bidWorstError = 0; // signed error of worst window
  let bidWorstTs = -1;   // rel_s timestamp of worst window start

  // -------------------------------------------------------------------------
  // 3.1 Fleet availability — scheduled adherence (priority 0), then snapshot/fallback
  // -------------------------------------------------------------------------
  let runStartLogicalS: number | null = null;
  // Collect transition events for scheduled-adherence replay (O(N_transitions), not O(N_events))
  const transitionLog: TelemetryEvent[] = [];

  const snapshotPoints: Array<{ t: number; r: number }> = []; // bounded by snapshot cadence
  // Phase 32: track enrolled/delivering counts from snapshot events
  let availEnrolledSum = 0;
  let availDeliveringSum = 0;
  let availSnapshotCount = 0;
  let runEnd: number | null = null;

  // Fallback: vcn.state_transition
  const vcnActiveStart = new Map<string, number>();
  const vcnFirstActive = new Map<string, number>();
  const vcnActiveSeconds = new Map<string, number>();
  let lastTransitionTs = 0;

  // -------------------------------------------------------------------------
  // 3.2 Bid fulfillment + 3.3 Sustained delivery
  // -------------------------------------------------------------------------
  // Per-window accumulators:
  // bid_fulfillment and sustained_delivery both need the fleet power at each
  // instant inside a window. Keeping a per-timestamp fleet sum is what the sync
  // path does, but at 1000 VCNs x 1800 s x 20 samples/s that is ~36M entries.
  //
  // So the streaming path carries forward each VCN's last power and snapshots
  // the fleet sum into 1-second buckets, the same trick already used for
  // fleet_cap. Memory per window is then O(seconds_in_window), not O(events).
  // The cost is that sub-second detail is averaged away, which is acceptable
  // here: the streaming path only runs on large files, where bid_fulfillment
  // and sustained_delivery are informational.

  // Per-window 1-second bucket maps: windowId → Map<bucketSec, {fleetKwSum: number, count: number}>
  const windowBuckets = new Map<string, Map<number, { fleetKwSum: number; count: number; }>>();
  for (const w of windows) {
    windowBuckets.set(w.id, new Map());
  }

  // Per-VCN carry-forward power (used by fleet_cap + bid/sustained via snapshot-at-boundary)
  const vcnPower = new Map<string, number>();

  // -------------------------------------------------------------------------
  // D-04: Fleet cap compliance via 1-second bucket carry-forward
  // -------------------------------------------------------------------------
  // fleetCapBuckets: bucketSec → fleet sum at moment of crossing
  const fleetCapBuckets = new Map<number, number>();
  let lastBucketSec = -1;

  // -------------------------------------------------------------------------
  // 3.2 Bid fulfillment + 3.3 Sustained delivery via window buckets
  // -------------------------------------------------------------------------
  // For each window, track:
  // windowFleetKwSum: sum of fleet power snapshots in this window
  // windowFleetKwCount: count of fleet power snapshots
  // windowCompliantSamples: count of samples where fleet >= complianceFloor
  // windowSampleCount: total distinct samples in window

  interface WindowAggregate {
    // For bid fulfillment: we use fleetPowerByTs to compute avg fleet power
    // but bounded by using bucket carry-forward
    fleetPowerBuckets: Map<number, number>; // bucketSec → fleet sum at snapshot
    vcnCountSeen: Set<string>; // distinct VCN IDs seen in this window
    targetKw: number;
    complianceThresholdPct: number;
    tStartS: number;
    tEndS: number | null;
  }

  const windowAggregates = new Map<string, WindowAggregate>();
  for (const w of windows) {
    windowAggregates.set(w.id, {
      fleetPowerBuckets: new Map(),
      vcnCountSeen: new Set(),
      targetKw: w.targetKw,
      complianceThresholdPct: w.complianceThresholdPct,
      tStartS: w.tStartS,
      tEndS: w.tEndS,
    });
  }

  // Per-window last bucket sec tracking
  const windowLastBucketSec = new Map<string, number>();
  for (const w of windows) windowLastBucketSec.set(w.id, -1);

  // -------------------------------------------------------------------------
  // 3.4 Rebound — pre-release baseline and post-release max
  // -------------------------------------------------------------------------
  // Rebound carry-forward buckets (1s resolution)
  const reboundBuckets = new Map<number, number>(); // bucketSec → fleet sum at crossing
  let reboundLastBucketSec = -1;

  // -------------------------------------------------------------------------
  // 3.5 Peak load reduction
  // -------------------------------------------------------------------------
  // Per-second bucket for peak load (using carry-forward fleet sum)
  const peakBuckets = new Map<number, number>(); // bucketSec → fleet sum at crossing
  let peakLastBucketSec = -1;

  // -------------------------------------------------------------------------
  // Site cap compliance (envelope-based, for Opti-VGI — no windows)
  // -------------------------------------------------------------------------
  const envelopeHistory = new Map<string, Array<{ ts: number; maxKw: number }>>();
  let siteCapCompliantSamples = 0;
  let siteCapTotalSamples = 0;

  // -------------------------------------------------------------------------
  // Shared helper: snapshot fleet sum into a bucket map when crossing a boundary
  // -------------------------------------------------------------------------
  function snapshotBucket(
    buckets: Map<number, number>,
    lastSec: number,
    currentSec: number,
  ): number {
    if (currentSec !== lastSec && lastSec >= 0) {
      let fleetSum = 0;
      for (const kw of vcnPower.values()) fleetSum += kw;
      buckets.set(lastSec, fleetSum);
    }
    return currentSec;
  }

  return {
    streamingAccumulate(e: TelemetryEvent) {
      switch (e.event_type) {
        case 'fleet.availability_snapshot': {
          const rate = e.payload.availability_rate as number | undefined;
          if (typeof rate === 'number') {
            snapshotPoints.push({ t: e.ts.logical_s, r: rate });
          }
          // Phase 32: track enrolled/delivering averages
          // Writer emits enrolled_vcns / active_vcns (telemetry/writer.js:265-266).
          // vcns_enrolled / vcns_delivering never existed in emitted telemetry, so
          // avg_vcns_* were unreachable in both paths — F012. Note availability_rate
          // five lines up was already read correctly; the mismatch was within one
          // function. Legacy names kept as a fallback.
          const enrolled = (e.payload.enrolled_vcns ?? e.payload.vcns_enrolled) as number | undefined;
          const delivering = (e.payload.active_vcns ?? e.payload.vcns_delivering) as number | undefined;
          if (typeof enrolled === 'number' && typeof delivering === 'number') {
            availEnrolledSum += enrolled;
            availDeliveringSum += delivering;
            availSnapshotCount++;
          }
          break;
        }

        case 'runtime.run_started': {
          runStartLogicalS = e.ts.logical_s;
          // F001: rebase run-relative scenario offsets onto absolute logical_s.
          windows = extractSetpointWindows(scenario, runStartLogicalS);
          releaseTs = findReleaseTime(scenario, runStartLogicalS);
          for (const w of windows) {
            const agg = windowAggregates.get(w.id);
            if (agg) {
              agg.tStartS = w.tStartS;
              agg.tEndS = w.tEndS;
            }
          }
          break;
        }

        case 'runtime.run_completed': {
          runEnd = e.ts.logical_s;
          break;
        }

        case 'vcn.state_transition': {
          const vcnId = e.vcn_id;
          if (!vcnId) break;
          // Always collect for scheduled-adherence replay
          transitionLog.push(e);

          const ts = e.ts.logical_s;
          if (ts > lastTransitionTs) lastTransitionTs = ts;

          const toState = ((e.payload['to_state'] as string | undefined) ?? '').toLowerCase();
          const fromState = ((e.payload['from_state'] as string | undefined) ?? '').toLowerCase();

          if (toState === 'active') {
            vcnActiveStart.set(vcnId, ts);
            if (!vcnFirstActive.has(vcnId)) vcnFirstActive.set(vcnId, ts);
          } else if (vcnActiveStart.has(vcnId) || fromState === 'active') {
            if (vcnActiveStart.has(vcnId)) {
              const start = vcnActiveStart.get(vcnId)!;
              vcnActiveSeconds.set(vcnId, (vcnActiveSeconds.get(vcnId) ?? 0) + (ts - start));
              vcnActiveStart.delete(vcnId);
            }
          }
          break;
        }

        case 'control.envelope_received': {
          const vcnId = e.vcn_id;
          const maxKw = e.payload['max_kw'] as number | undefined;
          if (!vcnId || maxKw == null) break;
          if (!envelopeHistory.has(vcnId)) envelopeHistory.set(vcnId, []);
          envelopeHistory.get(vcnId)!.push({ ts: e.ts.logical_s, maxKw });
          break;
        }

        case 'model.power_output': {
          const vcnId = e.vcn_id;
          if (vcnId == null) break;
          const logS = e.ts.logical_s;
          const powerKw = e.payload['power_kw'] as number;
          const bucketSec = Math.floor(logS);

          // --- D-04: fleet cap bucket carry-forward ---
          // Snapshot current fleet sum when second boundary changes (before updating vcnPower).
          // Fire when either a flat cap or a schedule is provided (schedule alone, no flatCap, is valid).
          if (siteCapKw !== undefined || (siteLimitSchedule && siteLimitSchedule.length > 0)) {
            lastBucketSec = snapshotBucket(fleetCapBuckets, lastBucketSec, bucketSec);
          }

          // --- Window bid/sustained bucket carry-forward ---
          for (const w of windows) {
            if (logS < w.tStartS || (w.tEndS !== null && logS >= w.tEndS)) continue;
            const agg = windowAggregates.get(w.id)!;
            const wLastSec = windowLastBucketSec.get(w.id)!;
            if (bucketSec !== wLastSec && wLastSec >= 0) {
              let fleetSum = 0;
              for (const kw of vcnPower.values()) fleetSum += kw;
              agg.fleetPowerBuckets.set(wLastSec, fleetSum);
            }
            windowLastBucketSec.set(w.id, bucketSec);
            agg.vcnCountSeen.add(vcnId);
          }

          // --- Rebound bucket carry-forward ---
          if (releaseTs !== null) {
            reboundLastBucketSec = snapshotBucket(reboundBuckets, reboundLastBucketSec, bucketSec);
            // Phase 32: track distinct VCNs that have power events after release (rebound_affected_vcns)
            if (logS >= releaseTs && logS <= releaseTs + 300) {
              reboundVcnSet.add(vcnId);
            }
          }

          // --- Peak load reduction bucket carry-forward ---
          if (firstManagedS !== null) {
            peakLastBucketSec = snapshotBucket(peakBuckets, peakLastBucketSec, bucketSec);
          }

          // --- Update vcnPower carry-forward (AFTER snapshots) ---
          vcnPower.set(vcnId, powerKw);

          // --- Site cap compliance (per-sample, envelope-based) ---
          if (envelopeHistory.size > 0 && envelopeHistory.has(vcnId)) {
            const hist = envelopeHistory.get(vcnId)!;
            let cap: number | null = null;
            for (let i = hist.length - 1; i >= 0; i--) {
              if (hist[i].ts <= logS) { cap = hist[i].maxKw; break; }
            }
            if (cap != null) {
              siteCapTotalSamples++;
              if (powerKw <= cap * 1.05) siteCapCompliantSamples++;
            }
          }

          break;
        }
      }
    },

    finalize(): FleetPerformanceResult {
      // -----------------------------------------------------------------------
      // 3.1 Fleet availability
      // -----------------------------------------------------------------------
      let availability: { pct: number | undefined; status: CategoryStatus | null };

      // Priority 0: scheduled adherence when scenario has session windows
      const scheduledSessions =
        runStartLogicalS !== null && scenario
          ? extractScheduledSessions(scenario, runStartLogicalS)
          : [];

      if (scheduledSessions.length > 0) {
        const { pct, status: avStatus } = computeScheduledAdherence(scheduledSessions, transitionLog);
        availability = { pct, status: avStatus };
      } else if (snapshotPoints.length > 0) {
        // Priority 1: snapshot-based
        const sorted = [...snapshotPoints].sort((a, b) => a.t - b.t);
        const steadyIdx = sorted.findIndex((p) => p.r >= ENROLLMENT_COMPLETE_RATE);
        const points = steadyIdx >= 0 ? sorted.slice(steadyIdx) : sorted;
        const extended = [...points];
        if (runEnd !== undefined && runEnd !== null && extended[extended.length - 1].t < runEnd) {
          extended.push({ t: runEnd, r: extended[extended.length - 1].r });
        }
        const span = extended[extended.length - 1].t - extended[0].t;
        let pct: number;
        if (span <= 0) {
          pct = extended[0].r * 100;
        } else {
          let area = 0;
          for (let i = 0; i < extended.length - 1; i++) {
            const dt = extended[i + 1].t - extended[i].t;
            area += ((extended[i].r + extended[i + 1].r) / 2) * dt;
          }
          pct = (area / span) * 100;
        }
        const avStatus: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 90 ? 'WARN' : 'FAIL';
        availability = { pct: Math.round(pct * 100) / 100, status: avStatus };
      } else if (vcnFirstActive.size > 0) {
        // Priority 2: per-VCN session retention fallback
        const lastTs = lastTransitionTs;
        for (const [vcnId, start] of vcnActiveStart) {
          vcnActiveSeconds.set(vcnId, (vcnActiveSeconds.get(vcnId) ?? 0) + (lastTs - start));
        }
        let totalRetention = 0;
        for (const [vcnId, firstActive] of vcnFirstActive) {
          const window = lastTs - firstActive;
          if (window <= 0) { totalRetention += 100; continue; }
          const active = vcnActiveSeconds.get(vcnId) ?? 0;
          totalRetention += Math.min(100, (active / window) * 100);
        }
        const pct = totalRetention / vcnFirstActive.size;
        const rounded = Math.round(pct * 100) / 100;
        const avStatus: CategoryStatus = rounded >= 95 ? 'PASS' : rounded >= 90 ? 'WARN' : 'FAIL';
        availability = { pct: rounded, status: avStatus };
      } else {
        availability = { pct: undefined, status: null };
      }

      // -----------------------------------------------------------------------
      // 3.2 Bid fulfillment + 3.3 Sustained delivery from window buckets
      // -----------------------------------------------------------------------
      let bidFulfillment: { pct: number | undefined; status: CategoryStatus | null } = { pct: undefined, status: null };
      let sustainedDelivery: { pct: number | undefined; status: CategoryStatus | null } = { pct: undefined, status: null };

      // Phase 32: window-level diagnostic accumulators
      let bidWindowCount = 0;
      let bidErrorSum = 0;
      let sustainedWindowsCompliant = 0;
      let sustainedWindowsAbove = 0;
      let sustainedWindowsBelow = 0;

      if (windows.length > 0) {
        interface WResult { pct: number; status: CategoryStatus; }
        interface SustainedResult { complianceRate: number; status: CategoryStatus; }
        const bidResults: WResult[] = [];
        const sustainedResults: SustainedResult[] = [];

        for (const w of windows) {
          const agg = windowAggregates.get(w.id)!;

          // Flush trailing bucket for this window
          if (windowLastBucketSec.get(w.id)! >= 0) {
            let fleetSum = 0;
            for (const kw of vcnPower.values()) fleetSum += kw;
            agg.fleetPowerBuckets.set(windowLastBucketSec.get(w.id)!, fleetSum);
          }

          if (agg.fleetPowerBuckets.size === 0) continue;

          const vcnCount = agg.vcnCountSeen.size || 1;
          const targetFleetKw = agg.targetKw * vcnCount;

          // Bid fulfillment: avg fleet power / target
          const bucketValues = [...agg.fleetPowerBuckets.values()];
          const avgFleet = bucketValues.reduce((a, b) => a + b, 0) / bucketValues.length;

          let fulfillPct = 0;
          if (targetFleetKw > 0) {
            fulfillPct = Math.min(100, (avgFleet / targetFleetKw) * 100);
          }
          fulfillPct = Math.round(fulfillPct * 100) / 100;

          // Phase 32: bid signed error diagnostics
          if (targetFleetKw > 0) {
            const signedErrorPct = (avgFleet - targetFleetKw) / targetFleetKw * 100;
            bidErrorSum += signedErrorPct;
            bidWindowCount++;
            if (Math.abs(signedErrorPct) > Math.abs(bidWorstError)) {
              bidWorstError = signedErrorPct;
              bidWorstTs = w.tStartS;
            }
          }

          let bStatus: CategoryStatus;
          if (fulfillPct >= 95) bStatus = 'PASS';
          else if (fulfillPct >= 90) bStatus = 'WARN';
          else bStatus = 'FAIL';
          bidResults.push({ pct: fulfillPct, status: bStatus });

          // Sustained delivery: fraction of buckets where fleet >= complianceFloor
          const complianceFloor = targetFleetKw * (1 - agg.complianceThresholdPct / 100);
          const upperBand = targetFleetKw * (1 + agg.complianceThresholdPct / 100);
          let compliantCount = 0;
          for (const kw of bucketValues) {
            if (kw >= complianceFloor) compliantCount++;
          }
          const complianceRate = Math.round((compliantCount / bucketValues.length) * 10000) / 100;

          // Phase 32: sustained direction split diagnostics
          // Classify the window by its average power vs target bands
          if (avgFleet > upperBand) {
            sustainedWindowsAbove++;
          } else if (avgFleet < complianceFloor) {
            sustainedWindowsBelow++;
          } else {
            sustainedWindowsCompliant++;
          }

          let sStatus: CategoryStatus;
          if (complianceRate >= 90) sStatus = 'PASS';
          else if (complianceRate >= 80) sStatus = 'WARN';
          else sStatus = 'FAIL';
          sustainedResults.push({ complianceRate, status: sStatus });
        }

        if (bidResults.length > 0) {
          const mean = bidResults.reduce((a, b) => a + b.pct, 0) / bidResults.length;
          bidFulfillment = { pct: Math.round(mean * 100) / 100, status: worstStatus(bidResults.map((r) => r.status)) };
        }
        if (sustainedResults.length > 0) {
          const mean = sustainedResults.reduce((a: number, b) => a + b.complianceRate, 0) / sustainedResults.length;
          sustainedDelivery = { pct: Math.round(mean * 100) / 100, status: worstStatus(sustainedResults.map((r) => r.status)) };
        }
      }

      // -----------------------------------------------------------------------
      // 3.4 Rebound
      // -----------------------------------------------------------------------
      let rebound: { severityPct: number | undefined; status: CategoryStatus | null } = { severityPct: undefined, status: null };
      let reboundMaxPostKw: number | undefined; // Phase 32: exposed as max_rebound_kw

      if (releaseTs !== null && reboundBuckets.size > 0) {
        // Flush trailing rebound bucket
        if (reboundLastBucketSec >= 0 && !reboundBuckets.has(reboundLastBucketSec)) {
          let fleetSum = 0;
          for (const kw of vcnPower.values()) fleetSum += kw;
          reboundBuckets.set(reboundLastBucketSec, fleetSum);
        }

        const preObsS = 60;
        const recoveryWindow = 300;
        const baselineStart = releaseTs - preObsS;

        const baselineSamples: number[] = [];
        const postSamples: number[] = [];

        for (const [bucketSec, fleetKw] of reboundBuckets) {
          if (bucketSec >= baselineStart && bucketSec <= releaseTs) {
            baselineSamples.push(fleetKw);
          }
          if (bucketSec >= releaseTs && bucketSec <= releaseTs + recoveryWindow) {
            postSamples.push(fleetKw);
          }
        }

        if (baselineSamples.length > 0) {
          const baselineKw = baselineSamples.reduce((a, b) => a + b, 0) / baselineSamples.length;
          if (postSamples.length === 0) {
            rebound = { severityPct: 0, status: 'PASS' };
          } else {
            const maxPostKw = Math.max(...postSamples);
            reboundMaxPostKw = maxPostKw; // Phase 32: expose for max_rebound_kw
            const spikeKw = Math.max(0, maxPostKw - baselineKw);
            const spikePct = baselineKw > 0 ? (spikeKw / baselineKw) * 100 : 0;
            const roundedPct = Math.round(spikePct * 1000) / 1000;
            let rStatus: CategoryStatus;
            if (spikePct > 20) rStatus = 'FAIL';
            else if (spikePct > 10) rStatus = 'WARN';
            else rStatus = 'PASS';
            rebound = { severityPct: roundedPct, status: rStatus };
          }
        }
      }

      // -----------------------------------------------------------------------
      // 3.5 Peak load reduction
      // -----------------------------------------------------------------------
      let peakReduction: { pct: number | undefined; status: CategoryStatus | null } = { pct: undefined, status: null };

      if (firstManagedS !== null && peakBuckets.size > 0) {
        // Flush trailing peak bucket
        if (peakLastBucketSec >= 0) {
          let fleetSum = 0;
          for (const kw of vcnPower.values()) fleetSum += kw;
          peakBuckets.set(peakLastBucketSec, fleetSum);
        }

        let unmanagePeakFinal = 0;
        let managedPeakFinal = 0;

        for (const [bucketSec, fleetKw] of peakBuckets) {
          if (bucketSec < firstManagedS) {
            if (fleetKw > unmanagePeakFinal) unmanagePeakFinal = fleetKw;
          } else {
            if (fleetKw > managedPeakFinal) managedPeakFinal = fleetKw;
          }
        }

        if (unmanagePeakFinal > 0 && managedPeakFinal > 0) {
          const reductionPct = ((unmanagePeakFinal - managedPeakFinal) / unmanagePeakFinal) * 100;
          peakReduction = { pct: Math.round(reductionPct * 1000) / 1000, status: 'PASS' };
        }
      }

      // -----------------------------------------------------------------------
      // D-04: Fleet cap compliance via 1-second bucket carry-forward
      // Uses getActiveCap(bucketSec, ...) — bucketSec is already run-relative;
      // see timebase contract above (REVIEWS HIGH #5).
      // When no schedule is present, activeCap === siteCapKw → byte-identical behavior (D-06 SC4).
      // -----------------------------------------------------------------------
      let fleetCapCompliance: { pct: number | undefined; status: CategoryStatus | null } = { pct: undefined, status: null };

      const hasCapSource = siteCapKw !== undefined || (siteLimitSchedule && siteLimitSchedule.length > 0);
      if (hasCapSource) {
        // Flush trailing bucket
        if (lastBucketSec >= 0) {
          let fleetSum = 0;
          for (const kw of vcnPower.values()) fleetSum += kw;
          fleetCapBuckets.set(lastBucketSec, fleetSum);
        }

        if (fleetCapBuckets.size > 0) {
          let compliant = 0;
          let total = 0;
          for (const [bucketSec, fleetKw] of fleetCapBuckets) {
            // getActiveCap(bucketSec, ...) — bucketSec is already run-relative (REVIEWS HIGH #5)
            const activeCap = getActiveCap(bucketSec, siteLimitSchedule, siteCapKw);
            // CR-05: pre-schedule bucket — excluded from both sides (numerator and denominator).
            if (activeCap === undefined) continue;
            total++;
            if (fleetKw <= activeCap * 1.05) {
              compliant++;
            } else {
              // Phase 32: additive breach tracking inside existing loop
              capBreachCount++;
              const breachDelta = fleetKw - activeCap;
              if (breachDelta > capLargestBreachKw) {
                capLargestBreachKw = breachDelta;
                capLargestBreachTs = bucketSec;
              }
            }
          }
          if (total > 0) {
            const pct = Math.round((compliant / total) * 10000) / 100;
            const fcStatus: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 80 ? 'WARN' : 'FAIL';
            fleetCapCompliance = { pct, status: fcStatus };
          }
          // If total === 0 (all buckets were pre-schedule), fleetCapCompliance stays { pct: undefined, status: null }
        }
      }

      // -----------------------------------------------------------------------
      // Site cap compliance (envelope-based, Opti-VGI)
      // -----------------------------------------------------------------------
      let siteCapCompliance: { pct: number | undefined; status: CategoryStatus | null } = { pct: undefined, status: null };

      if (windows.length === 0 && siteCapTotalSamples > 0) {
        // Sort envelope histories
        for (const hist of envelopeHistory.values()) {
          hist.sort((a, b) => a.ts - b.ts);
        }
        const pct = Math.round((siteCapCompliantSamples / siteCapTotalSamples) * 10000) / 100;
        const scStatus: CategoryStatus = pct >= 95 ? 'PASS' : pct >= 90 ? 'WARN' : 'FAIL';
        siteCapCompliance = { pct, status: scStatus };
      }

      // -----------------------------------------------------------------------
      // Assemble result
      // -----------------------------------------------------------------------
      const statuses: CategoryStatus[] = [];
      const curtailmentScenario = windows.length === 0 && siteCapCompliance.status !== null;
      if (availability.status && !curtailmentScenario) statuses.push(availability.status);
      if (bidFulfillment.status) statuses.push(bidFulfillment.status);
      if (sustainedDelivery.status) statuses.push(sustainedDelivery.status);
      if (rebound.status) statuses.push(rebound.status);
      if (peakReduction.status) statuses.push(peakReduction.status);
      if (siteCapCompliance.status) statuses.push(siteCapCompliance.status);
      if (fleetCapCompliance.status) statuses.push(fleetCapCompliance.status);

      if (statuses.length === 0) return { status: 'n/a' };

      const overall = worstStatus(statuses);
      const result: FleetPerformanceResult = { status: overall };

      if (availability.pct !== undefined) result.fleet_availability_pct = availability.pct;
      if (bidFulfillment.pct !== undefined) result.bid_fulfillment_pct = bidFulfillment.pct;
      if (siteCapCompliance.pct !== undefined) result.site_cap_compliance_pct = siteCapCompliance.pct;
      if (sustainedDelivery.pct !== undefined) result.sustained_delivery_pct = sustainedDelivery.pct;
      if (rebound.severityPct !== undefined) result.rebound_severity_pct = rebound.severityPct;
      if (peakReduction.pct !== undefined) result.peak_load_reduction_pct = peakReduction.pct;
      if (fleetCapCompliance.pct !== undefined) result.fleet_cap_compliance_pct = fleetCapCompliance.pct;
      if (siteCapKw !== undefined) result.site_cap_kw_threshold = siteCapKw;

      // Phase 32: SCORE-06 bid fulfillment diagnostics
      if (bidWindowCount > 0) {
        result.bid_total_windows = bidWindowCount;
        result.bid_mean_error_pct = Math.round((bidErrorSum / bidWindowCount) * 1000) / 1000;
        result.bid_worst_interval_error_pct = Math.round(bidWorstError * 1000) / 1000;
        if (bidWorstTs >= 0) result.bid_worst_interval_timestamp = bidWorstTs;
      }

      // Phase 32: SCORE-06 sustained delivery direction split
      const sustainedTotal = sustainedWindowsCompliant + sustainedWindowsAbove + sustainedWindowsBelow;
      if (sustainedTotal > 0) {
        result.sustained_total_windows = sustainedTotal;
        result.sustained_windows_compliant = sustainedWindowsCompliant;
        result.sustained_windows_above = sustainedWindowsAbove;
        result.sustained_windows_below = sustainedWindowsBelow;
      }

      // Phase 32: SCORE-06 fleet cap breach diagnostics
      if (capBreachCount > 0) {
        result.cap_breach_count = capBreachCount;
        result.cap_largest_breach_kw = Math.round(capLargestBreachKw * 1000) / 1000;
        if (capLargestBreachTs >= 0) result.cap_largest_breach_timestamp = capLargestBreachTs;
      }

      // Phase 32: SCORE-06 rebound diagnostics
      if (reboundMaxPostKw !== undefined) {
        result.max_rebound_kw = Math.round(reboundMaxPostKw * 1000) / 1000;
      }
      if (reboundVcnSet.size > 0) {
        result.rebound_affected_vcns = reboundVcnSet.size;
      }

      // Phase 32: SCORE-06 fleet availability averages
      if (availSnapshotCount > 0) {
        result.avg_vcns_enrolled = Math.round((availEnrolledSum / availSnapshotCount) * 1000) / 1000;
        result.avg_vcns_delivering = Math.round((availDeliveringSum / availSnapshotCount) * 1000) / 1000;
      }

      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export function computeFleetPerformance(
  events: TelemetryEvent[],
  scenario?: unknown,
  siteCapKw?: number,
  siteLimitSchedule?: SiteLimitSchedule,
): FleetPerformanceResult {
  if (events.length === 0) return { status: 'n/a' };

  const powerSamples = extractPowerSamples(events);
  // F001: rebase run-relative scenario offsets onto the absolute logical_s the
  // samples use. Without this every window boundary is ~1.78e9 seconds too early,
  // so windows silently span the whole run and rebound never finds a baseline.
  const runStartLogicalS =
    events.find((e) => e.event_type === 'runtime.run_started')?.ts.logical_s ?? 0;
  const windows = extractSetpointWindows(scenario, runStartLogicalS);

  const availability = computeFleetAvailability(events, scenario);
  const bidFulfillment = computeBidFulfillment(powerSamples, windows);
  const sustainedDelivery = computeSustainedDelivery(powerSamples, windows);
  const rebound = computeRebound(powerSamples, scenario, runStartLogicalS);
  const peakReduction = computePeakLoadReduction(powerSamples, scenario);

  // For Opti-VGI curtailment scenarios (no explicit setpoint windows), derive
  // bid fulfillment from per-VCN site cap compliance via envelope_received events.
  const siteCapCompliance =
    windows.length === 0
      ? computeSiteCapCompliance(events, powerSamples)
      : { pct: undefined, status: null as CategoryStatus | null };

  // Fleet-level site cap check — present when siteCapKw is explicitly provided
  // at run time OR when a siteLimitSchedule is provided (D-06: per-second cap lookup).
  const hasCapSource = siteCapKw !== undefined || (siteLimitSchedule && siteLimitSchedule.length > 0);
  const fleetCapCompliance = hasCapSource
    ? computeFleetCapComplianceWithSchedule(powerSamples, siteCapKw, siteLimitSchedule)
    : { pct: undefined, status: null as CategoryStatus | null };

  // Collect all statuses that are defined.
  // In curtailment scenarios (no setpoint windows, site_cap_compliance present),
  // fleet_availability is informational only — the curtailment compliance verdict
  // drives the category. This prevents a CSMS's StartTransaction throughput
  // limits (an infrastructure ceiling, not a CSMS correctness issue) from
  // masking a clean curtailment signal.
  const statuses: CategoryStatus[] = [];
  const curtailmentScenario = windows.length === 0 && siteCapCompliance.status !== null;
  if (availability.status && !curtailmentScenario) statuses.push(availability.status);
  if (bidFulfillment.status) statuses.push(bidFulfillment.status);
  if (sustainedDelivery.status) statuses.push(sustainedDelivery.status);
  if (rebound.status) statuses.push(rebound.status);
  if (peakReduction.status) statuses.push(peakReduction.status);
  if (siteCapCompliance.status) statuses.push(siteCapCompliance.status);
  if (fleetCapCompliance.status) statuses.push(fleetCapCompliance.status);

  if (statuses.length === 0) return { status: 'n/a' };

  const overall = worstStatus(statuses);

  const result: FleetPerformanceResult = { status: overall };
  if (availability.pct !== undefined) result.fleet_availability_pct = availability.pct;
  if (bidFulfillment.pct !== undefined) result.bid_fulfillment_pct = bidFulfillment.pct;
  if (siteCapCompliance.pct !== undefined) result.site_cap_compliance_pct = siteCapCompliance.pct;
  if (sustainedDelivery.pct !== undefined)
    result.sustained_delivery_pct = sustainedDelivery.pct;
  if (rebound.severityPct !== undefined) result.rebound_severity_pct = rebound.severityPct;
  if (peakReduction.pct !== undefined) result.peak_load_reduction_pct = peakReduction.pct;
  if (fleetCapCompliance.pct !== undefined)
    result.fleet_cap_compliance_pct = fleetCapCompliance.pct;
  if (siteCapKw !== undefined) result.site_cap_kw_threshold = siteCapKw;

  // -------------------------------------------------------------------------
  // Phase 32: SCORE-06 diagnostic fields — computed inline for sync path
  // -------------------------------------------------------------------------

  // Bid fulfillment + sustained delivery window-level diagnostics
  if (windows.length > 0) {
    let bidWindowCount = 0;
    let bidErrorSum = 0;
    let bidWorstError = 0;
    let bidWorstTs = -1;
    let sustainedWindowsCompliant = 0;
    let sustainedWindowsAbove = 0;
    let sustainedWindowsBelow = 0;

    for (const w of windows) {
      const inWindow = samplesInWindow(powerSamples, w.tStartS, w.tEndS);
      if (inWindow.length === 0) continue;

      const vcnCount = countDistinctVcns(inWindow);
      const byTs = fleetPowerByTs(inWindow);
      const avgFleet = [...byTs.values()].reduce((a, b) => a + b, 0) / byTs.size;
      const targetFleetKw = w.targetKw * vcnCount;

      if (targetFleetKw > 0) {
        const signedErrorPct = (avgFleet - targetFleetKw) / targetFleetKw * 100;
        bidErrorSum += signedErrorPct;
        bidWindowCount++;
        if (Math.abs(signedErrorPct) > Math.abs(bidWorstError)) {
          bidWorstError = signedErrorPct;
          bidWorstTs = w.tStartS;
        }
      }

      // Sustained delivery direction split
      const complianceFloor = targetFleetKw * (1 - w.complianceThresholdPct / 100);
      const upperBand = targetFleetKw * (1 + w.complianceThresholdPct / 100);
      if (avgFleet > upperBand) {
        sustainedWindowsAbove++;
      } else if (avgFleet < complianceFloor) {
        sustainedWindowsBelow++;
      } else {
        sustainedWindowsCompliant++;
      }
    }

    if (bidWindowCount > 0) {
      result.bid_total_windows = bidWindowCount;
      result.bid_mean_error_pct = Math.round((bidErrorSum / bidWindowCount) * 1000) / 1000;
      result.bid_worst_interval_error_pct = Math.round(bidWorstError * 1000) / 1000;
      if (bidWorstTs >= 0) result.bid_worst_interval_timestamp = bidWorstTs;
    }

    const sustainedTotal = sustainedWindowsCompliant + sustainedWindowsAbove + sustainedWindowsBelow;
    if (sustainedTotal > 0) {
      result.sustained_total_windows = sustainedTotal;
      result.sustained_windows_compliant = sustainedWindowsCompliant;
      result.sustained_windows_above = sustainedWindowsAbove;
      result.sustained_windows_below = sustainedWindowsBelow;
    }
  }

  // Fleet cap breach diagnostics
  if (hasCapSource) {
    const syncByTs = fleetPowerByTs(powerSamples);
    let capBreachCount = 0;
    let capLargestBreachKw = 0;
    let capLargestBreachTs = -1;
    for (const [logicalS, fleetKw] of syncByTs) {
      const bucketSec = Math.floor(logicalS);
      const activeCap = getActiveCap(bucketSec, siteLimitSchedule, siteCapKw);
      if (activeCap !== undefined && fleetKw > activeCap * 1.05) {
        capBreachCount++;
        const breachDelta = fleetKw - activeCap;
        if (breachDelta > capLargestBreachKw) {
          capLargestBreachKw = breachDelta;
          capLargestBreachTs = bucketSec;
        }
      }
    }
    if (capBreachCount > 0) {
      result.cap_breach_count = capBreachCount;
      result.cap_largest_breach_kw = Math.round(capLargestBreachKw * 1000) / 1000;
      if (capLargestBreachTs >= 0) result.cap_largest_breach_timestamp = capLargestBreachTs;
    }
  }

  // Rebound diagnostics
  if (rebound.severityPct !== undefined) {
    const releaseTs = findReleaseTime(scenario, runStartLogicalS);
    if (releaseTs !== null) {
      const recoveryWindow = 300;
      const reboundByTs = fleetPowerByTs(powerSamples);
      const postSamples = [...reboundByTs.entries()]
        .filter(([ts]) => ts >= releaseTs && ts <= releaseTs + recoveryWindow)
        .map(([, kw]) => kw);
      if (postSamples.length > 0) {
        result.max_rebound_kw = Math.round(Math.max(...postSamples) * 1000) / 1000;
      }
      // Distinct VCNs with power events in recovery window
      const reboundVcns = new Set<string>();
      for (const s of powerSamples) {
        if (s.logicalS >= releaseTs && s.logicalS <= releaseTs + recoveryWindow && s.vcnId != null) {
          reboundVcns.add(s.vcnId);
        }
      }
      if (reboundVcns.size > 0) result.rebound_affected_vcns = reboundVcns.size;
    }
  }

  // Fleet availability averages from availability_snapshot events
  {
    let enrolledSum = 0;
    let deliveringSum = 0;
    let snapshotCount = 0;
    for (const e of events) {
      if (e.event_type !== 'fleet.availability_snapshot') continue;
      // Sync path — same correction as the streaming accumulator (F012).
      const enrolled = (e.payload.enrolled_vcns ?? e.payload.vcns_enrolled) as number | undefined;
      const delivering = (e.payload.active_vcns ?? e.payload.vcns_delivering) as number | undefined;
      if (typeof enrolled === 'number' && typeof delivering === 'number') {
        enrolledSum += enrolled;
        deliveringSum += delivering;
        snapshotCount++;
      }
    }
    if (snapshotCount > 0) {
      result.avg_vcns_enrolled = Math.round((enrolledSum / snapshotCount) * 1000) / 1000;
      result.avg_vcns_delivering = Math.round((deliveringSum / snapshotCount) * 1000) / 1000;
    }
  }

  return result;
}
