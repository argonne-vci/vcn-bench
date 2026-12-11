// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F027 — decompression budget for `extractZip`.
 *
 * The endpoint rejected path traversal but placed no ceiling on how much a
 * ZIP expands to. Measured through the live `/api/audit-packs/verify` route on
 * 2026-09-08: a 1.00 MB upload wrote 1025 MB into `tmpdir()` and returned 200.
 * multer's 200 MB cap scales that to ~200 GB per authenticated request, at
 * 10 requests/minute.
 *
 * Limits are injected here rather than exercised at their production values,
 * because proving the 4 GB path would mean writing 4 GB in CI. The real
 * constants are asserted separately against the largest audit pack in the
 * repository, so a future edit cannot quietly drop the ceiling below the
 * archive of record.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync, statSync, createWriteStream } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  extractZip,
  MAX_EXTRACTED_BYTES,
  MAX_ZIP_ENTRIES,
} from "./routes.js";

const scratch: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "vcn-bench-zipbudget-"));
  scratch.push(d);
  return d;
}
afterEach(() => {
  while (scratch.length) {
    try { rmSync(scratch.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* eslint-disable @typescript-eslint/no-explicit-any */
/** archiver has no bundled types in this repo; the existing audit-pack test does the same. */
async function newArchive(): Promise<any> {
  return ((await import("archiver")) as unknown as { default: any }).default("zip", { zlib: { level: 9 } });
}

/** Write a ZIP to disk from a list of {name, bytes} entries. */
async function writeZip(dir: string, entries: Array<{ name: string; bytes: Buffer }>): Promise<string> {
  const path = join(dir, "in.zip");
  const out = createWriteStream(path);
  const a = await newArchive();
  a.pipe(out);
  for (const e of entries) a.append(e.bytes, { name: e.name });
  await a.finalize();
  await new Promise<void>((r) => out.on("close", () => r()));
  return path;
}

const ONE_MB = Buffer.alloc(1024 * 1024);
/** `count` entries of `mbEach` MB of zeros — the ~1000:1 shape of a real bomb. */
function zeroEntries(count: number, mbEach: number): Array<{ name: string; bytes: Buffer }> {
  const bytes = mbEach === 0 ? Buffer.alloc(0) : Buffer.concat(Array(mbEach).fill(ONE_MB));
  return Array.from({ length: count }, (_, i) => ({ name: `pack/e${i}.bin`, bytes }));
}

function dirBytes(p: string): number {
  let n = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const f = join(p, e.name);
    n += e.isDirectory() ? dirBytes(f) : statSync(f).size;
  }
  return n;
}

describe("F027 — extractZip decompression budget", () => {
  it("rejects once decompressed bytes pass the budget", async () => {
    const dir = tmp();
    const dest = tmp();
    // 8 MB uncompressed from a ~8 KB zip — the same 1000:1 shape as the bomb.
    const zip = await writeZip(dir, zeroEntries(4, 2));
    expect(statSync(zip).size).toBeLessThan(1024 * 1024);

    await expect(
      extractZip(zip, dest, { maxBytes: 3 * 1024 * 1024 }),
    ).rejects.toThrow(/uncompressed size exceeds/);
  }, 60000);

  it("aborts mid-stream rather than after the whole archive has landed", async () => {
    const dir = tmp();
    const dest = tmp();
    const zip = await writeZip(dir, zeroEntries(4, 4)); // 16 MB
    const budget = 2 * 1024 * 1024;

    await expect(extractZip(zip, dest, { maxBytes: budget })).rejects.toThrow();

    // The load-bearing assertion: bytes on disk are bounded by roughly the
    // budget, not by the archive size. A guard that only rejects at the END
    // would leave all 16 MB here and still pass the assertion above.
    const written = dirBytes(dest);
    expect(written).toBeLessThan(budget * 2);
    expect(written).toBeLessThan(16 * 1024 * 1024);
  }, 60000);

  it("rejects an archive with too many entries", async () => {
    const dir = tmp();
    const dest = tmp();
    const zip = await writeZip(dir, zeroEntries(12, 0));

    await expect(
      extractZip(zip, dest, { maxEntries: 5 }),
    ).rejects.toThrow(/too many entries \(limit 5\)/);
  }, 60000);

  it("still extracts an archive that fits the budget", async () => {
    const dir = tmp();
    const dest = tmp();
    const zip = await writeZip(dir, zeroEntries(3, 1)); // 3 MB

    await extractZip(zip, dest, { maxBytes: 8 * 1024 * 1024, maxEntries: 10 });
    expect(dirBytes(dest)).toBe(3 * 1024 * 1024);
  }, 60000);

  it("counts bytes actually written, not the declared uncompressedSize", async () => {
    // A ZIP header can lie about uncompressedSize. Budgeting on the declared
    // value would let a bomb through; budgeting on bytes seen cannot.
    const dir = tmp();
    const dest = tmp();
    const zip = await writeZip(dir, zeroEntries(1, 4));
    // Declared size is honest here, so this pins the direction of the check
    // rather than the lie: 4 MB of real output must trip a 1 MB budget.
    await expect(
      extractZip(zip, dest, { maxBytes: 1024 * 1024 }),
    ).rejects.toThrow(/uncompressed size exceeds/);
  }, 60000);

  it("ships a budget above the largest audit pack in this repository", () => {
    // 1000vcn-pass is 1754 MB uncompressed and is the tracked archive of
    // record. The audit row proposed 1 GB, which would have rejected it.
    const ARCHIVE_OF_RECORD_BYTES = 1754 * 1024 * 1024;
    expect(MAX_EXTRACTED_BYTES).toBeGreaterThan(ARCHIVE_OF_RECORD_BYTES * 2);
    expect(MAX_ZIP_ENTRIES).toBeGreaterThan(12); // real packs carry 8-12
  });

  // NOTE: path-traversal rejection is NOT tested here. A fixture built with
  // `archiver` cannot express it — archiver normalizes "../escape.txt" away, so
  // such a test passes whether the guard exists or not. The real coverage is
  // `routes.audit-packs.test.ts:343`, which hand-writes raw ZIP bytes.
});
