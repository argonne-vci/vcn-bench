// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useRunHistory — bounded run-history buffer backing the Live Dashboard
 * timeline strip (Plan 49-08 Task 3): the fleet-level Limits lane, the
 * observed phase strip, and per-VCN power series for Plan 49-09's focused
 * view. Ingests `fleet_snapshot`/`ocpp_messages` events already flowing
 * through `live-dashboard.tsx`'s socket effect — no new data source.
 *
 * Memory is bounded regardless of run length: HISTORY_MAX_POINTS caps the
 * fleet-level point series (4 h at the 2 s snapshot cadence), and each VCN's
 * own metered/limit/state series lives in a fixed-size ring (30 min at the
 * same cadence) so a 1000-VCN, multi-hour run never grows without bound.
 */
import React from "react";
import type { FleetSnapshot, OcppMessage } from "@/types/dashboard";
import { messagePayload } from "@/lib/anomalies";
import { LIMIT_CHANGE_MIN_KW, LIMIT_CHANGE_FRACTION } from "@/lib/live-dashboard-model";

/** 4 h at the 2 s fleet_snapshot cadence. */
export const HISTORY_MAX_POINTS = 7200;
/** 30 min at the 2 s fleet_snapshot cadence. */
export const VCN_RING_SIZE = 900;
/** Above this many ring samples, the "All VCNs" overlay thins every line by the same index set (uniform 2x) to bound dataset size at large fleet sizes. */
export const ALL_VCNS_MAX_POINTS = 450;
/** Granularity of the raw SetChargingProfile tally — independent of display bucket width. */
export const BASE_BUCKET_S = 10;
/** Upper bound on the number of buckets the Limits lane ever renders. */
export const MAX_DISPLAY_BUCKETS = 60;

export interface HistoryPoint {
  tS: number;
  limitKw: number;
  /** null before this snapshot's first real MeterValues — never the live, unmetered physics value. */
  meteredKw: number | null;
  phase: string;
  /** VCNs not yet `active`/`finishing`/`error`/`offline` at this point. */
  enrollingCount: number;
}

export interface PhaseSegment {
  phase: string | null;
  startS: number;
  endS: number;
  reached: boolean;
  /** enrollingCount observed at the end of this segment. */
  enrollingCount: number;
}

export interface LimitChange {
  tS: number;
  fromKw: number;
  toKw: number;
}

export interface DisplayBucket {
  startS: number;
  endS: number;
  scpReq: number;
  scpAccepted: number;
  rejected: boolean;
  limitChanged: boolean;
  reached: boolean;
}

interface BaseBucket {
  scpReq: number;
  scpAccepted: number;
  rejected: boolean;
}

/** VcnStateSlice.state -> numeric ring code (idle/enrolled/active/finishing/offline/error). */
const VCN_STATE_CODES: Record<string, number> = {
  idle: 0,
  enrolled: 1,
  active: 2,
  finishing: 3,
  offline: 4,
  error: 5,
};

interface VcnRing {
  metered: Float32Array;
  limit: Float32Array;
  state: Uint8Array;
  // 1 once a slot has actually been written for this VCN, 0 otherwise —
  // Float32Array's default-zero is indistinguishable from a genuine 0 kW
  // reading, so a VCN that joins mid-run needs this to tell "not yet
  // enrolled" apart from "enrolled and reporting 0 kW" (buildAllVcnsSeries).
  written: Uint8Array;
}

export interface RunHistoryState {
  runId: string | null;
  startMs: number | null;
  points: HistoryPoint[];
  limitChanges: LimitChange[];
  base: Map<number, BaseBucket>;
  rings: {
    times: Float32Array;
    byVcn: Map<string, VcnRing>;
    head: number;
    size: number;
  };
  // True once the fleet has reported real MeterValues at least once this
  // run. Lets a later "no active VCN has metered power" tick (every VCN
  // stopped) report 0 instead of null — a visible fall to zero rather than
  // a gap — while a tick before the fleet's first real reading still
  // reports null (see ingestSnapshot).
  sawMeterDataEver: boolean;
  version: number;
}

function emptyState(): RunHistoryState {
  return {
    runId: null,
    startMs: null,
    points: [],
    limitChanges: [],
    base: new Map(),
    rings: { times: new Float32Array(VCN_RING_SIZE), byVcn: new Map(), head: 0, size: 0 },
    sawMeterDataEver: false,
    version: 0,
  };
}

/**
 * Phase segments observed in `points`, grouping consecutive equal `phase`
 * values. Each reached segment's end is the next segment's start (or the
 * last point's time for the final reached segment). An unreached segment
 * (`phase: null`) is appended from the last point's time to `durationS` only
 * when `durationS` is known and extends past the last observed sample.
 */
