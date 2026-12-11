// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared EV-model picker helpers used by /configure and the
 * scenario-builder run modal.
 */

export type EvModelConfig = {
  default: string;
  overrides: Record<string, string>;
  seed: number | null;
  pool: string[] | null;
};

export interface ModelEntry {
  name: string;
  displayName: string;
  capacityKwh: number;
  maxChargeA: number;
  maxPowerKw: number;
  rampRateUpAPerS: number;
  rampRateDownAPerS: number;
  deadBandUpA: number;
  deadBandDownA: number;
  latencyUpS: number;
  latencyDownS: number;
}

export const DEFAULT_EV_MODEL = "Chevy_Bolt_2017";

export function makeDefaultEvModelConfig(): EvModelConfig {
  return { default: DEFAULT_EV_MODEL, overrides: {}, seed: null, pool: null };
}

/**
 * mulberry32 PRNG — matches seededRandom in ev_models.js so server + UI agree.
 * F050: the implementation now lives in shared/random.ts. Re-exported here
 * because `fleetFromProfile.ts` imports it from this module.
 */
import { mulberry32 } from "@shared/random";
export { mulberry32 };

export function randomizeModels(
  vcnCount: number,
  pool: string[],
  seed?: number
): { overrides: Record<string, string>; actualSeed: number } {
  const actualSeed = seed ?? Math.floor(Math.random() * 1_000_000);
  const rng = mulberry32(actualSeed);
  const overrides: Record<string, string> = {};
  for (let i = 0; i < vcnCount; i++) {
    overrides[String(i)] = pool[Math.floor(rng() * pool.length)];
  }
  return { overrides, actualSeed };
}

export function buildDistributionSummary(overrides: Record<string, string>): string {
  const counts: Record<string, number> = {};
  for (const name of Object.values(overrides)) {
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${n}x ${name.replace(/_/g, " ")}`)
    .join(", ");
}

/**
 * True if `cfg` is functionally the default (no overrides, no randomization,
 * default model). Used to decide whether to include `evModelConfig` in the
 * request body — keeps server logs cleaner.
 */
export function isDefaultEvModelConfig(cfg: EvModelConfig): boolean {
  return (
    cfg.default === DEFAULT_EV_MODEL &&
    Object.keys(cfg.overrides).length === 0 &&
    cfg.seed === null &&
    cfg.pool === null
  );
}
