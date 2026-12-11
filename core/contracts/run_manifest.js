// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Run Manifest Contract v1
 * Defines the structure and validation for run_manifest.json
 */

import { createHash } from 'crypto';

// F141 — `hashConfig` was rewritten after 1.0.0. A `config_hash` on a 1.0.0 manifest is NOT
// comparable with one produced by any later version: the identical scenario hashes
// differently across that boundary. Treat a 1.0.0 hash as meaningless.
//
// 1.2.0 (Phase 42, RDECL-08) — added the top-level `measured` and `operator_declared` blocks.
// Additive only; the hash algorithm is unchanged since F141, so hashes ARE comparable
// between every post-1.0.0 version.
//
// 1.3.0 (Phase 45, OPTI-02) — added the top-level `vcn_config_injection` block. Additive
// only; the hash algorithm is unchanged since F141, so hashes remain comparable across every
// post-1.0.0 version.
export const RUN_MANIFEST_VERSION = '1.3.0';

export const CONTRACT_VERSIONS = {
  run_manifest: '1.3.0',
  telemetry_events: '1.0.0',
  scorecard: '1.0.0'
};

/**
 * Recursively sort object keys so semantically identical configs serialize identically.
 *
 * Arrays keep their order — order is meaningful in a scenario (`timeline`, `site_limit_schedule`
 * steps), so sorting them would erase a real difference.
 *
 * @param {unknown} value
 * @returns {unknown} a key-sorted deep copy suitable for JSON.stringify
 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;
  // Non-plain objects (Date, Map, class instances) are not expected in a resolved scenario —
  // they cannot survive the YAML/JSON round trip that produces one. Object.keys() on them
  // yields own enumerable keys, which degrades gracefully rather than throwing.
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

/**
 * Stable 16-hex-char fingerprint of a config object.
 *
 * F141: the previous implementation was `JSON.stringify(config, Object.keys(config).sort())`.
 * The second argument of `JSON.stringify` is a **replacer allow-list, not a sort order** — it
 * kept only property names drawn from the TOP-LEVEL key set and applied that filter at every
 * depth, so nested objects collapsed to `{}`. A 1000-VCN production run and a 1-VCN stub run
 * both hashed to `964b751d36369ed8`, because `adapter` and `vcn_cohort` were erased. On a real
 * scenario only 1710 of 9782 bytes were reaching the hash.
 *
 * Deleting the second argument alone would NOT have been a fix: plain `JSON.stringify` is
 * order-sensitive, so two YAML files differing only in key order would hash differently —
 * trading a false negative for a false positive. Hence `canonicalize`.
 *
 * Throws on cyclic input, exactly as the previous implementation did.
 *
 * @param {object} config
 * @returns {string} first 16 hex chars of the SHA-256
 */
export function hashConfig(config) {
  const normalized = JSON.stringify(canonicalize(config));
  return createHash('sha256').update(normalized).digest('hex').substring(0, 16);
}

/** The nine operator-declared keys, in the order every surface renders them. */
const DECLARED_KEYS = [
  ['label', 'label'],
  ['csmsProduct', 'csms_product'],
  ['csmsVersion', 'csms_version'],
  ['environment', 'environment'],
  ['tags', 'tags'],
  ['algorithm', 'algorithm'],
  ['ticket', 'ticket'],
  ['operator', 'operator'],
  ['notes', 'notes'],
];

/** The six Phase 41 measured keys. */
const MEASURED_KEYS = [
  ['csmsUrl', 'csms_url'],
  ['seed', 'seed'],
  ['concurrency', 'concurrency'],
  ['sampleIntervalMs', 'sample_interval_ms'],
  ['siteCapKw', 'site_cap_kw'],
  ['appVersion', 'app_version'],
];

/**
 * Map a camelCase input object onto snake_case manifest keys, filling every declared key
 * with null when absent.
 *
 * `?? null` and not a truthiness check: `site_cap_kw: 0` is full curtailment and a real
 * measurement, exactly as `validateSiteLimitSchedule` treats `kw: 0` in server/bridge.ts.
 */
function mapKeys(pairs, input) {
  const out = {};
  for (const [from, to] of pairs) out[to] = input?.[from] ?? null;
  return out;
}

