// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { mulberry32, gaussianNoise } from "./random.js";

/**
 * F050 — these outputs are baked into committed run evidence, seeded scenario
 * templates and physics noise. Changing them is a breaking change to run
 * reproducibility, and the change would be invisible: nothing crashes, the
 * numbers just quietly stop matching earlier runs.
 *
 * So the sequence is pinned. If a future tidy-up of `mulberry32` fails these,
 * that is the test working, not the test being brittle.
 */
describe("mulberry32", () => {
  it("produces the pinned sequence for seed 12345", () => {
    const rng = mulberry32(12345);
    const got = Array.from({ length: 5 }, () => Number(rng().toFixed(8)));
    expect(got).toEqual([0.97972827, 0.30675226, 0.48420542, 0.81793441, 0.50942837]);
  });

  it("is deterministic — same seed, same stream", () => {
    const a = Array.from({ length: 50 }, mulberry32(999));
    const b = Array.from({ length: 50 }, mulberry32(999));
    expect(a).toEqual(b);
  });

  it("gives different streams for different seeds", () => {
    expect(mulberry32(1)()).not.toBe(mulberry32(2)());
  });

  it("stays in [0, 1) across the seeds this codebase actually uses", () => {
    // 0xC0DE / 0xDDDD / 0xCAFE are the seed-templates seeds; 12345 is the CLI default.
    for (const seed of [0, 1, -1, 12345, 0xc0de, 0xdddd, 0xcafe, 2147483647, -2147483648]) {
      const rng = mulberry32(seed);
      for (let i = 0; i < 1000; i++) {
        const v = rng();
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThan(1);
      }
    }
  });

  it("matches the variant that server/seed-templates.ts used to carry", () => {
    // That copy was written differently:
    //   t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    // versus the canonical form kept in random.ts. They LOOK like different
    // algorithms and are algebraically the same. This was verified over 200,000
    // draws before the two were merged; a sample is pinned here so the claim is
    // checkable rather than a note in a commit message.
    function oldAdapterVariant(seed: number): () => number {
      let s = seed | 0;
      return function () {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    for (const seed of [0, 12345, 0xc0de, 0xdddd, 0xcafe, -2147483648]) {
      const now = mulberry32(seed);
      const before = oldAdapterVariant(seed);
      for (let i = 0; i < 2000; i++) expect(now()).toBe(before());
    }
  });
});

describe("gaussianNoise", () => {
  it("is deterministic for a seeded source", () => {
    expect(gaussianNoise(mulberry32(42))).toBe(gaussianNoise(mulberry32(42)));
  });

  it("never returns a non-finite sample", () => {
    // log(0) is -Infinity, so the implementation redraws a zero u1. A single
    // Infinity here would poison a whole run's physics.
    const rng = mulberry32(7);
    for (let i = 0; i < 20000; i++) expect(Number.isFinite(gaussianNoise(rng))).toBe(true);
  });

  it("looks standard-normal in bulk", () => {
    const rng = mulberry32(2024);
    let sum = 0, sumSq = 0;
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const v = gaussianNoise(rng);
      sum += v;
      sumSq += v * v;
    }
    const mean = sum / n;
    const sd = Math.sqrt(sumSq / n - mean * mean);
    // Loose bounds — this checks the transform is right, not the RNG's quality.
    expect(Math.abs(mean)).toBeLessThan(0.02);
    expect(sd).toBeGreaterThan(0.97);
    expect(sd).toBeLessThan(1.03);
  });
});
