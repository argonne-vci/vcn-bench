// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * evModelYamlSync — one-way write from EvModelConfig into YAML generator blocks.
 *
 * Implements decisions D-03, D-04, D-05, D-06 from 22-CONTEXT.md (Plan 22-01).
 *
 * D-03: When the picker randomizes (seed + pool), resolve per-VCN assignments
 *       client-side and write concrete model names. The 'random' token is NEVER
 *       written to YAML.
 * D-04: Manual per-VCN assignments from cfg.overrides are written as concrete
 *       model names into ev_model_overrides on the generator block.
 * D-05: The helper is a one-way write — it parses the YAML, updates ev_model
 *       and ev_model_overrides on supported generator blocks, then re-serializes.
 * D-06: ev_model_overrides is keyed by vcn_${i}. The scenario/generator.js
 *       already reads this map (added in Plan 22-01).
 *
 * Supported generator block types: staggered_enroll_then_session, ev_charge_profile.
 * All other block types are left untouched.
 */

import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import {
  type EvModelConfig,
  randomizeModels,
} from "@/lib/evModels";

const SUPPORTED_GENERATOR_TYPES = new Set([
  "staggered_enroll_then_session",
  "ev_charge_profile",
]);

/**
 * Resolve the concrete EV model name for a given VCN index, using the
 * following precedence:
 *   (a) cfg.overrides[String(vcnIndex)] — if it is a non-empty string
 *   (b) randomize result from mulberry32(cfg.seed) + cfg.pool — if seed is
 *       non-null AND pool is a non-empty array (uses randomizeModels to stay
 *       in sync with server-side resolution)
 *   (c) cfg.default
 *
 * This is a side-effect-free pure function.
 */
export function resolvePerVcnModel(
  cfg: EvModelConfig,
  vcnIndex: number,
  vcnCount: number
): string {
  // (a) manual override takes highest precedence
  const manual = cfg.overrides[String(vcnIndex)];
  if (typeof manual === "string" && manual.length > 0) {
    return manual;
  }

  // (b) randomized pool resolution
  if (
    cfg.seed !== null &&
    Array.isArray(cfg.pool) &&
    cfg.pool.length > 0
  ) {
    const { overrides } = randomizeModels(vcnCount, cfg.pool, cfg.seed);
    const resolved = overrides[String(vcnIndex)];
    if (typeof resolved === "string" && resolved.length > 0) {
      return resolved;
    }
  }

  // (c) default
  return cfg.default;
}

/**
 * Sync EvModelConfig into the YAML generator blocks.
 *
 * For every supported generator block (staggered_enroll_then_session,
 * ev_charge_profile):
 *   - Sets block.ev_model = cfg.default
 *   - Computes per-VCN resolved models for i in [0, vcnCount)
 *   - Sets block.ev_model_overrides = { vcn_${i}: model } for every i where
 *     the resolved model differs from cfg.default
 *   - Removes block.ev_model_overrides entirely when all VCNs resolve to
 *     cfg.default (keeps YAML minimal)
 *
 * Non-generator YAML (no generators: key) passes through unchanged.
 * YAML that parses to null / non-object is returned as-is.
 * Unsupported generator block types are left untouched.
 */
export function syncEvModelConfigToYaml(
  yamlString: string,
  cfg: EvModelConfig,
  vcnCount: number
): string {
  // Parse the YAML
  let parsed: unknown;
  try {
    parsed = yamlParse(yamlString);
  } catch {
    return yamlString;
  }

  // If parse produced null / non-object, return as-is
  if (parsed === null || parsed === undefined || typeof parsed !== "object") {
    if (parsed === null || parsed === undefined) {
      return yamlString;
    }
    // Scalars (numbers, strings, booleans)
    return yamlString;
  }

  const doc = parsed as Record<string, unknown>;

  // No generators array — return the re-serialized form (no-op for generator handling)
  if (!doc.generators || !Array.isArray(doc.generators)) {
    return yamlStringify(doc);
  }

  // Pre-compute per-VCN resolved models once (O(vcnCount), not O(vcnCount * generatorCount))
  const resolvedModels: string[] = [];
  for (let i = 0; i < vcnCount; i++) {
    resolvedModels.push(resolvePerVcnModel(cfg, i, vcnCount));
  }

  // Walk generator blocks
  for (const block of doc.generators as Record<string, unknown>[]) {
    if (!SUPPORTED_GENERATOR_TYPES.has(block.type as string)) {
      continue;
    }

    // Set block-level ev_model to cfg.default (never 'random')
    block.ev_model = cfg.default;

    // Build ev_model_overrides: only entries where resolved model differs from default
    const overrideEntries: Record<string, string> = {};
    for (let i = 0; i < vcnCount; i++) {
      if (resolvedModels[i] !== cfg.default) {
        overrideEntries[`vcn_${i}`] = resolvedModels[i];
      }
    }

    if (Object.keys(overrideEntries).length > 0) {
      block.ev_model_overrides = overrideEntries;
    } else {
      delete block.ev_model_overrides;
    }
  }

  return yamlStringify(doc);
}
