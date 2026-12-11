// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Seeded randomness, in one place (F050).
 *
 * `mulberry32` had been copy-pasted into four TypeScript modules — the audit row
 * named two of them, the other two turned up while fixing it:
 * `client/src/lib/evModels.ts`, `server/seed-templates.ts`,
 * `adapters/ocpp16j/ev_physics_simulator.ts` and
 * `adapters/ocpp16j/physics_integration.ts` (whose own comment admitted the copy).
 *
 * `shared/` rather than `core/utils/`: the copies span client, server AND
 * adapters, and `shared/` is the only directory all three already import from.
 * `core/` is JavaScript with no `.ts` implementation files, so putting it there
 * would have meant a new `.d.ts` shim for no benefit.
 *
 * WORTH KNOWING BEFORE YOU TOUCH THIS: seed-templates.ts carried a
 * *textually different* variant —
 *   `t ^= t + Math.imul(t ^ (t >>> 7), t | 61)`   (canonical form)
 *   `t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t`   (the other three)
 * They look like different algorithms and are not: the two expressions are
 * algebraically equivalent. Verified empirically before merging — 200,000 draws
 * across 10 seeds (including 0, ±2^31 and every seed used in the codebase)
 * produced zero mismatches. The canonical form is kept below.
 *
 * These outputs are baked into committed evidence, so any change here is a
 * breaking change to run reproducibility.
 */

/**
 * mulberry32 — a tiny, fast, seeded PRNG returning floats in [0, 1).
 *
 * Deterministic for a given seed, which is the whole point: the same seed must
 * reproduce the same fleet, the same noise and the same scenario every time.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller transform: one standard-normal sample from a uniform PRNG. */
export function gaussianNoise(rng: () => number): number {
  let u1 = rng();
  const u2 = rng();
  // log(0) is -Infinity, so redraw rather than emit an infinite sample.
  while (u1 === 0) u1 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
