// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { buildMeterChart, downsampleLTTB } from "./chart-builders.js";
import type { TelemetryEvent, PowerChartPoint } from "./chart-builders.js";

// Helper: create a TelemetryEvent at a given second offset
function ev(
  sec: number,
  vcnId: string,
  payload: Record<string, number>,
): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    payload,
  };
}

// Helper: create a control.envelope_received event
function envelopeEv(sec: number, vcnId: string, maxKw: number, minKw = 0): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "control.envelope_received",
    payload: { min_kw: minKw, max_kw: maxKw },
  };
}

// Helper: create a vcn.state_transition event
function stateEv(sec: number, vcnId: string, from: string, to: string): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "vcn.state_transition",
    payload: { from_state: from, to_state: to, reason: "test" },
  };
}

// Helper: create a control.setpoint_received event
function setpointEv(sec: number, vcnId: string, setpointKw: number): TelemetryEvent {
  return {
    ts: { iso: new Date(sec * 1000).toISOString() },
    vcn_id: vcnId,
    event_type: "control.setpoint_received",
    payload: { setpoint_kw: setpointKw },
  };
}

describe("buildMeterChart", () => {
  it("returns empty array for no events", () => {
    expect(buildMeterChart([], [], [])).toEqual([]);
  });

  it("builds chart from envelope-only events (uses max_kw)", () => {
    const envelopes = [envelopeEv(10, "vcn-1", 120)];
    const result = buildMeterChart(envelopes, [], []);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ t: 10000, actual: 0, setpoint: 120 });
  });

  it("builds chart from meter-only events", () => {
    const meters = [ev(10, "vcn-1", { power_kw: 50 })];
    const result = buildMeterChart([], meters, []);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ t: 10000, actual: 50, setpoint: 0 });
  });

  it("merges envelope and meter events from different times", () => {
    const envelopes = [envelopeEv(10, "vcn-1", 100)];
    const meters = [ev(20, "vcn-1", { power_kw: 95 })];
    const result = buildMeterChart(envelopes, meters, []);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ t: 10000, actual: 0, setpoint: 100 });
    expect(result[1]).toEqual({ t: 20000, actual: 95, setpoint: 100 });
  });

  it("carries forward per-VCN setpoint and meter independently", () => {
    const envelopes = [
      envelopeEv(10, "vcn-1", 100),
      envelopeEv(10, "vcn-2", 50),
    ];
    const meters = [
      ev(20, "vcn-1", { power_kw: 95 }),
      ev(30, "vcn-2", { power_kw: 48 }),
    ];
    const result = buildMeterChart(envelopes, meters, []);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ t: 10000, actual: 0, setpoint: 150 });
    expect(result[1]).toEqual({ t: 20000, actual: 95, setpoint: 150 });
    expect(result[2]).toEqual({ t: 30000, actual: 143, setpoint: 150 });
  });

  it("handles setpoint changes mid-run (new envelope)", () => {
    const envelopes = [
      envelopeEv(10, "vcn-1", 100),
      envelopeEv(30, "vcn-1", 50),  // profile limit drops
    ];
    const meters = [
      ev(20, "vcn-1", { power_kw: 95 }),
      ev(40, "vcn-1", { power_kw: 48 }),
    ];
    const result = buildMeterChart(envelopes, meters, []);
    expect(result).toHaveLength(4);
    expect(result[0].setpoint).toBe(100); // t=10
    expect(result[1].setpoint).toBe(100); // t=20: carried forward
    expect(result[2].setpoint).toBe(50);  // t=30: updated
    expect(result[3].setpoint).toBe(50);  // t=40: carried forward
  });

  it("handles envelope and meter in same bucket", () => {
    const envelopes = [envelopeEv(10, "vcn-1", 100)];
    const meters = [ev(10, "vcn-1", { power_kw: 95 })];
    const result = buildMeterChart(envelopes, meters, []);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ t: 10000, actual: 95, setpoint: 100 });
  });

  it("deduplicates per-VCN meter readings in same bucket", () => {
    const meters = [
      ev(10, "vcn-1", { power_kw: 50 }),
      ev(10, "vcn-1", { power_kw: 75 }),
    ];
    const result = buildMeterChart([], meters, []);
    expect(result).toHaveLength(1);
    expect(result[0].actual).toBe(75);
  });

  it("zeros VCN when it leaves active state", () => {
    const envelopes = [envelopeEv(10, "vcn-1", 100)];
    const meters = [ev(20, "vcn-1", { power_kw: 95 })];
    const states = [stateEv(30, "vcn-1", "active", "finishing")];
    const result = buildMeterChart(envelopes, meters, states);
    // t=10: setpoint=100, actual=0
    expect(result[0]).toEqual({ t: 10000, actual: 0, setpoint: 100 });
    // t=20: setpoint=100, actual=95
    expect(result[1]).toEqual({ t: 20000, actual: 95, setpoint: 100 });
    // t=30: VCN leaves active, both zero
    const t30 = result.find(p => p.t === 30000)!;
    expect(t30.setpoint).toBe(0);
    expect(t30.actual).toBe(0);
  });

  it("zeros only the stopped VCN, keeps others", () => {
    const envelopes = [
      envelopeEv(10, "vcn-1", 100),
      envelopeEv(10, "vcn-2", 50),
    ];
    const meters = [
      ev(20, "vcn-1", { power_kw: 95 }),
      ev(20, "vcn-2", { power_kw: 48 }),
    ];
    const states = [stateEv(30, "vcn-1", "active", "finishing")];
    const result = buildMeterChart(envelopes, meters, states);
    // t=30: vcn-1 zeroed, vcn-2 carries forward
    const t30 = result.find(p => p.t === 30000)!;
    expect(t30.setpoint).toBe(50);  // only vcn-2
    expect(t30.actual).toBe(48);    // only vcn-2
  });

  it("setpoint line follows commanded setpoint (drops to 0 during DR)", () => {
    const envelopes = [envelopeEv(0, "vcn-1", 11)];
    const setpoints = [
      setpointEv(2, "vcn-1", 11),
      setpointEv(34, "vcn-1", 0),
      setpointEv(70, "vcn-1", 11),
    ];
    const meters = [
      ev(2, "vcn-1", { power_kw: 11 }),
      ev(34, "vcn-1", { power_kw: 0 }),
      ev(70, "vcn-1", { power_kw: 11 }),
    ];
    const result = buildMeterChart(envelopes, meters, [], setpoints);
    const t34 = result.find(p => p.t === 34000)!;
    expect(t34.setpoint).toBe(0); // commanded 0 — not envelope.max=11
    const t70 = result.find(p => p.t === 70000)!;
    expect(t70.setpoint).toBe(11); // restored
  });

  it("realistic scenario: 2 VCNs, envelope ramp, staggered metering", () => {
    const envelopes = [
      envelopeEv(0, "vcn-1", 100),
      envelopeEv(0, "vcn-2", 100),
      envelopeEv(30, "vcn-1", 50),
      envelopeEv(30, "vcn-2", 50),
    ];
    const meters = [
      ev(10, "vcn-1", { power_kw: 90 }),
      ev(10, "vcn-2", { power_kw: 85 }),
      ev(20, "vcn-1", { power_kw: 100 }),
      ev(20, "vcn-2", { power_kw: 98 }),
      ev(40, "vcn-1", { power_kw: 55 }),
      ev(40, "vcn-2", { power_kw: 52 }),
    ];
    const result = buildMeterChart(envelopes, meters, []);

    const t0 = result.find(p => p.t === 0)!;
    expect(t0.setpoint).toBe(200);
    expect(t0.actual).toBe(0);

    const t10 = result.find(p => p.t === 10000)!;
    expect(t10.setpoint).toBe(200);
    expect(t10.actual).toBe(175);

    const t20 = result.find(p => p.t === 20000)!;
    expect(t20.setpoint).toBe(200);
    expect(t20.actual).toBe(198);

    const t30 = result.find(p => p.t === 30000)!;
    expect(t30.setpoint).toBe(100);
    expect(t30.actual).toBe(198);

    const t40 = result.find(p => p.t === 40000)!;
    expect(t40.setpoint).toBe(100);
    expect(t40.actual).toBe(107);
  });
});

