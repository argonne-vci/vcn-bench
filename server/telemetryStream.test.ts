// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  streamTelemetryWithCap,
  MAX_TELEMETRY_EVENTS,
  MAX_COMPARE_EVENTS,
  TELEMETRY_REQUEST_TIMEOUT_MS,
  TELEMETRY_REQUEST_TIMEOUT_LARGE_MS,
  LARGE_RUN_THRESHOLD_BYTES,
  type StreamResult,
} from "./telemetryStream.js";

describe("streamTelemetryWithCap (server/telemetryStream.ts)", () => {
  let tmp: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "vcn-bench-tstream-"));
  });

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeJsonl(name: string, lines: string[]): string {
    const path = join(tmp, name);
    writeFileSync(path, lines.join("\n") + "\n", "utf-8");
    return path;
  }

  it("exposes the required constants with expected values", () => {
    expect(MAX_TELEMETRY_EVENTS).toBe(50_000);
    expect(MAX_COMPARE_EVENTS).toBe(50_000);
    expect(TELEMETRY_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it("returns all events when cap is not reached (cap=200, file has 100)", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) {
      lines.push(JSON.stringify({ event_type: "control.setpoint_received", i }));
    }
    const path = writeJsonl("under-cap.jsonl", lines);

    const result: StreamResult = await streamTelemetryWithCap(path, () => true, 200);
    expect(result.events).toHaveLength(100);
    expect(result.truncated).toBe(false);
  });

  it("truncates and closes readline early when cap is reached", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) {
      lines.push(JSON.stringify({ event_type: "model.meter_sample", i }));
    }
    const path = writeJsonl("over-cap.jsonl", lines);

    const result = await streamTelemetryWithCap(path, () => true, 50);
    expect(result.events).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });

  it("rejects with AbortError when AbortSignal fires mid-stream", async () => {
    // Large file to give us time to abort
    const lines: string[] = [];
    for (let i = 0; i < 5_000; i++) {
      lines.push(JSON.stringify({ event_type: "model.meter_sample", i }));
    }
    const path = writeJsonl("abort.jsonl", lines);

    const controller = new AbortController();
    // Abort almost immediately
    setTimeout(() => controller.abort(), 0);

    await expect(
      streamTelemetryWithCap(path, () => true, 100_000, controller.signal),
    ).rejects.toThrow(/abort/i);
  });

  it("rejects immediately if signal is already aborted before call", async () => {
    const path = writeJsonl("pre-abort.jsonl", [
      JSON.stringify({ event_type: "x", i: 1 }),
    ]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      streamTelemetryWithCap(path, () => true, 100, controller.signal),
    ).rejects.toThrow(/abort/i);
  });

  it("returns { events: [], truncated: false } for missing/empty paths", async () => {
    const r1 = await streamTelemetryWithCap("", () => true, 100);
    expect(r1).toEqual({ events: [], truncated: false });

    const r2 = await streamTelemetryWithCap(
      join(tmp, "does-not-exist.jsonl"),
      () => true,
      100,
    );
    expect(r2).toEqual({ events: [], truncated: false });
  });

  it("skips malformed JSON lines without throwing", async () => {
    const path = writeJsonl("malformed.jsonl", [
      JSON.stringify({ event_type: "control.setpoint_received", id: 1 }),
      "this is not valid json {",
      JSON.stringify({ event_type: "model.meter_sample", id: 2 }),
      "}}}",
      JSON.stringify({ event_type: "vcn.state_transition", id: 3 }),
    ]);
    const result = await streamTelemetryWithCap(path, () => true, 100);
    expect(result.events).toHaveLength(3);
    expect(result.truncated).toBe(false);
  });

  it("applies the filter predicate", async () => {
    const path = writeJsonl("filtered.jsonl", [
      JSON.stringify({ event_type: "keep", n: 1 }),
      JSON.stringify({ event_type: "drop", n: 2 }),
      JSON.stringify({ event_type: "keep", n: 3 }),
      JSON.stringify({ event_type: "drop", n: 4 }),
    ]);
    const result = await streamTelemetryWithCap(
      path,
      (ev) => ev.event_type === "keep",
      100,
    );
    expect(result.events).toHaveLength(2);
    expect(result.truncated).toBe(false);
  });

  it("skips blank lines", async () => {
    const path = writeJsonl("blanks.jsonl", [
      JSON.stringify({ event_type: "x", id: 1 }),
      "",
      "   ",
      JSON.stringify({ event_type: "x", id: 2 }),
    ]);
    const result = await streamTelemetryWithCap(path, () => true, 100);
    expect(result.events).toHaveLength(2);
  });
});

describe("Phase 25 large-run constants (server/telemetryStream.ts)", () => {
  afterEach(() => {
    // Restore env vars mutated by override tests
    delete process.env.TELEMETRY_REQUEST_TIMEOUT_LARGE_MS;
    delete process.env.LARGE_RUN_THRESHOLD_BYTES;
  });

  it("exports TELEMETRY_REQUEST_TIMEOUT_LARGE_MS defaulting to 300000", () => {
    expect(TELEMETRY_REQUEST_TIMEOUT_LARGE_MS).toBe(300_000);
  });

  it("honors TELEMETRY_REQUEST_TIMEOUT_LARGE_MS env override", async () => {
    process.env.TELEMETRY_REQUEST_TIMEOUT_LARGE_MS = "60000";
    vi.resetModules();
    const mod = await import("./telemetryStream.js?v=" + Date.now());
    expect((mod as { TELEMETRY_REQUEST_TIMEOUT_LARGE_MS: number }).TELEMETRY_REQUEST_TIMEOUT_LARGE_MS).toBe(60_000);
  });

  it("exports LARGE_RUN_THRESHOLD_BYTES equal to 500 MiB", () => {
    expect(LARGE_RUN_THRESHOLD_BYTES).toBe(500 * 1024 * 1024);
  });

  it("LARGE_RUN_THRESHOLD_BYTES ignores env override attempts", async () => {
    process.env.LARGE_RUN_THRESHOLD_BYTES = "1";
    vi.resetModules();
    const mod = await import("./telemetryStream.js?v2=" + Date.now());
    expect((mod as { LARGE_RUN_THRESHOLD_BYTES: number }).LARGE_RUN_THRESHOLD_BYTES).toBe(500 * 1024 * 1024);
  });
});
