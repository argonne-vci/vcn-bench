// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CBID (charge box identity) ↔ YAML sync.
 *
 * The CBID is the station-level name a VCN presents to the CSMS — it is the
 * WebSocket URL path and the BootNotification identity, and it is what a CSMS
 * that pre-registers stations matches against. It is NOT an "EVSE ID": OCPP 1.6J
 * has no EVSE ID string, only an integer connectorId.
 *
 * This module is the direct analogue of `evModelYamlSync.ts`, and deliberately
 * so. Like the EV-model picker, it writes into the RAW YAML rather than through
 * `BuilderState`. That is not incidental: `builderStateToYaml` reconstructs the
 * adapter block from a fixed set of fields, so anything it does not know about
 * is dropped on save. Routing through the raw document is what makes these
 * settings survive a round trip.
 *
 * Resolution precedence, matching `adapters/ocpp16j/ocpp_messaging.ts`
 * `getChargeBoxIdentity` exactly:
 *
 *   1. adapter.options.cbid_overrides[vcn_<i>]
 *   2. adapter.options.charge_box_identity   (cohort-wide; only sane at count 1)
 *   3. adapter.options.cbid_prefix + _%03d
 *   4. the VCN's generated id — not knowable in the builder, shown as a hint
 *
 * If these two ever disagree, the adapter is right and this file is wrong.
 */

import { parse as yamlParse, stringify as yamlStringify } from "yaml";

/** Fallback prefix, mirroring DEFAULT_CBID_PREFIX in scenarioBuilder.ts. */
export const DEFAULT_CBID_PREFIX = "VCN-BENCH";

/** Where a VCN's displayed identity came from. */
export type CbidOrigin = "prefix" | "custom" | "cohort";

export interface CbidConfig {
  /** adapter.options.cbid_prefix */
  prefix: string;
  /** Sparse per-VCN overrides, keyed by ordinal index as a string. */
  overrides: Record<string, string>;
}

export const EMPTY_CBID_CONFIG: CbidConfig = {
  prefix: DEFAULT_CBID_PREFIX,
  overrides: {},
};

/**
 * The identity a prefix produces for a given VCN index.
 *
 * Three-digit zero padding, matching the adapter. Note the adapter pads to a
 * MINIMUM of three digits rather than truncating, so index 1000 yields
 * `PREFIX_1000`, not `PREFIX_000`.
 */
export function cbidFromPrefix(prefix: string, index: number): string {
  return `${prefix}_${String(index).padStart(3, "0")}`;
}

/**
 * Resolve the identity a VCN will present, and say where it came from.
 *
 * `cohortIdentity` is `adapter.options.charge_box_identity`, which applies to
 * every VCN at once — pass it so the UI can show the user that their prefix is
 * being ignored, rather than silently displaying a value the run will not use.
 */
export function resolveCbid(
  cfg: CbidConfig,
  index: number,
  cohortIdentity?: string | null,
): { value: string; origin: CbidOrigin } {
  const override = cfg.overrides[String(index)];
  if (typeof override === "string" && override.length > 0) {
    return { value: override, origin: "custom" };
  }
  if (typeof cohortIdentity === "string" && cohortIdentity.length > 0) {
    return { value: cohortIdentity, origin: "cohort" };
  }
  return { value: cbidFromPrefix(cfg.prefix || DEFAULT_CBID_PREFIX, index), origin: "prefix" };
}

/** Every resolved identity for a cohort, in VCN order. */
export function resolveAllCbids(
  cfg: CbidConfig,
  vcnCount: number,
  cohortIdentity?: string | null,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < vcnCount; i++) {
    out.push(resolveCbid(cfg, i, cohortIdentity).value);
  }
  return out;
}

/**
 * Filter an arbitrary parsed value down to the `vcn_<digits>` → non-empty
 * string entries that mean anything to the adapter, re-keyed by plain index
 * (the `vcn_` prefix exists only in the YAML — see `readCbidConfigFromYaml`).
 *
 * Shared by `readCbidConfigFromYaml` (raw YAML) and `yamlToBuilderState`
 * (adapter options already pulled out of the parsed document), so both ever
 * agree on what counts as a real override.
 */
export function normalizeCbidOverrides(raw: unknown): Record<string, string> {
  const overrides: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      // Only `vcn_<digits>` keys mean anything to the adapter; anything else
      // would be silently ignored at run time, so do not surface it as an
      // override the user can see and trust.
      const m = /^vcn_(\d+)$/.exec(key);
      if (!m) continue;
      if (typeof value !== "string" || value.length === 0) continue;
      overrides[m[1]] = value;
    }
  }
  return overrides;
}

