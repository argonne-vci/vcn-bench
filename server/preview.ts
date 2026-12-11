// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Physics preview endpoint — runs EvPhysicsSimulator in batch mode to produce
 * a time-series power curve for a given scenario + EV model config.
 *
 * Caps: max 20 VCNs, max 24h duration, max 500 output points.
 * Simulation stride adapts to scenario duration so memory/CPU stays bounded
 * for long (multi-hour) charging sessions.
 */

import {
  EvPhysicsSimulator,
  type EvModelParams,
} from "../adapters/ocpp16j/ev_physics_simulator.js";
import { isValidNominalVoltage } from "../shared/voltage.js";

export interface PreviewPoint {
  t: number; // time in milliseconds
  kw: number; // aggregate power in kW
}

// Default EV model params for preview (no noise for clean preview curves)
const DEFAULT_PREVIEW_EV_MODEL_PARAMS: EvModelParams = {
  ramp_rate_up_a_per_s: 50,   // amps/s; 12 kW/s at 240 V, 10.4 at 208, 24 at 480
  ramp_rate_down_a_per_s: 50,
  response_latency_s: 0,
  resolution: {
    dead_band_a: { up: 0, down: 0 },
    quantization_step_a: 0,
    noise_std_a: 0,
  },
};

const MAX_VCN_COUNT = 20;
const MAX_DURATION_S = 24 * 3600; // 24 hours — fits realistic overnight charge sessions
const MAX_OUTPUT_POINTS = 500;
/**
 * F028: the third input to this function's cost, and the one that had no cap.
 * Work is O(steps x vcnCount x timeline.length) and the first two were already
 * bounded (2000 x 20), so an uncapped timeline was the whole exposure — the
 * 2 MB body limit allows ~20,000 events. Seeded and builder-authored scenarios
 * run to single-digit event counts, so 2,000 is ~100x real usage while holding
 * the worst case to a few hundred ms.
 */
const MAX_TIMELINE_EVENTS = 2000;
const DELTA_S = 0.1;         // 100ms simulation steps (used for short scenarios)
/**
 * Fallback line voltage, used only when a scenario does not declare one.
 *
 * This is NOT the site voltage. Voltage is a per-run property chosen from the
 * dropdown on the run page and carried as `model.nominal_voltage_v`; see
 * `resolvePreviewVoltage` below. Until 2026-09-15 the preview used this
 * constant unconditionally, so picking 208 V or 480 V changed the run but not
 * the preview curve drawn beside it.
 *
 * Kept at 240 (NA L2 split-phase) to match bridge.ts's own fallback (CR-04).
 */
export const VOLTAGE_V = 240;

/**
 * Line voltage for this preview: the scenario's declared value when it is one
 * the bridge would accept, otherwise the fallback.
 *
 * Deliberately lenient where the bridge is strict. The bridge THROWS on an
 * invalid voltage because a real run must not produce evidence at a voltage
 * nobody chose. A preview is a sketch drawn while the user is still typing, so
 * a half-entered value degrades to the fallback instead of erroring the panel.
 */
export function resolvePreviewVoltage(scenario: unknown): number {
  const model = (scenario as Record<string, unknown> | null | undefined)?.model as
    | Record<string, unknown>
    | undefined;
  const v = model?.nominal_voltage_v;
  return isValidNominalVoltage(v) ? v : VOLTAGE_V;
}

/**
 * Pick a simulation step size that produces no more than ~MAX_OUTPUT_POINTS * 4
 * raw samples — keeps the in-memory point array bounded for long scenarios.
 * Short scenarios stay on the 100 ms step for fidelity.
 */
function chooseDeltaS(totalDurationS: number): number {
  const targetSteps = MAX_OUTPUT_POINTS * 4;
  const minDelta = DELTA_S;
  return Math.max(minDelta, totalDurationS / targetSteps);
}

// ---- Internal helpers ----

interface TimelineEvent {
  type: string;
  at_ms: number;
  /** End offset for span-scoped events (control.setpoint, control.envelope).
   *  Outside [at_ms, end_ms) the event is inactive. Markers omit this. */
  end_ms?: number;
  target?: string | number | number[];
  params?: Record<string, unknown>;
}

/**
 * Returns whether a given VCN index has an active session at timeMs.
 * Session is active after the first session.start targeting this VCN and
 * before the first session.stop targeting it.
 */
