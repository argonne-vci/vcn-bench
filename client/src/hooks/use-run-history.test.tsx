// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  buildPhaseSegments,
  detectLimitChanges,
  displayBuckets,
  useRunHistory,
  vcnSeries,
  buildAllVcnsSeries,
  HISTORY_MAX_POINTS,
  VCN_RING_SIZE,
  BASE_BUCKET_S,
  ALL_VCNS_MAX_POINTS,
  type HistoryPoint,
} from "./use-run-history";
import type { FleetSnapshot, OcppMessage } from "@/types/dashboard";

function point(tS: number, phase: string, overrides: Partial<HistoryPoint> = {}): HistoryPoint {
  return { tS, limitKw: 100, meteredKw: 100, phase, enrollingCount: 0, ...overrides };
}

describe("buildPhaseSegments", () => {
  it("groups consecutive equal phases and appends an unreached tail when durationS extends past the last point", () => {
    const points = [
      point(0, "enrolling"),
      point(30, "enrolling"),
      point(60, "executing"),
      point(100, "executing"),
      point(200, "executing"),
    ];

    expect(buildPhaseSegments(points, 300)).toEqual([
      { phase: "enrolling", startS: 0, endS: 60, reached: true, enrollingCount: 0 },
      { phase: "executing", startS: 60, endS: 200, reached: true, enrollingCount: 0 },
      { phase: null, startS: 200, endS: 300, reached: false, enrollingCount: 0 },
    ]);
  });

  it("omits the unreached tail when durationS is null", () => {
    const points = [point(0, "enrolling"), point(60, "executing"), point(200, "executing")];

    expect(buildPhaseSegments(points, null)).toEqual([
      { phase: "enrolling", startS: 0, endS: 60, reached: true, enrollingCount: 0 },
      { phase: "executing", startS: 60, endS: 200, reached: true, enrollingCount: 0 },
    ]);
  });

  it("returns an empty array for no points", () => {
    expect(buildPhaseSegments([], 300)).toEqual([]);
  });

  it("tracks enrollingCount per segment instead of the fleet's fixed total", () => {
    const points = [
      point(0, "enrolling", { enrollingCount: 6 }),
      point(30, "enrolling", { enrollingCount: 4 }), // 2 VCNs finished enrolling
      point(60, "executing", { enrollingCount: 0 }),
      point(100, "executing", { enrollingCount: 0 }),
    ];

    expect(buildPhaseSegments(points, null)).toEqual([
      { phase: "enrolling", startS: 0, endS: 60, reached: true, enrollingCount: 4 },
      { phase: "executing", startS: 60, endS: 100, reached: true, enrollingCount: 0 },
    ]);
  });
});

describe("detectLimitChanges", () => {
  it("flags a step beyond max(0.5 kW, 1%) and ignores a sub-threshold drift", () => {
    const points = [
      point(0, "executing", { limitKw: 100 }),
      point(10, "executing", { limitKw: 50 }), // 100 -> 50: flagged
      point(20, "executing", { limitKw: 50.4 }), // 50 -> 50.4: ignored (< 1%)
      point(30, "executing", { limitKw: 100.4 }), // 50.4 -> 100.4: flagged
    ];

    const changes = detectLimitChanges(points);
    expect(changes).toEqual([
      { tS: 10, fromKw: 100, toKw: 50 },
      { tS: 30, fromKw: 50.4, toKw: 100.4 },
    ]);
  });

  it("ignores a 100 -> 100.4 step (below the 1 kW / 1% threshold)", () => {
    const points = [point(0, "executing", { limitKw: 100 }), point(10, "executing", { limitKw: 100.4 })];
    expect(detectLimitChanges(points)).toEqual([]);
  });
});