export function createRunManifest(options) {
  const {
    runId,
    scenarioPath,
    scenarioName,
    scenarioConfig = {},
    adapterConfig = {},
    timeConfig = {},
    seed,
    evModelSeed = null,
    startTime,
    endTime,
    status,
    vcnCount,
    eventCount,
    artifacts = {},
    siteLimitInjection = null,
    vcnConfigInjection = null,
    measured = null,
    operatorDeclared = null
  } = options;

  const durationMs = endTime 
    ? new Date(endTime).getTime() - new Date(startTime).getTime()
    : 0;

  return {
    schema_version: RUN_MANIFEST_VERSION,
    contracts: {
      run_manifest: CONTRACT_VERSIONS.run_manifest,
      telemetry_events: CONTRACT_VERSIONS.telemetry_events,
      scorecard: CONTRACT_VERSIONS.scorecard
    },
    run_id: runId,
    scenario: {
      path: scenarioPath,
      name: scenarioName,
      config_hash: hashConfig(scenarioConfig)
    },
    adapter: {
      type: adapterConfig.type || 'stub',
      config_hash: hashConfig(adapterConfig)
    },
    time: {
      mode: timeConfig.mode || 'real_time',
      speed: timeConfig.speed || 1
    },
    execution: {
      seed: seed,
      ev_model_seed: evModelSeed,
      start_time: startTime,
      end_time: endTime,
      duration_ms: durationMs,
      status: status
    },
    cohort: {
      vcn_count: vcnCount
    },
    telemetry: {
      event_count: eventCount
    },
    // F138: whether the scenario's site_limit_schedule actually reached the Opti-VGI sidecar.
    // null on paths that never attempt injection (CLI runner, loadtest engine) and on runs
    // recorded before this field existed — consumers must treat null as "unknown", NOT as
    // "applied". See SiteLimitInjection in server/bridge.ts for the shape.
    site_limit_injection: siteLimitInjection,
    // OPTI-02 (1.3.0) — whether the per-VCN config (energy target + power ceiling) actually
    // reached the Opti-VGI sidecar's /vcn_config endpoint. `null` means unknown — the CLI and
    // loadtest paths never attempt this injection, and runs predating this field carry `null`.
    // A consumer must never read `null` as `applied`. See VcnConfigInjection in
    // server/bridge.ts for the shape.
    vcn_config_injection: vcnConfigInjection,
    // RDECL-08 (1.2.0) — EVIDENCE. The six values Phase 41 resolved from what the run
    // actually did: the effective CSMS URL the adapter was given, the seed, the handshake
    // concurrency, the MeterValues sample interval, the resolved site cap and the app
    // version. A null field is unknown or not applicable, never a positive; `site_cap_kw: 0`
    // is full curtailment and a real value.
    measured: mapKeys(MEASURED_KEYS, measured),
    // RDECL-08 (1.2.0) — CLAIMS. The nine fields a person typed. They are UNVERIFIED and
    // must never be read as, or merged into, a measurement: nothing here is checked against
    // the run. `null` for the whole block means nothing was declared — the same "null is
    // unknown, never a positive" discipline as `site_limit_injection` above. A null inside
    // the block means that one field was left blank.
    operator_declared: operatorDeclared ? mapKeys(DECLARED_KEYS, operatorDeclared) : null,
    artifacts: {
      run_manifest: artifacts.runManifest || 'run_manifest.json',
      resolved_scenario: artifacts.resolvedScenario || 'resolved_scenario.json',
      telemetry_events: artifacts.telemetryEvents || 'telemetry/events.jsonl',
      logs_dir: artifacts.logsDir || 'logs/',
      metrics_dir: artifacts.metricsDir || 'metrics/',
      audit_pack: artifacts.auditPack || 'audit_pack/'
    }
  };
}

export function validateRunManifest(manifest) {
  const errors = [];

  if (!manifest.schema_version) {
    errors.push('Missing schema_version');
  }
  if (!manifest.contracts) {
    errors.push('Missing contracts');
  }
  if (!manifest.run_id) {
    errors.push('Missing run_id');
  }
  if (!manifest.scenario?.path) {
    errors.push('Missing scenario.path');
  }
  if (!manifest.scenario?.config_hash) {
    errors.push('Missing scenario.config_hash');
  }
  if (!manifest.adapter?.type) {
    errors.push('Missing adapter.type');
  }
  if (!manifest.adapter?.config_hash) {
    errors.push('Missing adapter.config_hash');
  }
  if (!manifest.execution?.start_time) {
    errors.push('Missing execution.start_time');
  }
  if (!manifest.execution?.status) {
    errors.push('Missing execution.status');
  }
  if (manifest.cohort?.vcn_count === undefined) {
    errors.push('Missing cohort.vcn_count');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}
