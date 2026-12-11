// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync, rmSync, mkdirSync } from "fs";
import { join } from "path";
import os from "os";

import { buildChartData, isTruncated, buildPerVcnChartData } from "./chartAggregator.js";
import { MAX_TELEMETRY_EVENTS } from "./telemetryStream.js";

// --- Fixture setup ---

const FIXTURE_DIR = join(os.tmpdir(), `vcn-bench-chart-test-${Date.now()}`);
const FIXTURE_PATH = join(FIXTURE_DIR, "telemetry.jsonl");
const MISSING_PATH = "/nonexistent/path_that_does_not_exist.jsonl";

function makeEvent(eventType: string, logicalS: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ event_type: eventType, ts: { logical_s: logicalS }, vcn_id: "vcn-1", payload: {}, ...extra });
}

// Fixture contains:
//   runtime.run_started at t=0
//   vcn.state_transition → active at t=5 (required so fleetTotal() accumulates non-zero values)
//   3 model.power_output events
//   2 model.meter_sample events
//   runtime.run_completed at t=60
//   1 blank line
//   1 malformed line ("not json")
// Total well-formed lines = 8; blank + malformed are excluded from rawEventCount.
const WELL_FORMED_COUNT = 8;

beforeAll(() => {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const lines = [
    makeEvent("runtime.run_started", 0),
    makeEvent("vcn.state_transition", 5, { payload: { to_state: "active" } }),
    makeEvent("model.power_output", 10, { payload: { power_kw: 50 } }),
    makeEvent("model.meter_sample", 20, { payload: { power_kw: 48 } }),
    makeEvent("model.power_output", 30, { payload: { power_kw: 52 } }),
    makeEvent("model.meter_sample", 40, { payload: { power_kw: 50 } }),
    makeEvent("model.power_output", 50, { payload: { power_kw: 51 } }),
    makeEvent("runtime.run_completed", 60),
    "",               // blank line — must NOT be counted
    "not json",       // malformed line — must NOT be counted
  ];
  writeFileSync(FIXTURE_PATH, lines.join("\n"), "utf-8");
});

afterAll(() => {
  try { rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch { /**/ }
});

// ---

describe("buildChartData — fixture with well-formed + blank + malformed lines", () => {
  it("rawEventCount equals the number of well-formed JSON lines (blank + malformed excluded)", async () => {
    const result = await buildChartData(FIXTURE_PATH, 720);
    expect(result.rawEventCount).toBe(WELL_FORMED_COUNT);
  });

  it("truncated is false when rawEventCount < MAX_TELEMETRY_EVENTS", async () => {
    const result = await buildChartData(FIXTURE_PATH, 720);
    expect(result.truncated).toBe(false);
  });

  it("produces non-empty physics and meter arrays (no regression to existing behavior)", async () => {
    const result = await buildChartData(FIXTURE_PATH, 720);
    expect(result.physics.length).toBeGreaterThan(0);
    expect(result.meter.length).toBeGreaterThan(0);
    expect(result.physicsSampleCount).toBeGreaterThan(0);
    expect(result.meterSampleCount).toBeGreaterThan(0);
  });
});

describe("buildChartData — missing file path", () => {
  it("returns empty result with rawEventCount: 0 and truncated: false for a missing file", async () => {
    const result = await buildChartData(MISSING_PATH, 720);
    expect(result).toEqual({
      physics: [],
      meter: [],
      physicsSampleCount: 0,
      meterSampleCount: 0,
      rawEventCount: 0,
      truncated: false,
    });
  });
});

describe("isTruncated — cap boundary helper", () => {
  it("MAX_TELEMETRY_EVENTS is 50,000", () => {
    expect(MAX_TELEMETRY_EVENTS).toBe(50_000);
  });

  it("returns false when rawEventCount is below the cap", () => {
    expect(isTruncated(49_999)).toBe(false);
    expect(isTruncated(0)).toBe(false);
  });

  it("returns true when rawEventCount equals the cap", () => {
    expect(isTruncated(50_000)).toBe(true);
  });

  it("returns true when rawEventCount exceeds the cap", () => {
    expect(isTruncated(50_001)).toBe(true);
  });

  it("respects a custom cap argument", () => {
    expect(isTruncated(3, 3)).toBe(true);
    expect(isTruncated(2, 3)).toBe(false);
  });
});

// ---
// D-15 corrections (verified against HEAD):
//   - Entry point is `buildPerVcnChartData`, NOT `buildChartData`. `buildChartData` returns
//     { physics, meter, ... } with no `scpExpiries` field.
//   - There is no `runEndS` parameter. The run window comes from `runtime.run_completed`
//     in the JSONL fixture. Every fixture MUST contain both `runtime.run_started` and
//     `runtime.run_completed` events or the function short-circuits to an empty result.
// ---

describe("buildPerVcnChartData — missing runtime.run_completed (F-blank-chart)", () => {
  const FALLBACK_DIR = join(os.tmpdir(), `vcn-bench-pervcn-fallback-test-${Date.now()}`);

  beforeAll(() => {
    mkdirSync(FALLBACK_DIR, { recursive: true });
  });

  afterAll(() => {
    try { rmSync(FALLBACK_DIR, { recursive: true, force: true }); } catch { /**/ }
  });

  function powerEvent(vcnId: string, logicalS: number, kw: number): string {
    return JSON.stringify({
      event_type: "model.power_output",
      ts: { logical_s: logicalS },
      vcn_id: vcnId,
      payload: { power_kw: kw },
    });
  }
  function runStarted(logicalS: number): string {
    return JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: logicalS } });
  }

  it("falls back to the last event's timestamp as span end and still returns data when run_completed is absent", async () => {
    const path = join(FALLBACK_DIR, "no-completed.jsonl");
    const lines = [
      runStarted(0),
      powerEvent("vcn-1", 5, 10),
      powerEvent("vcn-1", 25, 12),
      // No runtime.run_completed — process was killed mid-run.
    ];
    writeFileSync(path, lines.join("\n"), "utf-8");

    const result = await buildPerVcnChartData(path, 3000, 10);

    expect(result.vcns).toEqual(["vcn-1"]);
    expect(result.totalVcns).toBe(1);
    expect(result.series["vcn-1"].length).toBeGreaterThan(0);
  });

  it("still returns empty when run_started itself is absent (no valid span at all)", async () => {
    const path = join(FALLBACK_DIR, "no-started.jsonl");
    writeFileSync(path, [powerEvent("vcn-1", 5, 10)].join("\n"), "utf-8");

    const result = await buildPerVcnChartData(path, 3000, 10);

    expect(result).toEqual({ vcns: [], series: {}, totalVcns: 0, scpExpiries: {} });
  });
});

