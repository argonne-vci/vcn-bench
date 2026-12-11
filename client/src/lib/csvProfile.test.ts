// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * csvProfile.test.ts — Plan 15-10 Task 1.
 *
 * Bounded papaparse wrapper + schema validation. Enforces size/error bounds so
 * a malformed or oversized CSV cannot crash or hang the page.
 */
import { describe, it, expect, vi } from "vitest";
import Papa from "papaparse";
import { parseLoadProfileCsv, MAX_CSV_BYTES } from "./csvProfile.js";

function makeCsvFile(body: string, name = "test.csv"): File {
  return new File([body], name, { type: "text/csv" });
}

describe("parseLoadProfileCsv", () => {
  it("Test 1: parses well-formed CSV with timestamp_s,kw columns", async () => {
    const rows: string[] = ["timestamp_s,kw"];
    for (let i = 0; i < 100; i++) rows.push(`${i},${10 + i}`);
    const file = makeCsvFile(rows.join("\n"));

    const result = await parseLoadProfileCsv(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.curve.samples).toHaveLength(100);
    expect(result.curve.detectedColumns.time).toBe("timestamp_s");
    expect(result.curve.detectedColumns.kw).toBe("kw");
    expect(result.curve.samples[0].t_ms).toBe(0);
    expect(result.curve.samples[0].kw).toBe(10);
    // timestamp_s → ms conversion
    expect(result.curve.samples[5].t_ms).toBe(5_000);
  });

  it("Test 2: auto-detects time + kw columns across header variants", async () => {
    const variants: Array<{ time: string; kw: string; convert?: (s: number) => number }> = [
      { time: "time", kw: "kw", convert: (s) => s },
      { time: "t", kw: "power_kw", convert: (s) => s },
      { time: "time_s", kw: "load_kw", convert: (s) => s * 1000 },
      { time: "timestamp", kw: "p_kw", convert: (s) => s },
      { time: "timestamp_s", kw: "kw", convert: (s) => s * 1000 },
    ];

    for (const v of variants) {
      const rows = [`${v.time},${v.kw}`, "0,10", "1,20", "2,30"];
      const file = makeCsvFile(rows.join("\n"));
      const result = await parseLoadProfileCsv(file);
      expect(result.ok, `variant ${v.time}/${v.kw} should parse`).toBe(true);
      if (!result.ok) continue;
      expect(result.curve.detectedColumns.time).toBe(v.time);
      expect(result.curve.detectedColumns.kw).toBe(v.kw);
      expect(result.curve.samples).toHaveLength(3);
    }
  });

  it("Test 3: rejects oversized files BEFORE invoking the parser", async () => {
    // Mock papaparse so we can detect if it's invoked.
    const parseSpy = vi.spyOn(Papa, "parse");

    // Construct a Blob that reports a size > MAX_CSV_BYTES. We use a small
    // payload but override `size` via a stub object — File extends Blob so a
    // Blob shape with size + arrayBuffer works for the size pre-flight check.
    const fakeOversized = new Blob(["timestamp_s,kw\n0,1"]);
    Object.defineProperty(fakeOversized, "size", {
      value: MAX_CSV_BYTES + 1,
      configurable: true,
    });

    const result = await parseLoadProfileCsv(fakeOversized);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/too large/i);
    expect(result.error).toMatch(/5 MB/);
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it("Test 4: returns {ok:false} (does not throw) on malformed / unrecognized CSV", async () => {
    const cases = [
      "not,a,real,csv\nno time or kw cols",
      "garbage bytes without any commas at all",
      "x,y\n1,2\n3,4",
    ];
    for (const body of cases) {
      const file = makeCsvFile(body);
      const result = await parseLoadProfileCsv(file);
      expect(result.ok, `body ${body.slice(0, 20)} should fail gracefully`).toBe(false);
      if (!result.ok) {
        expect(typeof result.error).toBe("string");
        expect(result.error.length).toBeGreaterThan(0);
      }
    }
  });

  it("Test 5: drops negative/NaN kW with warning; rejects when > 50% dropped", async () => {
    // 10 rows total; 3 bad => keep 7 with one warning string in the curve.
    const partialBad = ["timestamp_s,kw"];
    for (let i = 0; i < 7; i++) partialBad.push(`${i},${10 + i}`);
    partialBad.push("7,-5"); // negative
    partialBad.push("8,abc"); // NaN
    partialBad.push("9,"); // missing
    const okFile = makeCsvFile(partialBad.join("\n"));
    const partialResult = await parseLoadProfileCsv(okFile);
    expect(partialResult.ok).toBe(true);
    if (partialResult.ok) {
      expect(partialResult.curve.samples).toHaveLength(7);
      expect(partialResult.curve.warnings.length).toBeGreaterThan(0);
    }

    // 10 rows; 6 bad => > 50% dropped → reject.
    const mostlyBad = ["timestamp_s,kw"];
    for (let i = 0; i < 4; i++) mostlyBad.push(`${i},${10 + i}`);
    for (let i = 4; i < 10; i++) mostlyBad.push(`${i},NaN`);
    const badFile = makeCsvFile(mostlyBad.join("\n"));
    const badResult = await parseLoadProfileCsv(badFile);
    expect(badResult.ok).toBe(false);
    if (!badResult.ok) {
      expect(badResult.error).toMatch(/mostly malformed|> 50%/i);
    }
  });

  it("Test 6: rejects empty file with a clear error", async () => {
    const file = makeCsvFile("");
    const result = await parseLoadProfileCsv(file);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/empty/i);
  });

  it("Test 7: parses a near-5 MB CSV without failing or truncating", async () => {
    // Construct a CSV approximately 4.5 MB to stay safely under the 5 MB cap
    // but exercise the large-input path. Each row is ~16 bytes; aim for ~280k rows.
    const rows: string[] = ["timestamp_s,kw"];
    const N = 250_000;
    for (let i = 0; i < N; i++) rows.push(`${i},${(i % 100) + 0.5}`);
    const body = rows.join("\n");
    expect(body.length).toBeLessThanOrEqual(MAX_CSV_BYTES);
    const file = makeCsvFile(body, "big.csv");

    const result = await parseLoadProfileCsv(file);

    expect(result.ok).toBe(true);
    // Every row must survive — this is the property worth asserting on a large
    // input, not the wall clock.
    if (result.ok) expect(result.curve.samples.length).toBe(N);

    // NOTE: this test previously also asserted `elapsed < 2000`. That was a
    // wall-clock budget, and vitest's `pool: 'forks'` runs 90 files in parallel,
    // so it measured machine load rather than parser behaviour: 7/7 green in
    // isolation, but failing ~2 runs in 5 in the full suite (observed 3744 ms).
    // An intermittently-red suite trains people to re-run instead of read.
    // Removed deliberately (F124). If parse throughput
    // ever needs a real guard, it belongs in a serial perf job with a budget
    // that survives a loaded runner, not here.
  }, 30_000);
});