describe("displayBuckets", () => {
  it("uses 10 s buckets (30 of them) for a 300 s span", () => {
    const buckets = displayBuckets(new Map(), [], 300, 300);
    expect(buckets.length).toBe(30);
    expect(buckets[0].endS - buckets[0].startS).toBe(10);
  });

  it("uses 60 s buckets (60 of them) for a 3600 s span", () => {
    const buckets = displayBuckets(new Map(), [], 3600, 3600);
    expect(buckets.length).toBe(60);
    expect(buckets[0].endS - buckets[0].startS).toBe(60);
  });

  it("counts SetChargingProfile.req per bucket and marks rejected/limitChanged", () => {
    // 300s span -> 10s display buckets == 10s base buckets, so bucket i maps 1:1 to base bucket i.
    const base = new Map([
      [0, { scpReq: 4, scpAccepted: 3, rejected: true }],
      [1, { scpReq: 2, scpAccepted: 2, rejected: false }],
    ]);
    const changes = [{ tS: 5, fromKw: 100, toKw: 50 }];

    const buckets = displayBuckets(base, changes, 300, 300);

    expect(buckets[0].scpReq).toBe(4);
    expect(buckets[0].scpAccepted).toBe(3);
    expect(buckets[0].rejected).toBe(true);
    expect(buckets[0].limitChanged).toBe(true);
    expect(buckets[1].scpReq).toBe(2);
    expect(buckets[1].scpAccepted).toBe(2);
    expect(buckets[1].rejected).toBe(false);
    expect(buckets[1].limitChanged).toBe(false);
  });

  it("aggregates multiple base buckets into one wider display bucket", () => {
    // 3600s span -> 60s display buckets, 6x the 10s base granularity.
    const base = new Map([
      [0, { scpReq: 4, scpAccepted: 3, rejected: true }],
      [3, { scpReq: 2, scpAccepted: 2, rejected: false }],
      [6, { scpReq: 1, scpAccepted: 1, rejected: false }], // falls in the next display bucket
    ]);

    const buckets = displayBuckets(base, [], 3600, 3600);

    expect(buckets[0].scpReq).toBe(6);
    expect(buckets[0].scpAccepted).toBe(5);
    expect(buckets[0].rejected).toBe(true);
    expect(buckets[1].scpReq).toBe(1);
  });

  it("marks buckets after nowS as unreached and excludes their counts", () => {
    const base = new Map([[25, { scpReq: 9, scpAccepted: 9, rejected: false }]]);

    const buckets = displayBuckets(base, [], 300, 150);

    const reachedFlags = buckets.map((b) => b.reached);
    expect(reachedFlags.slice(0, 15)).toEqual(Array(15).fill(true));
    expect(reachedFlags.slice(15)).toEqual(Array(15).fill(false));
    // bucket 25 (250-260s) is unreached at nowS=150 — its counts must not appear.
    const unreachedWithCounts = buckets.filter((b) => !b.reached && b.scpReq > 0);
    expect(unreachedWithCounts).toEqual([]);
  });
});

function makeSnapshot(overrides: Partial<FleetSnapshot> = {}): FleetSnapshot {
  return {
    runId: "run-1",
    status: "running",
    elapsedSeconds: 0,
    currentPhase: "executing",
    vcns: [],
    aggregates: {
      totalPowerKw: 10,
      totalMeterPowerKw: 10,
      totalSetpointKw: 10,
      avgTrackingError: 0,
      stateCounts: {},
      enrolledCount: 1,
      totalCount: 1,
      backpressureEventCount: 0,
    },
    timestamp: new Date(2026, 0, 1, 0, 0, 0).toISOString(),
    ...overrides,
  };
}

function makeMessage(overrides: Partial<OcppMessage> = {}): OcppMessage {
  return {
    vcnId: "vcn_1",
    direction: "received",
    messageType: "SetChargingProfile.req",
    timestamp: new Date(2026, 0, 1, 0, 0, 0).toISOString(),
    payload: {},
    ...overrides,
  };
}