describe("downsampleLTTB", () => {
  it("returns data unchanged when below maxPoints", () => {
    const data: PowerChartPoint[] = [
      { t: 1000, actual: 10, setpoint: 20 },
      { t: 2000, actual: 15, setpoint: 20 },
      { t: 3000, actual: 20, setpoint: 20 },
    ];
    const result = downsampleLTTB(data, 500);
    expect(result).toEqual(data);
  });

  it("returns data unchanged when exactly at maxPoints", () => {
    const data: PowerChartPoint[] = Array.from({ length: 10 }, (_, i) => ({
      t: i * 1000, actual: i * 5, setpoint: 50,
    }));
    const result = downsampleLTTB(data, 10);
    expect(result).toHaveLength(10);
  });

  it("reduces to maxPoints", () => {
    const data: PowerChartPoint[] = Array.from({ length: 1000 }, (_, i) => ({
      t: i * 100,
      actual: 50 + 50 * Math.sin(i * 0.05),
      setpoint: 100,
    }));
    const result = downsampleLTTB(data, 100);
    expect(result).toHaveLength(100);
  });

  it("preserves first and last points", () => {
    const data: PowerChartPoint[] = Array.from({ length: 1000 }, (_, i) => ({
      t: i * 100, actual: i, setpoint: 50,
    }));
    const result = downsampleLTTB(data, 50);
    expect(result[0]).toEqual(data[0]);
    expect(result[result.length - 1]).toEqual(data[data.length - 1]);
  });

  it("preserves peaks in data", () => {
    const data: PowerChartPoint[] = Array.from({ length: 1000 }, (_, i) => ({
      t: i * 100,
      actual: i === 500 ? 1000 : 10,
      setpoint: 50,
    }));
    const result = downsampleLTTB(data, 50);
    const hasPeak = result.some(p => p.actual === 1000);
    expect(hasPeak).toBe(true);
  });
});
