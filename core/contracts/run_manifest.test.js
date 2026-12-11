// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import {
  createRunManifest,
  hashConfig,
  CONTRACT_VERSIONS,
  validateRunManifest,
} from './run_manifest.js';

/**
 * F141 — `hashConfig` used to be `JSON.stringify(config, Object.keys(config).sort())`, misusing
 * the replacer allow-list as a key sort. Nested objects collapsed to `{}`, so wildly different
 * runs produced identical fingerprints.
 *
 * These tests pin the two properties the fix must hold at once — insensitive to key ORDER,
 * sensitive to key/value CONTENT at any depth — because satisfying only the first is what the
 * broken version did, and satisfying only the second is what plain `JSON.stringify` would do.
 */
describe('hashConfig — F141', () => {
  // The exact pair from the finding. Both hashed to 964b751d36369ed8 under the old code
  // because `adapter` and `vcn_cohort` serialized as `{}`.
  const prodRun = {
    name: 's', version: '1.0',
    adapter: { type: 'ocpp16j', options: { url: 'ws://prod:8092' } },
    vcn_cohort: { count: 1000 },
  };
  const stubRun = {
    name: 's', version: '1.0',
    adapter: { type: 'stub', options: { url: 'ws://localhost:1' } },
    vcn_cohort: { count: 1000 },
  };

  it('distinguishes a 1000-VCN CitrineOS run from a stub run (the reported collision)', () => {
    expect(hashConfig(prodRun)).not.toBe(hashConfig(stubRun));
    // Neither may still produce the old collision value.
    expect(hashConfig(prodRun)).not.toBe('964b751d36369ed8');
    expect(hashConfig(stubRun)).not.toBe('964b751d36369ed8');
  });

  it('detects a change to a deeply nested value', () => {
    expect(hashConfig({ b: 1, a: { z: 9, b: 2 } }))
      .not.toBe(hashConfig({ b: 1, a: { z: 1000, b: 2 } }));
  });

  it('detects a nested key whose name matches no top-level key (the erased case)', () => {
    // `options.url` was invisible to the old hash: `url` is not a top-level key.
    expect(hashConfig({ adapter: { url: 'ws://a' } }))
      .not.toBe(hashConfig({ adapter: { url: 'ws://b' } }));
  });

  it('ignores key order at every depth', () => {
    const a = { name: 'x', adapter: { type: 't', options: { p: 1, q: 2 } } };
    const b = { adapter: { options: { q: 2, p: 1 }, type: 't' }, name: 'x' };
    expect(hashConfig(a)).toBe(hashConfig(b));
  });

  it('does NOT ignore array order — timeline and schedule step order is meaningful', () => {
    // Primitives, deliberately. An object array would NOT catch a stray `.sort()` in
    // canonicalize: Array.prototype.sort compares String(x), every object stringifies to
    // "[object Object]", the comparison is a tie, and the stable sort leaves order untouched.
    // A mutation adding `.sort()` passed an object-array version of this test. These values
    // do reorder — [30000, 0].sort() is lexicographic and yields [0, 30000].
    expect(hashConfig({ enroll_window_ms: [0, 30000] }))
      .not.toBe(hashConfig({ enroll_window_ms: [30000, 0] }));
    // And the realistic shape, kept for readability.
    expect(hashConfig({ site_limit_schedule: [{ offset_s: 0, kw: 25 }, { offset_s: 60, kw: 100 }] }))
      .not.toBe(hashConfig({ site_limit_schedule: [{ offset_s: 60, kw: 100 }, { offset_s: 0, kw: 25 }] }));
  });

  it('is deterministic and 16 hex chars', () => {
    const h = hashConfig(prodRun);
    expect(h).toBe(hashConfig(prodRun));
    expect(h).toMatch(/^[0-9a-f]{16}$/);
  });

  it('handles an empty config without throwing (the createRunManifest default)', () => {
    expect(hashConfig({})).toMatch(/^[0-9a-f]{16}$/);
  });

  it('bumps the run_manifest contract version so old and new hashes are not compared', () => {
    // config_hash values are incomparable across this boundary; the version is how a consumer
    // can tell which algorithm produced the value it is holding. 1.2.0 (Phase 42) added the
    // `measured` and `operator_declared` blocks; 1.3.0 (Phase 45) added `vcn_config_injection`;
    // the hash algorithm is unchanged since 1.1.0.
    expect(CONTRACT_VERSIONS.run_manifest).toBe('1.3.0');
    const m = createRunManifest({
      runId: 'r', scenarioPath: 'p', scenarioName: 'n', seed: 1,
      startTime: '2026-09-10T00:00:00Z', status: 'completed', vcnCount: 1, eventCount: 0,
    });
    expect(m.schema_version).toBe('1.3.0');
    expect(m.contracts.run_manifest).toBe('1.3.0');
  });

  it('feeds the real manifest fields — adapter config changes move adapter.config_hash', () => {
    const base = {
      runId: 'r', scenarioPath: 'p', scenarioName: 'n', seed: 1,
      startTime: '2026-09-10T00:00:00Z', status: 'completed', vcnCount: 1, eventCount: 0,
    };
    const a = createRunManifest({ ...base, adapterConfig: { type: 'ocpp16j', options: { url: 'ws://a' } } });
    const b = createRunManifest({ ...base, adapterConfig: { type: 'ocpp16j', options: { url: 'ws://b' } } });
    expect(a.adapter.config_hash).not.toBe(b.adapter.config_hash);
  });
});