describe("useRunHistory", () => {
  it("keeps at most HISTORY_MAX_POINTS after ingesting 7300 snapshots", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      for (let i = 0; i < 7300; i++) {
        result.current.ingestSnapshot(makeSnapshot({ elapsedSeconds: i * 2 }));
      }
    });

    expect(result.current.state.points.length).toBe(HISTORY_MAX_POINTS);
    // The oldest 100 points were dropped — the first remaining point is index 100's.
    expect(result.current.state.points[0].tS).toBe(100 * 2);
  });

  it("resets points, rings and buckets when a snapshot carries a new runId", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({ runId: "run-1", elapsedSeconds: 0, vcns: [vcn("vcn_1", 5, 10)] }),
      );
      result.current.ingestMessages([makeMessage()]);
    });
    expect(result.current.state.points.length).toBe(1);
    expect(result.current.state.base.size).toBe(1);

    act(() => {
      result.current.ingestSnapshot(makeSnapshot({ runId: "run-2", elapsedSeconds: 0 }));
    });

    expect(result.current.state.runId).toBe("run-2");
    expect(result.current.state.points.length).toBe(1);
    expect(result.current.state.base.size).toBe(0);
    expect(vcnSeries(result.current.state, "vcn_1").tS).toEqual([]);
  });

  function vcn(vcnId: string, meterPowerKw: number, setpointKw: number) {
    return {
      vcnId,
      state: "active",
      powerKw: meterPowerKw,
      meterPowerKw,
      energyKwh: null,
      setpointKw,
      envelope: null,
      trackingError: 0,
      lastOcppMessageType: null,
      lastOcppMessageTimestamp: null,
      errorCount: 0,
      errorReason: null,
      cohortIndex: null,
    };
  }

  it("wraps a VCN ring at 900 samples", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      for (let i = 0; i < VCN_RING_SIZE + 50; i++) {
        result.current.ingestSnapshot(
          makeSnapshot({ elapsedSeconds: i * 2, vcns: [vcn("vcn_1", i, 100)] }),
        );
      }
    });

    const series = vcnSeries(result.current.state, "vcn_1");
    expect(series.tS.length).toBe(VCN_RING_SIZE);
    // The oldest 50 samples (meteredKw 0..49) were overwritten; the series
    // starts at sample 50 and ends at the most recent (949).
    expect(series.meteredKw[0]).toBe(50);
    expect(series.meteredKw[series.meteredKw.length - 1]).toBe(VCN_RING_SIZE + 49);
  });

  it("reports 0 (never the stale last reading) once the focused VCN stops", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({ elapsedSeconds: 0, vcns: [vcn("vcn_1", 7, 10)] }),
      );
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 2,
          vcns: [{ ...vcn("vcn_1", 7, 10), state: "finishing" }],
        }),
      );
    });

    const series = vcnSeries(result.current.state, "vcn_1");
    expect(series.meteredKw).toEqual([7, 0]);
  });

  it("never substitutes the live unmetered power for a null meterPowerKw (fleet and per-VCN)", () => {
    // Regression: before the fleet's/a VCN's first real MeterValues.req,
    // meterPowerKw is null but the live physics ramp (totalPowerKw/powerKw)
    // can already be far along — that value must never leak into the
    // charted series, since it was never actually sent over OCPP.
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 0,
          vcns: [{ ...vcn("vcn_1", 7.2, 4.8), meterPowerKw: null, powerKw: 28.8 }],
          aggregates: {
            totalPowerKw: 28.8,
            totalMeterPowerKw: null,
            totalSetpointKw: 28.8,
            avgTrackingError: 0,
            stateCounts: { active: 1 },
            enrolledCount: 1,
            totalCount: 1,
            backpressureEventCount: 0,
          },
        }),
      );
    });

    expect(result.current.state.points[0].meteredKw).toBeNull();
    expect(vcnSeries(result.current.state, "vcn_1").meteredKw[0]).toBeNull();
  });

  it("falls the fleet's meteredKw to 0 (never a gap) once every VCN has stopped, having reported real power before", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      // Real metered power arrives — sawMeterDataEver latches true.
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 0,
          vcns: [vcn("vcn_1", 7, 10)],
          aggregates: {
            totalPowerKw: 7,
            totalMeterPowerKw: 7,
            totalSetpointKw: 10,
            avgTrackingError: 0,
            stateCounts: { active: 1 },
            enrolledCount: 1,
            totalCount: 1,
            backpressureEventCount: 0,
          },
        }),
      );
      // The only VCN stops — no active VCN, so the server reports null, not 0.
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 2,
          vcns: [{ ...vcn("vcn_1", 7, 10), state: "finishing" }],
          aggregates: {
            totalPowerKw: 0,
            totalMeterPowerKw: null,
            totalSetpointKw: 0,
            avgTrackingError: 0,
            stateCounts: { finishing: 1 },
            enrolledCount: 1,
            totalCount: 1,
            backpressureEventCount: 0,
          },
        }),
      );
    });

    expect(result.current.state.points.map((p) => p.meteredKw)).toEqual([7, 0]);
  });

  it("keeps the fleet's meteredKw null (not 0) before any VCN has ever reported real power", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 0,
          vcns: [],
          aggregates: {
            totalPowerKw: 0,
            totalMeterPowerKw: null,
            totalSetpointKw: 0,
            avgTrackingError: 0,
            stateCounts: {},
            enrolledCount: 0,
            totalCount: 0,
            backpressureEventCount: 0,
          },
        }),
      );
    });

    expect(result.current.state.points[0].meteredKw).toBeNull();
  });

  it("buckets SetChargingProfile traffic by BASE_BUCKET_S from the run's start time", () => {
    const { result } = renderHook(() => useRunHistory());
    const startedAt = new Date(2026, 0, 1, 0, 0, 0);

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({ elapsedSeconds: 0, timestamp: startedAt.toISOString() }),
      );
      result.current.ingestMessages([
        makeMessage({ timestamp: new Date(startedAt.getTime() + 3_000).toISOString() }),
        makeMessage({
          messageType: "SetChargingProfile.conf",
          timestamp: new Date(startedAt.getTime() + 3_500).toISOString(),
          payload: { status: "Accepted" },
        }),
        makeMessage({
          messageType: "SetChargingProfile.conf",
          timestamp: new Date(startedAt.getTime() + BASE_BUCKET_S * 1000 + 100).toISOString(),
          payload: { status: "Rejected" },
        }),
      ]);
    });

    const bucket0 = result.current.state.base.get(0);
    expect(bucket0).toEqual({ scpReq: 1, scpAccepted: 1, rejected: false });
    const bucket1 = result.current.state.base.get(1);
    expect(bucket1).toEqual({ scpReq: 0, scpAccepted: 0, rejected: true });
  });
});