export function buildPhaseSegments(
  points: HistoryPoint[],
  durationS: number | null,
): PhaseSegment[] {
  if (points.length === 0) return [];

  const starts: { phase: string; startS: number; startIdx: number }[] = [];
  points.forEach((p, idx) => {
    const last = starts[starts.length - 1];
    if (!last || last.phase !== p.phase) {
      starts.push({ phase: p.phase, startS: p.tS, startIdx: idx });
    }
  });

  const lastIdx = points.length - 1;
  const lastS = points[lastIdx].tS;
  const segments: PhaseSegment[] = starts.map((seg, i) => {
    const endIdx = i + 1 < starts.length ? starts[i + 1].startIdx - 1 : lastIdx;
    return {
      phase: seg.phase,
      startS: seg.startS,
      endS: i + 1 < starts.length ? starts[i + 1].startS : lastS,
      reached: true,
      enrollingCount: points[endIdx].enrollingCount,
    };
  });

  if (durationS != null && durationS > lastS) {
    segments.push({ phase: null, startS: lastS, endS: durationS, reached: false, enrollingCount: 0 });
  }

  return segments;
}

/**
 * Limit-change events across `points` — the same threshold rule as
 * `computeSettledDeviation`'s limit-change detector: a step beyond
 * `max(LIMIT_CHANGE_MIN_KW, LIMIT_CHANGE_FRACTION * previous limit)`.
 */
export function detectLimitChanges(points: HistoryPoint[]): LimitChange[] {
  const changes: LimitChange[] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const delta = Math.abs(curr.limitKw - prev.limitKw);
    const threshold = Math.max(LIMIT_CHANGE_MIN_KW, LIMIT_CHANGE_FRACTION * prev.limitKw);
    if (delta > threshold) {
      changes.push({ tS: curr.tS, fromKw: prev.limitKw, toKw: curr.limitKw });
    }
  }
  return changes;
}

/**
 * The Limits lane's fixed-width buckets for a `spanS`-second timeline.
 * `width` is the smallest multiple of `BASE_BUCKET_S` seconds such that no
 * more than `MAX_DISPLAY_BUCKETS` buckets are needed to cover `spanS`.
 * Buckets whose start has not yet been reached (`startS >= nowS`) are
 * flagged `reached: false` and carry no counts.
 */
export function displayBuckets(
  base: Map<number, BaseBucket>,
  changes: LimitChange[],
  spanS: number,
  nowS: number,
): DisplayBucket[] {
  if (spanS <= 0) return [];

  const width = Math.max(10, Math.ceil(spanS / MAX_DISPLAY_BUCKETS / 10) * 10);
  const count = Math.ceil(spanS / width);
  const baseBucketsPerDisplay = width / BASE_BUCKET_S;

  const buckets: DisplayBucket[] = [];
  for (let i = 0; i < count; i++) {
    const startS = i * width;
    const endS = startS + width;
    const reached = startS < nowS;

    let scpReq = 0;
    let scpAccepted = 0;
    let rejected = false;
    if (reached) {
      const baseStartIdx = Math.floor(startS / BASE_BUCKET_S);
      for (let j = 0; j < baseBucketsPerDisplay; j++) {
        const b = base.get(baseStartIdx + j);
        if (!b) continue;
        scpReq += b.scpReq;
        scpAccepted += b.scpAccepted;
        if (b.rejected) rejected = true;
      }
    }

    const limitChanged = changes.some((c) => c.tS >= startS && c.tS < endS);
    buckets.push({ startS, endS, scpReq, scpAccepted, rejected, limitChanged, reached });
  }
  return buckets;
}

export interface UseRunHistoryResult {
  state: RunHistoryState;
  ingestSnapshot: (snapshot: FleetSnapshot) => void;
  ingestMessages: (messages: OcppMessage[]) => void;
  reset: () => void;
}

