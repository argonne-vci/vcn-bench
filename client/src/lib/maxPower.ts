// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * computeMaxPowerKwPerVcn — pure derivation of per-VCN max charging power
 * from a scenario's EvModelConfig and a live /api/models lookup map.
 *
 * Why this exists:
 *   The disaggregation panel sums per-VCN maxPowerKw to set the upper bound
 *   on the cap-redistribution algorithm. A hard-coded 50-kW placeholder
 *   silently inflates the demand ceiling for small EVs (Chevy Bolt
 *   ~7.7 kW) and understates it for large ones (Cybertruck ~250 kW).
 *   Either way the disaggregation result is wrong.
 *
 * Contract:
 *   - Returns an array of length `vcnCount`.
 *   - For each VCN index i:
 *       1. If `evModelConfig` is null/undefined → DEFAULT_MAX_POWER_KW
 *       2. Else: modelName = evModelConfig.overrides[String(i)] ?? evModelConfig.default
 *       3. Look up modelsMap.get(modelName)?.maxPowerKw, falling back to
 *          DEFAULT_MAX_POWER_KW when the model is not in the map (unknown
 *          name, /api/models still loading, etc.)
 *   - Pure: same inputs always yield the same output. No I/O, no React.
 *
 * Closes WARNING-2 (HARD-06 / HARD-07).
 */
import type { EvModelConfig } from "./evModels.js";

/** Default per-VCN max charging power (kW) when no EV model lookup is available. */
export const DEFAULT_MAX_POWER_KW = 50;

export function computeMaxPowerKwPerVcn(
  evModelConfig: EvModelConfig | null | undefined,
  vcnCount: number,
  modelsMap: Map<string, { maxPowerKw: number }>,
): number[] {
  const out: number[] = new Array(Math.max(0, vcnCount));
  for (let i = 0; i < out.length; i++) {
    if (!evModelConfig) {
      out[i] = DEFAULT_MAX_POWER_KW;
      continue;
    }
    const modelName = evModelConfig.overrides?.[String(i)] ?? evModelConfig.default;
    const entry = modelsMap.get(modelName);
    out[i] = entry?.maxPowerKw ?? DEFAULT_MAX_POWER_KW;
  }
  return out;
}