describe('createRunManifest -- ev_model_seed', () => {
  const baseOptions = {
    runId: 'test-run',
    scenarioPath: 'scenario.yaml',
    scenarioName: 'Test',
    seed: 42,
    startTime: '2026-07-16T00:00:00Z',
    endTime: '2026-07-16T00:00:01Z',
    status: 'completed',
    vcnCount: 1,
    eventCount: 100,
  };

  it('includes ev_model_seed in execution object when provided', () => {
    const manifest = createRunManifest({ ...baseOptions, evModelSeed: 12345 });
    expect(manifest.execution.ev_model_seed).toBe(12345);
  });

  it('sets ev_model_seed to null (not undefined/absent) when evModelSeed omitted', () => {
    const manifest = createRunManifest({ ...baseOptions });
    expect(manifest.execution).toHaveProperty('ev_model_seed');
    expect(manifest.execution.ev_model_seed).toBeNull();
  });
});

/**
 * RDECL-08 / Phase 42 — a value a person typed must never be readable as a measurement.
 *
 * `measured` holds evidence the run produced. `operator_declared` holds claims the operator
 * made. They are top-level siblings and never merge, and `operator_declared: null` means
 * nothing was declared — the same "null is unknown, never a positive" discipline
 * `site_limit_injection` already carries in this file.
 */