export function useRunHistory(): UseRunHistoryResult {
  const ref = React.useRef<RunHistoryState>(emptyState());
  const [version, setVersion] = React.useState(0);
  // A single monotonic counter, independent of `ref.current.version` (which
  // `emptyState()` always resets to 0). Previously `reset()` bumped the React
  // state with a functional updater while ingestSnapshot/ingestMessages set
  // it to `ref.current.version` (restarted at 0 by the same reset) — the
  // first ingestion right after a reset could compute the exact value React
  // already held, and `setVersion` silently no-ops on an unchanged value,
  // freezing the timeline/history-fed UI until a later ingestion happened to
  // land on a different number. Plan 49-10 Task 3's state-matrix test (run_started
  // -> reset -> first fleet_snapshot) was the first test to exercise that
  // exact sequence and caught it (Rule 1).
  const versionCounterRef = React.useRef(0);

  const bump = React.useCallback(() => {
    versionCounterRef.current += 1;
    ref.current.version = versionCounterRef.current;
    setVersion(versionCounterRef.current);
  }, []);

  const reset = React.useCallback(() => {
    ref.current = emptyState();
    bump();
  }, [bump]);

  const ingestSnapshot = React.useCallback((snapshot: FleetSnapshot) => {
    if (ref.current.runId !== snapshot.runId) {
      ref.current = emptyState();
      ref.current.runId = snapshot.runId;
    }
    const st = ref.current;

    if (st.startMs === null) {
      st.startMs = Date.parse(snapshot.timestamp) - snapshot.elapsedSeconds * 1000;
    }

    // Never fall back to totalPowerKw (the live, continuously-updating
    // physics aggregate) — before the fleet's first MeterValues.req this
    // would plot power that was never actually transmitted over OCPP.
    const rawMeteredKw = snapshot.aggregates.totalMeterPowerKw;
    const stateCounts = snapshot.aggregates.stateCounts ?? {};
    const enrollingCount = (stateCounts.idle ?? 0) + (stateCounts.enrolled ?? 0);
    if (rawMeteredKw !== null) st.sawMeterDataEver = true;
    // Once the fleet has reported real power at least once, a later null
    // (no VCN currently active) means every VCN has stopped — report 0 so
    // the fleet line visibly falls, instead of a gap. Before the first real
    // reading, a null stays null (nothing to fall from yet).
    const meteredKw =
      rawMeteredKw !== null
        ? rawMeteredKw
        : st.sawMeterDataEver && (stateCounts.active ?? 0) === 0
          ? 0
          : null;
    st.points.push({
      tS: snapshot.elapsedSeconds,
      limitKw: snapshot.aggregates.totalSetpointKw,
      meteredKw,
      phase: snapshot.currentPhase,
      enrollingCount,
    });
    if (st.points.length > HISTORY_MAX_POINTS) {
      st.points.splice(0, st.points.length - HISTORY_MAX_POINTS);
    }
    st.limitChanges = detectLimitChanges(st.points);

    const head = st.rings.head;
    st.rings.times[head] = snapshot.elapsedSeconds;
    for (const vcn of snapshot.vcns) {
      let ring = st.rings.byVcn.get(vcn.vcnId);
      if (!ring) {
        ring = {
          metered: new Float32Array(VCN_RING_SIZE),
          limit: new Float32Array(VCN_RING_SIZE),
          state: new Uint8Array(VCN_RING_SIZE),
          written: new Uint8Array(VCN_RING_SIZE),
        };
        st.rings.byVcn.set(vcn.vcnId, ring);
      }
      // NaN sentinel for "no real MeterValues yet" — Float32Array can't hold
      // null. Never fall back to vcn.powerKw (the live, unmetered physics
      // ramp state): that value can be far from the per-vehicle envelope
      // while it's still narrowing, and was never actually sent over OCPP.
      ring.metered[head] = vcn.meterPowerKw ?? NaN;
      ring.limit[head] = vcn.setpointKw;
      ring.state[head] = VCN_STATE_CODES[vcn.state] ?? 0;
      ring.written[head] = 1;
    }
    st.rings.head = (head + 1) % VCN_RING_SIZE;
    st.rings.size = Math.min(st.rings.size + 1, VCN_RING_SIZE);

    bump();
  }, [bump]);

  const ingestMessages = React.useCallback((messages: OcppMessage[]) => {
    const st = ref.current;
    if (st.startMs === null || messages.length === 0) return;

    let changed = false;
    for (const msg of messages) {
      if (msg.messageType !== "SetChargingProfile.req" && msg.messageType !== "SetChargingProfile.conf") {
        continue;
      }
      const idx = Math.floor((Date.parse(msg.timestamp) - st.startMs) / 1000 / BASE_BUCKET_S);
      const bucket = st.base.get(idx) ?? { scpReq: 0, scpAccepted: 0, rejected: false };
      if (msg.messageType === "SetChargingProfile.req") {
        bucket.scpReq += 1;
      } else {
        const status = messagePayload(msg).status;
        if (status === "Accepted") bucket.scpAccepted += 1;
        if (status === "Rejected") bucket.rejected = true;
      }
      st.base.set(idx, bucket);
      changed = true;
    }

    if (changed) {
      bump();
    }
  }, [bump]);

  // `version` drives the recompute even though the callback body reads only
  // `ref.current` (mutated in place by ingestSnapshot/ingestMessages) — it is
  // the change signal, not a value the callback consumes directly.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const state = React.useMemo<RunHistoryState>(() => ({ ...ref.current }), [version]);

  return { state, ingestSnapshot, ingestMessages, reset };
}