describe("buildPerVcnChartData — scpExpiries", () => {
  const SCP_DIR = join(os.tmpdir(), `vcn-bench-scp-test-${Date.now()}`);

  beforeAll(() => {
    mkdirSync(SCP_DIR, { recursive: true });
  });

  afterAll(() => {
    try { rmSync(SCP_DIR, { recursive: true, force: true }); } catch { /**/ }
  });

  // Helper: build a single JSONL line for an adapter.msg_received SetChargingProfile CALL.
  // Every field required by the parser (lines 340–359 of chartAggregator.ts) is included.
  function scpEvent(vcnId: string, logicalS: number, durationS: number): string {
    return JSON.stringify({
      event_type: "adapter.msg_received",
      ts: { logical_s: logicalS },
      vcn_id: vcnId,
      payload: {
        action: "SetChargingProfile",
        message_type: "CALL",
        payload_full: {
          csChargingProfiles: {
            chargingSchedule: { duration: durationS },
          },
        },
      },
    });
  }

  // Helper: build a model.power_output line. Every fixture VCN needs at least one of these
  // so it appears in `selectedVcns` (selectedVcns is derived from vcnEnergy which is only
  // populated by model.power_output events).
  function powerEvent(vcnId: string, logicalS: number, kw = 10): string {
    return JSON.stringify({
      event_type: "model.power_output",
      ts: { logical_s: logicalS },
      vcn_id: vcnId,
      payload: { power_kw: kw },
    });
  }

  // Helper: runtime boundary events.
  function runStarted(logicalS: number): string {
    return JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: logicalS } });
  }
  function runCompleted(logicalS: number): string {
    return JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: logicalS } });
  }

  // Helper: write fixture file and return its path.
  function writeFixture(fileName: string, lines: string[]): string {
    const path = join(SCP_DIR, fileName);
    writeFileSync(path, lines.join("\n"), "utf-8");
    return path;
  }

  // Helper: call buildPerVcnChartData with standard caps.
  async function run(path: string) {
    return buildPerVcnChartData(path, 3000, 10);
  }

  // ---
  // Test 1 (D-16 case 1) — true expiry.
  // SCP accepted at t=2s, duration=10s → expiry at (2+10)*1000 = 12000 ms.
  // No renewal follows → emitted as a true expiry.
  // ---
  it("emits the exact expiry ms for a single SCP with no renewal", async () => {
    const path = writeFixture("test1.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      scpEvent("vcn-1", 2, 10),
      powerEvent("vcn-1", 20),
      runCompleted(60),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toEqual([12000]);
  });

  // ---
  // Test 2 (D-16 case 2) — renewal suppresses the marker.
  // SCP[0] at t=0, duration=10 → expiry 10000 ms.
  // SCP[1] at t=5, duration=10 → expiry 15000 ms. SCP[1] arrives before SCP[0]'s expiry (5000 < 10000),
  // so SCP[0] is renewed before it expires → only SCP[1]'s expiry survives.
  // ---
  it("suppresses the first SCP marker when a renewal arrives before expiry", async () => {
    const path = writeFixture("test2.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      scpEvent("vcn-1", 0, 10),
      scpEvent("vcn-1", 5, 10),
      powerEvent("vcn-1", 30),
      runCompleted(60),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toEqual([15000]);
    expect(result.scpExpiries["vcn-1"]).not.toContain(10000);
  });

  // ---
  // Test 3 (D-16 case 3) — the last SCP always expires; also: renewal arriving AFTER expiry
  // does NOT suppress the first marker.
  // SCP[0] at t=0, duration=5 → expiry 5000 ms. SCP[1] arrives at t=20 (after expiry) → SCP[0]
  // is NOT renewed before expiry, so it counts as a true expiry.
  // SCP[1] at t=20, duration=5 → expiry 25000 ms. It is the last SCP → also emitted.
  // ---
  it("emits both expiries when the renewal arrives after the first SCP has expired", async () => {
    const path = writeFixture("test3.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      scpEvent("vcn-1", 0, 5),
      scpEvent("vcn-1", 20, 5),
      powerEvent("vcn-1", 50),
      runCompleted(60),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toEqual([5000, 25000]);
  });

  // ---
  // Test 4 (D-16 case 4) — out-of-window suppression.
  // SCP at t=20, duration=100 → expiry 120000 ms. run_completed at t=30 → runEndMs = 30000.
  // expiryMs (120000) > runEndMs (30000) → no marker; trueExpiries is empty → key omitted entirely.
  // ---
  it("omits the scpExpiries key entirely when the only expiry falls past run_completed", async () => {
    const path = writeFixture("test4.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      scpEvent("vcn-1", 20, 100),
      powerEvent("vcn-1", 25),
      runCompleted(30),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toBeUndefined();
  });

  // ---
  // Test 4b — boundary: an SCP whose expiry lands exactly on runEndMs IS emitted
  // (condition is expiryMs <= runEndMs, inclusive on both sides).
  // SCP at t=20, duration=10 → expiry 30000 ms. run_completed at t=30 → runEndMs = 30000.
  // 30000 <= 30000 → emitted.
  // ---
  it("emits the marker when the expiry lands exactly on runEndMs (inclusive boundary)", async () => {
    const path = writeFixture("test4b.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      scpEvent("vcn-1", 20, 10),
      powerEvent("vcn-1", 25),
      runCompleted(30),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toEqual([30000]);
  });

  // ---
  // Test 5 (D-17) — per-VCN isolation with two VCNs.
  // vcn-1: SCP at t=2, duration=10 → expiry 12000 ms.
  // vcn-2: SCP at t=5, duration=20 → expiry 25000 ms.
  // Each VCN's expiry must appear only in its own slot.
  // ---
  it("isolates scpExpiries per VCN — each VCN holds only its own expiry value", async () => {
    const path = writeFixture("test5.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 1),
      powerEvent("vcn-2", 1),
      scpEvent("vcn-1", 2, 10),
      scpEvent("vcn-2", 5, 20),
      powerEvent("vcn-1", 40),
      powerEvent("vcn-2", 40),
      runCompleted(60),
    ]);
    const result = await run(path);
    expect(result.scpExpiries["vcn-1"]).toEqual([12000]);
    expect(result.scpExpiries["vcn-2"]).toEqual([25000]);
    expect(result.scpExpiries["vcn-1"]).not.toContain(25000);
    expect(result.scpExpiries["vcn-2"]).not.toContain(12000);
    expect(result.totalVcns).toBe(2);
    expect(result.vcns).toContain("vcn-1");
    expect(result.vcns).toContain("vcn-2");
  });

  // ---
  // Guard test: a VCN that receives SCP events but emits no model.power_output events
  // is never added to selectedVcns (selectedVcns is derived from vcnEnergy which is populated
  // only by model.power_output). The VCN therefore has no scpExpiries key — this guards
  // against writing a fixture with SCP events but forgetting the power events and silently
  // getting vacuous assertions.
  // ---
  it("produces no scpExpiries key for a VCN with SCP events but no model.power_output events", async () => {
    const path = writeFixture("test-no-power.jsonl", [
      runStarted(0),
      // vcn-power has power events and an SCP → should appear in scpExpiries
      powerEvent("vcn-power", 1),
      scpEvent("vcn-power", 2, 10),
      powerEvent("vcn-power", 20),
      // vcn-nopower has only an SCP, no power events → must NOT appear in scpExpiries
      scpEvent("vcn-nopower", 3, 10),
      runCompleted(60),
    ]);
    const result = await run(path);
    // vcn-power is in selectedVcns → its expiry is emitted
    expect(result.scpExpiries["vcn-power"]).toEqual([12000]);
    // vcn-nopower is NOT in selectedVcns → key must be absent
    expect(result.scpExpiries["vcn-nopower"]).toBeUndefined();
    // Confirm vcn-nopower is not in the vcns list either
    expect(result.vcns).not.toContain("vcn-nopower");
  });
});

describe("buildPerVcnChartData — zero on session stop (F: per-VCN power never returns to 0)", () => {
  const STOP_DIR = join(os.tmpdir(), `vcn-bench-pervcn-stop-test-${Date.now()}`);

  beforeAll(() => {
    mkdirSync(STOP_DIR, { recursive: true });
  });

  afterAll(() => {
    try { rmSync(STOP_DIR, { recursive: true, force: true }); } catch { /**/ }
  });

  function powerEvent(vcnId: string, logicalS: number, kw: number): string {
    return JSON.stringify({
      event_type: "model.power_output",
      ts: { logical_s: logicalS },
      vcn_id: vcnId,
      payload: { power_kw: kw },
    });
  }
  function stateTransition(vcnId: string, logicalS: number, toState: string): string {
    return JSON.stringify({
      event_type: "vcn.state_transition",
      ts: { logical_s: logicalS },
      vcn_id: vcnId,
      payload: { to_state: toState },
    });
  }
  function runStarted(logicalS: number): string {
    return JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: logicalS } });
  }
  function runCompleted(logicalS: number): string {
    return JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: logicalS } });
  }
  function writeFixture(fileName: string, lines: string[]): string {
    const path = join(STOP_DIR, fileName);
    writeFileSync(path, lines.join("\n"), "utf-8");
    return path;
  }

  it("holds the last positive reading forever without a state_transition event (reproduces the bug)", async () => {
    const path = writeFixture("no-stop-event.jsonl", [
      runStarted(0),
      powerEvent("vcn-1", 5, 10),
      powerEvent("vcn-1", 10, 10),
      // Session ends here in reality, but scheduler.js never logs the 0 kW sample.
      runCompleted(60),
    ]);
    const result = await buildPerVcnChartData(path, 3000, 10);
    const points = result.series["vcn-1"];
    expect(points[points.length - 1].actual).toBe(10);
  });

  it("writes a hard 0 at the bucket where the VCN leaves the active state", async () => {
    const path = writeFixture("stop-event.jsonl", [
      runStarted(0),
      stateTransition("vcn-1", 1, "active"),
      powerEvent("vcn-1", 5, 10),
      powerEvent("vcn-1", 10, 10),
      stateTransition("vcn-1", 15, "finishing"),
      runCompleted(60),
    ]);
    const result = await buildPerVcnChartData(path, 3000, 10);
    const points = result.series["vcn-1"];
    const last = points[points.length - 1];
    expect(last.t).toBe(15000);
    expect(last.actual).toBe(0);
  });

  it("does not zero a VCN that transitions TO active", async () => {
    const path = writeFixture("to-active.jsonl", [
      runStarted(0),
      stateTransition("vcn-1", 1, "enrolled"),
      stateTransition("vcn-1", 2, "active"),
      powerEvent("vcn-1", 5, 10),
      runCompleted(60),
    ]);
    const result = await buildPerVcnChartData(path, 3000, 10);
    const points = result.series["vcn-1"];
    expect(points.some((p) => p.actual === 10)).toBe(true);
    // Neither non-active transition before the power reading should have left a 0 that
    // survives past it — the real 10 kW reading is the last point.
    expect(points[points.length - 1].actual).toBe(10);
  });
});