function isSessionActiveAtTime(
  timeline: TimelineEvent[],
  targetMask: Uint8Array,
  timeMs: number,
  vcnIndex: number,
  vcnCount: number,
): boolean {
  let started = false;
  let stopped = false;

  for (let e = 0; e < timeline.length; e++) {
    const event = timeline[e];
    if (event.at_ms > timeMs) break;

    // F028: was `resolveTargets(...).includes(vcnIndex)` — a fresh
    // vcnCount-length array allocated on every event, for every VCN, on every
    // step. See buildTargetMask.
    if (targetMask[e * vcnCount + vcnIndex] === 0) continue;

    if (event.type === "session.start") {
      started = true;
      stopped = false; // reset stop if we get another start
    } else if (event.type === "session.stop") {
      stopped = true;
    }
  }

  return started && !stopped;
}

/**
 * Returns the active setpoint kW for a VCN at timeMs.
 *
 * A setpoint event with `end_ms` is span-scoped: active only during
 * [at_ms, end_ms). A setpoint without `end_ms` is sticky and holds until
 * the next setpoint or session.stop. The most recent applicable event wins,
 * so overlapping setpoints fall back to the latest-started one.
 */
function getSetpointAtTime(
  timeline: TimelineEvent[],
  targetMask: Uint8Array,
  timeMs: number,
  vcnIndex: number,
  vcnCount: number,
): number {
  let activeKw = 0;
  let activeStartedAt = -Infinity;
  let stickyKw = 0;
  let stickyStartedAt = -Infinity;

  for (let e = 0; e < timeline.length; e++) {
    const event = timeline[e];
    if (event.at_ms > timeMs) break;
    if (event.type !== "control.setpoint") continue;

    if (targetMask[e * vcnCount + vcnIndex] === 0) continue;

    const kw = (event.params?.setpoint_kw as number | undefined)
      ?? (event.params?.kw as number | undefined)
      ?? 0;

    if (event.end_ms !== undefined) {
      // Span-scoped: active only inside [at_ms, end_ms)
      if (timeMs < event.end_ms && event.at_ms >= activeStartedAt) {
        activeKw = kw;
        activeStartedAt = event.at_ms;
      }
    } else {
      // Sticky: hold until superseded
      if (event.at_ms >= stickyStartedAt) {
        stickyKw = kw;
        stickyStartedAt = event.at_ms;
      }
    }
  }

  // A span-scoped setpoint active right now wins; otherwise fall back to the
  // last sticky one. (Two span-scoped overlapping → most-recently-started.)
  return activeStartedAt > -Infinity ? activeKw : stickyKw;
}

/**
 * Resolve target spec to array of VCN indices (0-based).
 */
function resolveTargets(
  target: string | number | number[] | undefined,
  vcnCount: number,
): number[] {
  if (target === "all" || target === undefined) {
    return Array.from({ length: vcnCount }, (_, i) => i);
  }
  if (typeof target === "number") {
    return [target];
  }
  if (Array.isArray(target)) {
    return target as number[];
  }
  return Array.from({ length: vcnCount }, (_, i) => i);
}

/**
 * Flatten `resolveTargets` over the whole timeline, once (F028).
 *
 * `mask[e * vcnCount + i] === 1` iff event `e` targets VCN `i`. Built by
 * calling `resolveTargets` itself, so the membership rules cannot drift from
 * the definition above — this is a hoist, not a reimplementation.
 *
 * Out-of-range indices from an explicit array target (e.g. `[3, 99]` on a
 * 4-VCN fleet) are dropped here, exactly as `.includes(vcnIndex)` dropped them
 * before, since `vcnIndex` never leaves `[0, vcnCount)`.
 *
 * Cost is O(events x vcnCount) once — at the 2,000-event cap and 20 VCNs that
 * is a 40 KB `Uint8Array` and 40,000 writes, against the ~1.6 billion array
 * allocations it replaces.
 */
function buildTargetMask(timeline: TimelineEvent[], vcnCount: number): Uint8Array {
  const mask = new Uint8Array(timeline.length * vcnCount);
  for (let e = 0; e < timeline.length; e++) {
    const base = e * vcnCount;
    for (const i of resolveTargets(timeline[e].target, vcnCount)) {
      if (i >= 0 && i < vcnCount) mask[base + i] = 1;
    }
  }
  return mask;
}

/**
 * Downsample an array of points to at most maxPoints using simple stride.
 * Keeps the first and last point.
 */
function downsample(points: PreviewPoint[], maxPoints: number): PreviewPoint[] {
  if (points.length <= maxPoints) return points;
  const stride = Math.ceil(points.length / maxPoints);
  const result: PreviewPoint[] = [];
  for (let i = 0; i < points.length; i += stride) {
    result.push(points[i]);
  }
  // Ensure last point is included
  const last = points[points.length - 1];
  if (result[result.length - 1] !== last) {
    result.push(last);
  }
  return result;
}

// ---- Public API ----