/**
 * Read the CBID config back out of a scenario YAML string.
 *
 * Keys in the returned `overrides` are plain indices (`"0"`), matching how
 * `EvModelConfig.overrides` is held in UI state; the `vcn_` prefix exists only
 * in the YAML. Keeping the two representations distinct is what stops a
 * `vcn_vcn_0` bug on the next write.
 */
export function readCbidConfigFromYaml(yamlString: string): CbidConfig {
  let parsed: unknown;
  try {
    parsed = yamlParse(yamlString);
  } catch {
    return { ...EMPTY_CBID_CONFIG, overrides: {} };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...EMPTY_CBID_CONFIG, overrides: {} };
  }

  const doc = parsed as Record<string, unknown>;
  const adapter = doc.adapter as Record<string, unknown> | undefined;
  const options =
    adapter && typeof adapter === "object" && !Array.isArray(adapter)
      ? ((adapter.options as Record<string, unknown> | undefined) ?? {})
      : {};

  const prefix =
    typeof options.cbid_prefix === "string" && options.cbid_prefix.length > 0
      ? options.cbid_prefix
      : DEFAULT_CBID_PREFIX;

  const overrides = normalizeCbidOverrides(options.cbid_overrides);

  return { prefix, overrides };
}

/** `adapter.options.charge_box_identity`, if the scenario sets one. */
export function readCohortIdentityFromYaml(yamlString: string): string | null {
  let parsed: unknown;
  try {
    parsed = yamlParse(yamlString);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const adapter = (parsed as Record<string, unknown>).adapter as Record<string, unknown> | undefined;
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) return null;
  const options = (adapter.options as Record<string, unknown> | undefined) ?? {};
  const v = options.charge_box_identity;
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Write a CBID config into a scenario YAML string.
 *
 * Sparse by construction: an entry is emitted only where the resolved identity
 * differs from what the prefix would produce, and the `cbid_overrides` key is
 * deleted outright when nothing differs. A 1000-VCN scenario with three custom
 * identities stays three lines.
 *
 * Returns the input unchanged if it does not parse, or parses to something that
 * is not a mapping — same contract as `syncEvModelConfigToYaml`.
 */
export function syncCbidConfigToYaml(
  yamlString: string,
  cfg: CbidConfig,
  vcnCount: number,
): string {
  let parsed: unknown;
  try {
    parsed = yamlParse(yamlString);
  } catch {
    return yamlString;
  }
  if (parsed === null || parsed === undefined || typeof parsed !== "object" || Array.isArray(parsed)) {
    return yamlString;
  }

  const doc = parsed as Record<string, unknown>;

  // A scenario with no adapter block runs on the stub adapter, which has no
  // identity concept. Adding one here would silently switch the adapter, so
  // leave it alone.
  const adapter = doc.adapter as Record<string, unknown> | undefined;
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) {
    return yamlStringify(doc);
  }

  const options = (adapter.options as Record<string, unknown> | undefined) ?? {};
  adapter.options = options;

  const prefix = cfg.prefix || DEFAULT_CBID_PREFIX;
  options.cbid_prefix = prefix;

  const overrideEntries: Record<string, string> = {};
  for (let i = 0; i < vcnCount; i++) {
    const custom = cfg.overrides[String(i)];
    if (typeof custom !== "string" || custom.length === 0) continue;
    // Only persist a genuine difference — an "override" equal to the derived
    // value is noise that would grow the file for no behavioural change.
    if (custom === cbidFromPrefix(prefix, i)) continue;
    overrideEntries[`vcn_${i}`] = custom;
  }

  if (Object.keys(overrideEntries).length > 0) {
    options.cbid_overrides = overrideEntries;
  } else {
    delete options.cbid_overrides;
  }

  return yamlStringify(doc);
}

/**
 * Parse a pasted block of identities, one per line, into an override map.
 *
 * Blank lines are skipped rather than treated as "clear this VCN", because the
 * common source of a pasted list is a spreadsheet column with trailing newlines.
 * Lines beyond `vcnCount` are reported rather than silently dropped.
 */
export function parsePastedCbids(
  text: string,
  vcnCount: number,
): { overrides: Record<string, string>; used: number; ignored: number } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const overrides: Record<string, string> = {};
  const used = Math.min(lines.length, vcnCount);
  for (let i = 0; i < used; i++) overrides[String(i)] = lines[i];

  return { overrides, used, ignored: Math.max(0, lines.length - vcnCount) };
}