function allVcnsTestVcn(
  vcnId: string,
  meterPowerKw: number,
  setpointKw: number,
  state = "active",
) {
  return {
    vcnId,
    state,
    powerKw: meterPowerKw,
    meterPowerKw,
    energyKwh: null,
    setpointKw,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
    errorReason: null,
    cohortIndex: null,
  };
}

describe("buildAllVcnsSeries", () => {
  it("returns one row per ring sample, with each VCN's metered kW and the fleet aggregate", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 0,
          vcns: [allVcnsTestVcn("vcn_1", 5, 10), allVcnsTestVcn("vcn_2", 3, 10)],
          aggregates: {
            totalPowerKw: 8,
            totalMeterPowerKw: 8,
            totalSetpointKw: 20,
            avgTrackingError: 0,
            stateCounts: { active: 2 },
            enrolledCount: 2,
            totalCount: 2,
            backpressureEventCount: 0,
          },
        }),
      );
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 2,
          vcns: [allVcnsTestVcn("vcn_1", 6, 10), allVcnsTestVcn("vcn_2", 4, 10)],
          aggregates: {
            totalPowerKw: 10,
            totalMeterPowerKw: 10,
            totalSetpointKw: 20,
            avgTrackingError: 0,
            stateCounts: { active: 2 },
            enrolledCount: 2,
            totalCount: 2,
            backpressureEventCount: 0,
          },
        }),
      );
    });

    const series = buildAllVcnsSeries(result.current.state, ["vcn_1", "vcn_2"]);
    expect(series.vcnIds).toEqual(["vcn_1", "vcn_2"]);
    expect(series.points).toEqual([
      { tS: 0, fleetKw: 8, vcn_1: 5, vcn_2: 3 },
      { tS: 2, fleetKw: 10, vcn_1: 6, vcn_2: 4 },
    ]);
  });

  it("reports null (never 0) for a VCN before it first appears mid-run", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      // vcn_1 only, for the first two snapshots.
      result.current.ingestSnapshot(
        makeSnapshot({ elapsedSeconds: 0, vcns: [allVcnsTestVcn("vcn_1", 5, 10)] }),
      );
      result.current.ingestSnapshot(
        makeSnapshot({ elapsedSeconds: 2, vcns: [allVcnsTestVcn("vcn_1", 6, 10)] }),
      );
      // vcn_2 joins on the third snapshot.
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 4,
          vcns: [allVcnsTestVcn("vcn_1", 7, 10), allVcnsTestVcn("vcn_2", 2, 10)],
        }),
      );
    });

    const series = buildAllVcnsSeries(result.current.state, ["vcn_1", "vcn_2"]);
    expect(series.points.map((p) => p.vcn_2)).toEqual([null, null, 2]);
  });

  it("keeps every VCN's line on the same thinned index set through a ring wraparound", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      for (let i = 0; i < VCN_RING_SIZE + 50; i++) {
        result.current.ingestSnapshot(
          makeSnapshot({
            elapsedSeconds: i * 2,
            vcns: [allVcnsTestVcn("vcn_1", i, 100), allVcnsTestVcn("vcn_2", i * 2, 100)],
          }),
        );
      }
    });

    const series = buildAllVcnsSeries(result.current.state, ["vcn_1", "vcn_2"]);
    // Above ALL_VCNS_MAX_POINTS, rows are thinned by 2x from VCN_RING_SIZE.
    expect(series.points.length).toBe(Math.ceil(VCN_RING_SIZE / 2));
    expect(series.points.length).toBeLessThanOrEqual(ALL_VCNS_MAX_POINTS);
    // No row ever drifts apart: vcn_2 is always exactly 2x vcn_1 at the same tS.
    for (const row of series.points) {
      expect(row.vcn_2).toBe((row.vcn_1 as number) * 2);
    }
    // tS values are strictly increasing — the shared thinned index set applies uniformly.
    const times = series.points.map((p) => p.tS);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]).toBeGreaterThan(times[i - 1]);
    }
  });

  it("returns an empty series for an empty history", () => {
    const { result } = renderHook(() => useRunHistory());
    const series = buildAllVcnsSeries(result.current.state, []);
    expect(series).toEqual({ points: [], vcnIds: [] });
  });

  it("reports 0 (never the stale last reading) once a VCN stops, matching the fleet's active-only sum", () => {
    const { result } = renderHook(() => useRunHistory());

    act(() => {
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 0,
          vcns: [allVcnsTestVcn("vcn_1", 5, 10, "active"), allVcnsTestVcn("vcn_2", 3, 10, "active")],
          aggregates: {
            totalPowerKw: 8,
            totalMeterPowerKw: 8,
            totalSetpointKw: 20,
            avgTrackingError: 0,
            stateCounts: { active: 2 },
            enrolledCount: 2,
            totalCount: 2,
            backpressureEventCount: 0,
          },
        }),
      );
      // vcn_1 stops; the server still reports its last metered reading (never
      // cleared), but it's no longer "active" and the fleet total excludes it.
      result.current.ingestSnapshot(
        makeSnapshot({
          elapsedSeconds: 2,
          vcns: [allVcnsTestVcn("vcn_1", 5, 10, "finishing"), allVcnsTestVcn("vcn_2", 4, 10, "active")],
          aggregates: {
            totalPowerKw: 4,
            totalMeterPowerKw: 4,
            totalSetpointKw: 10,
            avgTrackingError: 0,
            stateCounts: { active: 1, finishing: 1 },
            enrolledCount: 2,
            totalCount: 2,
            backpressureEventCount: 0,
          },
        }),
      );
    });

    const series = buildAllVcnsSeries(result.current.state, ["vcn_1", "vcn_2"]);
    expect(series.points).toEqual([
      { tS: 0, fleetKw: 8, vcn_1: 5, vcn_2: 3 },
      { tS: 2, fleetKw: 4, vcn_1: 0, vcn_2: 4 },
    ]);
  });
});