export interface VcnSeries {
  tS: number[];
  meteredKw: (number | null)[];
  limitKw: number[];
  stateCode: number[];
}

/**
 * A single VCN's metered/limit/state series in time order, read out of its
 * ring buffer (Plan 49-09's focused view).
 *
 * `meteredKw` is `0` for any sample where the VCN was not `active` — same
 * rule as `buildAllVcnsSeries` — so the focused Power chart for this VCN
 * drops to zero the moment it stops instead of holding its last reading.
 */
export function vcnSeries(state: RunHistoryState, vcnId: string): VcnSeries {
  const result: VcnSeries = { tS: [], meteredKw: [], limitKw: [], stateCode: [] };
  const ring = state.rings.byVcn.get(vcnId);
  if (!ring) return result;

  const { size, head } = state.rings;
  const startIdx = size < VCN_RING_SIZE ? 0 : head;
  for (let i = 0; i < size; i++) {
    const idx = (startIdx + i) % VCN_RING_SIZE;
    const stateCode = ring.state[idx];
    const metered = ring.metered[idx];
    result.tS.push(state.rings.times[idx]);
    result.meteredKw.push(
      stateCode !== VCN_STATE_CODES.active ? 0 : Number.isNaN(metered) ? null : metered,
    );
    result.limitKw.push(ring.limit[idx]);
    result.stateCode.push(stateCode);
  }
  return result;
}

export interface AllVcnsPoint {
  tS: number;
  fleetKw: number | null;
  // Per-VCN metered kW, keyed by raw vcnId — never 0 before a VCN's ring has
  // actually been written (see VcnRing.written).
  [vcnId: string]: number | string | null;
}

export interface AllVcnsSeries {
  points: AllVcnsPoint[];
  vcnIds: string[];
}

/**
 * Every VCN's own metered-power series overlaid with the fleet aggregate, for
 * the Live Dashboard's "All VCNs" chart (one line per VCN plus the fleet
 * total on a single time axis). Walks ring indices the same way `vcnSeries`
 * does — every VCN's ring shares the same `rings.times`/`head`/`size` index
 * space, so this is a per-index zip, not per-series time-matching. `fleetKw`
 * is read via a two-pointer walk alongside `state.points` (both monotonic
 * increasing `tS` from the same ingestion call, so O(n) total).
 *
 * Past `ALL_VCNS_MAX_POINTS` ring samples, rows are thinned uniformly (every
 * 2nd sample) — the kept-index set is chosen ONCE and applied to every line,
 * so lines never drift apart on the shared x-axis at large fleet sizes.
 *
 * A VCN's value is `0` for any sample where it was not `active` (idle,
 * enrolled, finishing, offline, error) — matching `broadcaster.ts`'s fleet
 * aggregate, which only sums `active` VCNs. Without this, a VCN that
 * finished or disconnected would keep showing its last metered reading
 * forever, and the visible lines would no longer add up to the fleet line.
 */
export function buildAllVcnsSeries(state: RunHistoryState, vcnIds: string[]): AllVcnsSeries {
  const { size, head, times } = state.rings;
  const startIdx = size < VCN_RING_SIZE ? 0 : head;

  const ringIndices: number[] = [];
  for (let i = 0; i < size; i++) {
    ringIndices.push((startIdx + i) % VCN_RING_SIZE);
  }
  const keptIndices =
    size > ALL_VCNS_MAX_POINTS ? ringIndices.filter((_, i) => i % 2 === 0) : ringIndices;

  const points: AllVcnsPoint[] = [];
  let pointCursor = 0;
  for (const idx of keptIndices) {
    const tS = times[idx];
    while (pointCursor < state.points.length - 1 && state.points[pointCursor].tS < tS) {
      pointCursor++;
    }
    const matched = state.points[pointCursor];
    const fleetKw = matched && matched.tS === tS ? matched.meteredKw : null;

    const row: AllVcnsPoint = { tS, fleetKw };
    for (const vcnId of vcnIds) {
      const ring = state.rings.byVcn.get(vcnId);
      if (!ring || ring.written[idx] === 0) {
        row[vcnId] = null;
        continue;
      }
      if (ring.state[idx] !== VCN_STATE_CODES.active) {
        row[vcnId] = 0;
        continue;
      }
      const metered = ring.metered[idx];
      row[vcnId] = Number.isNaN(metered) ? null : metered;
    }
    points.push(row);
  }

  return { points, vcnIds };
}
