// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Pure helpers backing the Live Dashboard idle state (Plan 49-02), reused by
 * Plans 49-08 (live fleet view) and 49-09 (done-state summary). No React, no
 * fetch — every function here takes already-fetched data and returns a value
 * or a display string.
 */
import { yamlToBuilderState } from "./scenarioBuilder.js";

/** Live Dashboard v5.dc.html:238 — exclude this many seconds after every limit change. */
export const SETTLE_WINDOW_S = 30;

/** Live Dashboard v5.dc.html:238 — "above the limit" means more than 2% over it. */
export const ABOVE_LIMIT_FRACTION = 0.02;

/** Live Dashboard v5.dc.html:148 — minimum absolute kW delta counted as a limit change. */
export const LIMIT_CHANGE_MIN_KW = 0.5;

/** Live Dashboard v5.dc.html:148 — minimum relative delta (of the prior limit) counted as a limit change. */
export const LIMIT_CHANGE_FRACTION = 0.01;

export interface SettledSample {
  /** Elapsed seconds since the run's first sample. */
  tS: number;
  limitKw: number;
  meteredKw: number | null;
}

export interface SettledDeviationResult {
  peakDeviationKw: number | null;
  peakAtS: number | null;
  timeAboveS: number;
  energyKwh: number;
}

/** Median of a non-empty array of positive numbers; 0 for an empty input. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Peak deviation, time-above-limit and delivered energy over a settled
 * sample series — one linear pass plus a single median computation (never
 * quadratic: Plan 49-08 feeds this up to ~7,200 live samples).
 *
 * A limit change is detected at sample i when the limit moved by more than
 * `max(LIMIT_CHANGE_MIN_KW, LIMIT_CHANGE_FRACTION * previous limit)`. Every
 * sample within `SETTLE_WINDOW_S` seconds of the most recent change at or
 * before it is excluded from the peak-deviation and time-above-limit
 * computations (but NOT from the energy integral, which always counts every
 * non-null-metered sample). A sample with `limitKw <= 0` or `meteredKw ===
 * null` never counts toward peak/time-above either.
 */
export function computeSettledDeviation(samples: SettledSample[]): SettledDeviationResult {
  if (samples.length === 0) {
    return { peakDeviationKw: null, peakAtS: null, timeAboveS: 0, energyKwh: 0 };
  }

  const positiveDts: number[] = [];
  const dts: number[] = new Array(samples.length);
  for (let i = 0; i < samples.length - 1; i++) {
    const dt = samples[i + 1].tS - samples[i].tS;
    dts[i] = dt;
    if (dt > 0) positiveDts.push(dt);
  }
  dts[samples.length - 1] = samples.length > 1 ? median(positiveDts) : 0;

  let lastChangeAtS: number | null = null;
  let peakDeviationKw: number | null = null;
  let peakAtS: number | null = null;
  let timeAboveS = 0;
  let energyKwh = 0;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    const dt = dts[i];

    if (i > 0) {
      const prev = samples[i - 1];
      const delta = Math.abs(sample.limitKw - prev.limitKw);
      const threshold = Math.max(LIMIT_CHANGE_MIN_KW, LIMIT_CHANGE_FRACTION * prev.limitKw);
      if (delta > threshold) {
        lastChangeAtS = sample.tS;
      }
    }

    if (sample.meteredKw !== null) {
      energyKwh += (sample.meteredKw * dt) / 3600;
    }

    const isSettling = lastChangeAtS !== null && sample.tS < lastChangeAtS + SETTLE_WINDOW_S;
    const eligible = sample.limitKw > 0 && sample.meteredKw !== null && !isSettling;
    if (!eligible) continue;

    const deviation = sample.meteredKw! - sample.limitKw;
    if (peakDeviationKw === null || deviation > peakDeviationKw) {
      peakDeviationKw = deviation;
      peakAtS = sample.tS;
    }

    if (sample.meteredKw! > sample.limitKw * (1 + ABOVE_LIMIT_FRACTION)) {
      timeAboveS += dt;
    }
  }

  return { peakDeviationKw, peakAtS, timeAboveS, energyKwh };
}

/**
 * "today at HH:MM" / "yesterday at HH:MM" / "on Mon D at HH:MM" per the Live
 * Dashboard idle subline (UI-SPEC Copywriting Contract). HH:MM is 24-hour,
 * zero-padded, local time. The day comparison is calendar-day, local time —
 * not a 24h-rolling window.
 */
export function formatFinishedAt(date: Date, now: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const time = `${hh}:${mm}`;

  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);

  if (dayDiff === 0) return `today at ${time}`;
  if (dayDiff === 1) return `yesterday at ${time}`;
  const monthDay = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `on ${monthDay} at ${time}`;
}

/** "m:ss" (e.g. 134 -> "2:14") — Live Dashboard v5.dc.html's `mmss` helper, transcribed. */
export function formatMmSs(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export type DashboardMode = "idle" | "connecting" | "live" | "done";

/**
 * The Live Dashboard is in exactly one of idle / connecting / live / done at
 * a time. `ended` wins over a stale `snapshot` — once a run_ended event has
 * landed, the dashboard stays in the done state showing the last snapshot
 * until Dismiss, even though `snapshot` itself is not cleared until then.
 */
export function deriveDashboardMode(input: {
  isRunActive: boolean;
  snapshot: unknown | null;
  ended: unknown | null;
}): DashboardMode {
  if (input.ended !== null) return "done";
  if (input.snapshot !== null) return "live";
  if (input.isRunActive) return "connecting";
  return "idle";
}

export type DoneVariant = "finished" | "cancelled" | "failed";

/** Maps a run's terminal status to the done-state header/banner variant. */
export function doneVariant(status: string): DoneVariant {
  if (status === "cancelled") return "cancelled";
  if (status === "failed") return "failed";
  return "finished";
}

/**
 * Scenario duration in seconds for the RunHeader "Elapsed X of Y" display —
 * the YAML's explicit `time.duration_ms` when set, else the latest block's
 * span end. `null` when the YAML can't be parsed or has no blocks and no
 * explicit duration (an unbounded/legacy scenario).
 */
export function scenarioDurationS(yamlContent: string): number | null {
  try {
    const s = yamlToBuilderState(yamlContent);
    if (s.durationMs != null) return s.durationMs / 1000;
    if (s.blocks.length === 0) return null;
    const maxEndMs = s.blocks.reduce((max, b) => Math.max(max, b.span.end), 0);
    return maxEndMs / 1000;
  } catch {
    return null;
  }
}

export interface DerivedRunProps {
  vcnCount: number;
  csmsUrl: string;
  seed: number | null;
  sampleIntervalMs: number;
  siteCapKw: number | null;
}

/**
 * The run-launch properties `RunFromBuilderModal` needs, derived from a
 * scenario's YAML — the same derivation `ScenarioCard.tsx` already performs
 * (and the same fallback on a parse failure). Duplicated here rather than
 * imported from `ScenarioCard.tsx` because that file is Phase 50's screen,
 * not this phase's to touch.
 */
export function deriveRunProps(yamlContent: string): DerivedRunProps {
  try {
    const s = yamlToBuilderState(yamlContent);
    return {
      vcnCount: s.vcnCount,
      csmsUrl: s.csmsUrl,
      seed: s.seed,
      sampleIntervalMs: s.sampleIntervalMs,
      siteCapKw: s.siteCapKw,
    };
  } catch {
    return { vcnCount: 1, csmsUrl: "ws://localhost:9000", seed: null, sampleIntervalMs: 1000, siteCapKw: null };
  }
}