describe('createRunManifest — measured vs operator_declared (1.2.0)', () => {
  const baseOptions = {
    runId: 'test-run',
    scenarioPath: 'scenario.yaml',
    scenarioName: 'Test',
    seed: 42,
    startTime: '2026-09-23T00:00:00Z',
    endTime: '2026-09-23T00:00:01Z',
    status: 'completed',
    vcnCount: 1,
    eventCount: 100,
  };

  const DECLARED = {
    label: 'DECLARED_LABEL',
    csmsProduct: 'DECLARED_PRODUCT',
    csmsVersion: 'DECLARED_VERSION',
    environment: 'DECLARED_ENVIRONMENT',
    tags: ['declared-tag-a', 'declared-tag-b'],
    algorithm: 'DECLARED_ALGORITHM',
    ticket: 'DECLARED_TICKET',
    operator: 'DECLARED_OPERATOR',
    notes: 'DECLARED_NOTES',
  };

  it('returns operator_declared === null when nothing was declared, and still validates', () => {
    const m = createRunManifest({ ...baseOptions });
    expect(m).toHaveProperty('operator_declared');
    expect(m.operator_declared).toBeNull();
    expect(validateRunManifest(m).valid).toBe(true);
  });

  it('puts the nine declared values under operator_declared and nowhere else', () => {
    const m = createRunManifest({ ...baseOptions, operatorDeclared: DECLARED });
    expect(m.operator_declared).toEqual({
      label: 'DECLARED_LABEL',
      csms_product: 'DECLARED_PRODUCT',
      csms_version: 'DECLARED_VERSION',
      environment: 'DECLARED_ENVIRONMENT',
      tags: ['declared-tag-a', 'declared-tag-b'],
      algorithm: 'DECLARED_ALGORITHM',
      ticket: 'DECLARED_TICKET',
      operator: 'DECLARED_OPERATOR',
      notes: 'DECLARED_NOTES',
    });

    // The whole point of the namespace: nothing a person typed may appear in a block a
    // reader treats as evidence.
    const evidenceBlocks = JSON.stringify({
      execution: m.execution,
      scenario: m.scenario,
      measured: m.measured,
      adapter: m.adapter,
      cohort: m.cohort,
      telemetry: m.telemetry,
    });
    for (const marker of [
      'DECLARED_LABEL', 'DECLARED_PRODUCT', 'DECLARED_VERSION', 'DECLARED_ENVIRONMENT',
      'declared-tag-a', 'declared-tag-b', 'DECLARED_ALGORITHM', 'DECLARED_TICKET',
      'DECLARED_OPERATOR', 'DECLARED_NOTES',
    ]) {
      expect(evidenceBlocks).not.toContain(marker);
    }
  });

  it('fills absent declared fields with null rather than dropping them', () => {
    const m = createRunManifest({ ...baseOptions, operatorDeclared: { label: 'only-a-label' } });
    expect(m.operator_declared.label).toBe('only-a-label');
    expect(m.operator_declared.notes).toBeNull();
    expect(m.operator_declared.tags).toBeNull();
    expect(Object.keys(m.operator_declared)).toHaveLength(9);
  });

  it('puts the six Phase 41 measured values under measured, leaving execution unchanged', () => {
    const m = createRunManifest({
      ...baseOptions,
      measured: {
        csmsUrl: 'ws://csms.example:8092',
        seed: 42,
        concurrency: 4,
        sampleIntervalMs: 1000,
        siteCapKw: 0,
        appVersion: '1.6.0',
      },
    });
    expect(m.measured).toEqual({
      csms_url: 'ws://csms.example:8092',
      seed: 42,
      concurrency: 4,
      sample_interval_ms: 1000,
      site_cap_kw: 0,
      app_version: '1.6.0',
    });
    // execution keeps exactly the shape it had at 1.1.0.
    expect(Object.keys(m.execution)).toEqual([
      'seed', 'ev_model_seed', 'start_time', 'end_time', 'duration_ms', 'status',
    ]);
  });

  it('defaults every measured value to null when the caller supplies none', () => {
    const m = createRunManifest({ ...baseOptions });
    expect(m.measured).toEqual({
      csms_url: null,
      seed: null,
      concurrency: null,
      sample_interval_ms: null,
      site_cap_kw: null,
      app_version: null,
    });
  });

  it('keeps a measured site cap of 0 — full curtailment is a real measurement', () => {
    const m = createRunManifest({ ...baseOptions, measured: { siteCapKw: 0, concurrency: 0 } });
    expect(m.measured.site_cap_kw).toBe(0);
    expect(m.measured.concurrency).toBe(0);
  });

  it('places both blocks at the top level, as siblings of execution and scenario', () => {
    const m = createRunManifest({ ...baseOptions, operatorDeclared: DECLARED });
    expect(m.execution).not.toHaveProperty('operator_declared');
    expect(m.scenario).not.toHaveProperty('operator_declared');
    expect(m.execution).not.toHaveProperty('measured');
    expect(m.scenario).not.toHaveProperty('measured');
  });

  it('does NOT hard-require either new key — most runs declare nothing', () => {
    const m = createRunManifest({ ...baseOptions, operatorDeclared: DECLARED });
    delete m.operator_declared;
    delete m.measured;
    expect(validateRunManifest(m)).toEqual({ valid: true, errors: [] });
  });
});