/**
 * Run a batch physics preview for a scenario.
 *
 * @param scenario - Parsed scenario object (from YAML)
 * @param evModelConfig - EV model configuration (optional, uses defaults if omitted)
 * @returns Array of time-series points { t: ms, kw: aggregate kW }
 * @throws Error if vcnCount > 20 or duration > 24h
 */
export function runPreview(scenario: unknown, _evModelConfig: unknown): PreviewPoint[] {
  const s = scenario as Record<string, unknown>;

  // Parse VCN count
  const vcnCohort = s.vcn_cohort as Record<string, unknown> | undefined;
  const vcnCount = (vcnCohort?.count as number | undefined) ?? 1;

  // Parse timeline — normalize from client format (action/offset_ms) to
  // internal format (type/at_ms), and strip "control." prefix from session actions
  const rawTimeline = s.timeline as Record<string, unknown>[] | undefined;

  // Empty timeline → empty output
  if (!rawTimeline || rawTimeline.length === 0) {
    return [];
  }

  // F028: reject before mapping, so an oversized body is never walked at all.
  if (rawTimeline.length > MAX_TIMELINE_EVENTS) {
    throw new Error(
      `Preview supports at most ${MAX_TIMELINE_EVENTS} timeline events (got ${rawTimeline.length}). Reduce the number of blocks.`,
    );
  }

  const timeline: TimelineEvent[] = rawTimeline.map((e) => {
    const actionOrType = (e.type ?? e.action) as string;
    const atMs = (e.at_ms ?? e.offset_ms) as number;
    const endMs = (e.end_ms ?? undefined) as number | undefined;
    // Normalize "control.session.start" → "session.start",
    // "control.session.stop" → "session.stop", keep "control.setpoint" as-is
    const normalizedType = actionOrType.replace(/^control\.session\./, "session.");
    return {
      type: normalizedType,
      at_ms: atMs,
      end_ms: endMs,
      target: e.target as string | number | number[] | undefined,
      params: e.params as Record<string, unknown> | undefined,
    };
  });

  // Sort timeline by at_ms
  timeline.sort((a, b) => a.at_ms - b.at_ms);

  // Determine total duration from last timeline event (max of at_ms / end_ms)
  const lastEventMs = timeline.reduce(
    (m, ev) => Math.max(m, ev.end_ms ?? ev.at_ms),
    0,
  );
  const totalDurationS = lastEventMs / 1000;

  // Validation caps
  if (vcnCount > MAX_VCN_COUNT) {
    throw new Error(
      `Preview supports at most ${MAX_VCN_COUNT} VCNs (got ${vcnCount}). Reduce vcn_cohort.count.`,
    );
  }
  if (totalDurationS > MAX_DURATION_S) {
    throw new Error(
      `Preview supports at most ${MAX_DURATION_S}s duration (got ${Math.round(totalDurationS)}s). Reduce scenario duration.`,
    );
  }

  // Resolve target membership once, after the vcnCount cap is known to hold
  // and the timeline is sorted (mask indices are positional) — F028.
  const targetMask = buildTargetMask(timeline, vcnCount);

  // Resolve EV model params (per-VCN overrides not yet supported in preview)
  const evParams: EvModelParams = DEFAULT_PREVIEW_EV_MODEL_PARAMS;

  // Voltage comes from the scenario, not a constant — the run page lets the
  // user pick it, and the preview has to draw the curve they asked for.
  const voltageV = resolvePreviewVoltage(scenario);

  // Create one simulator per VCN
  const simulators: EvPhysicsSimulator[] = Array.from(
    { length: vcnCount },
    (_, i) => new EvPhysicsSimulator(evParams, voltageV, i + 1),
  );

  // Adaptive step size keeps total samples bounded for multi-hour scenarios.
  const deltaS = chooseDeltaS(totalDurationS);
  // Emit one point per simulated step (downsample later); the loop produces
  // at most MAX_OUTPUT_POINTS * 4 samples by construction.
  const points: PreviewPoint[] = [];
  const totalSteps = Math.round(totalDurationS / deltaS);

  for (let step = 0; step <= totalSteps; step++) {
    const logicalS = step * deltaS;
    const timeMs = Math.round(logicalS * 1000);

    let totalKw = 0;
    for (let i = 0; i < vcnCount; i++) {
      const active = isSessionActiveAtTime(timeline, targetMask, timeMs, i, vcnCount);
      const targetKw = active
        ? getSetpointAtTime(timeline, targetMask, timeMs, i, vcnCount)
        : 0;

      simulators[i].update(logicalS, deltaS, active ? targetKw : 0);

      if (active) {
        totalKw += simulators[i].currentPowerKw;
      }
    }

    points.push({ t: timeMs, kw: Math.round(totalKw * 100) / 100 });
  }

  return downsample(points, MAX_OUTPUT_POINTS);
}
