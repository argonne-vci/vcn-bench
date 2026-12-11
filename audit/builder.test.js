// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { AuditPackBuilder } from './builder.js';

let runDir;
let builder;

beforeEach(() => {
  runDir = join(tmpdir(), 'vcn-bench-audit-test-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
  mkdirSync(runDir, { recursive: true });
  builder = new AuditPackBuilder(runDir);
});

afterEach(() => {
  rmSync(runDir, { recursive: true, force: true });
});

describe('AuditPackBuilder.generateChecksums', () => {
  it('produces alphabetically sorted entries by path portion', async () => {
    builder.checksums = [
      'aaa  run_manifest.json',
      'bbb  metrics/scorecard.json',
      'ccc  audit_pack/index.md',
    ];
    mkdirSync(builder.auditPackDir, { recursive: true });
    await builder.generateChecksums();
    const content = readFileSync(join(builder.auditPackDir, 'checksums.txt'), 'utf-8');
    const lines = content.split('\n').filter(l => l.length > 0);
    expect(lines[0]).toContain('audit_pack/index.md');
    expect(lines[1]).toContain('metrics/scorecard.json');
    expect(lines[2]).toContain('run_manifest.json');
  });

  it('uses LF line endings (no CRLF)', async () => {
    builder.checksums = ['aaa  run_manifest.json', 'bbb  scenario.yaml'];
    mkdirSync(builder.auditPackDir, { recursive: true });
    await builder.generateChecksums();
    const raw = readFileSync(join(builder.auditPackDir, 'checksums.txt'));
    expect(raw.includes(Buffer.from('\r\n'))).toBe(false);
  });

  it('normalizes backslashes to forward slashes in path entries', async () => {
    builder.checksums = ['aaa  metrics\\scorecard.json'];
    mkdirSync(builder.auditPackDir, { recursive: true });
    await builder.generateChecksums();
    const content = readFileSync(join(builder.auditPackDir, 'checksums.txt'), 'utf-8');
    expect(content).toContain('metrics/scorecard.json');
    expect(content).not.toContain('metrics\\scorecard.json');
  });
});

describe('AuditPackBuilder.generateChecksums -- byte-identity', () => {
  it('output is byte-identical for the same input array regardless of push order', async () => {
    const lines = ['ccc  run_manifest.json', 'aaa  scenario.yaml', 'bbb  metrics/scorecard.json'];

    mkdirSync(builder.auditPackDir, { recursive: true });
    builder.checksums = [...lines];
    await builder.generateChecksums();
    const bytes1 = readFileSync(join(builder.auditPackDir, 'checksums.txt'));

    // Reset and use reversed order
    builder.checksums = [...lines].reverse();
    await builder.generateChecksums();
    const bytes2 = readFileSync(join(builder.auditPackDir, 'checksums.txt'));

    expect(bytes1.equals(bytes2)).toBe(true);
  });
});

describe('AuditPackBuilder.build -- scenario.yaml inclusion', () => {
  it('includes scenario.yaml in audit pack when present in runDir', async () => {
    writeFileSync(join(runDir, 'scenario.yaml'), 'name: Test\nversion: 1.0\n');
    writeFileSync(join(runDir, 'run_manifest.json'), '{}');
    writeFileSync(join(runDir, 'resolved_scenario.json'), '{}');
    mkdirSync(join(runDir, 'telemetry'), { recursive: true });
    writeFileSync(join(runDir, 'telemetry', 'events.jsonl'), '');

    const manifest = {
      run_id: 'test',
      scenario: { name: 'Test' },
      execution: {
        seed: 1,
        start_time: '2026-07-16T00:00:00Z',
        end_time: '2026-07-16T00:00:01Z',
        duration_ms: 1000,
        status: 'completed',
      },
      cohort: { vcn_count: 1 },
      telemetry: { event_count: 0 },
    };

    await builder.build(manifest);
    expect(readFileSync(join(builder.auditPackDir, 'scenario.yaml'), 'utf-8')).toBe('name: Test\nversion: 1.0\n');
  });

  // F083(a) — index.md used to be written after checksums.txt, so a tampered
  // index passed `sha256sum -c` unnoticed.
  it('covers index.md with a checksum that matches the file on disk', async () => {
    writeFileSync(join(runDir, 'run_manifest.json'), '{}');
    writeFileSync(join(runDir, 'resolved_scenario.json'), '{}');
    mkdirSync(join(runDir, 'telemetry'), { recursive: true });
    writeFileSync(join(runDir, 'telemetry', 'events.jsonl'), '');

    const manifest = {
      run_id: 'test',
      scenario: { name: 'Test' },
      execution: {
        seed: 1,
        start_time: '2026-07-16T00:00:00Z',
        end_time: '2026-07-16T00:00:01Z',
        duration_ms: 1000,
        status: 'completed',
      },
      cohort: { vcn_count: 1 },
      telemetry: { event_count: 0 },
    };

    await builder.build(manifest);

    const checksums = readFileSync(join(builder.auditPackDir, 'checksums.txt'), 'utf-8');
    const row = checksums.split('\n').find((l) => l.endsWith('  index.md'));
    expect(row).toBeDefined();

    const onDisk = createHash('sha256')
      .update(readFileSync(join(builder.auditPackDir, 'index.md')))
      .digest('hex');
    expect(row.split('  ')[0]).toBe(onDisk);
  });
});

/**
 * RDECL-08 — the audit-pack page must separate what a person CLAIMED from what the run
 * MEASURED. Physical separation on the page is the mechanism: a distinct heading below the
 * Run Information table, never rows merged into it.
 */
describe('AuditPackBuilder.generateIndex -- Operator-Declared (Unverified)', () => {
  const DECLARED = {
    label: 'DECL_LABEL_9Z',
    csms_product: 'DECL_PRODUCT_9Z',
    csms_version: 'DECL_VERSION_9Z',
    environment: 'DECL_ENV_9Z',
    tags: ['decl-tag-9z', 'decl-other-9z'],
    algorithm: 'DECL_ALGO_9Z',
    ticket: 'DECL_TICKET_9Z',
    operator: 'DECL_OPERATOR_9Z',
    notes: 'DECL_NOTES_9Z',
  };

  function manifestWith(operatorDeclared) {
    return {
      run_id: 'test',
      scenario: { name: 'Test' },
      execution: {
        seed: 1,
        start_time: '2026-09-23T00:00:00Z',
        end_time: '2026-09-23T00:00:01Z',
        duration_ms: 1000,
        status: 'completed',
      },
      cohort: { vcn_count: 1 },
      telemetry: { event_count: 0 },
      operator_declared: operatorDeclared,
    };
  }

  async function indexFor(operatorDeclared) {
    await builder.generateIndex(manifestWith(operatorDeclared));
    return readFileSync(join(builder.auditPackDir, 'index.md'), 'utf-8');
  }

  beforeEach(() => {
    mkdirSync(builder.auditPackDir, { recursive: true });
  });

  it('places the heading after Run Information and before Artifacts', async () => {
    const index = await indexFor(DECLARED);
    const runInfo = index.indexOf('## Run Information');
    const declared = index.indexOf('## Operator-Declared (Unverified)');
    const artifacts = index.indexOf('## Artifacts');
    expect(runInfo).toBeGreaterThan(-1);
    expect(declared).toBeGreaterThan(runInfo);
    expect(artifacts).toBeGreaterThan(declared);
  });

  it('renders every declared value', async () => {
    const index = await indexFor(DECLARED);
    for (const marker of [
      'DECL_LABEL_9Z', 'DECL_PRODUCT_9Z', 'DECL_VERSION_9Z', 'DECL_ENV_9Z',
      'decl-tag-9z', 'decl-other-9z', 'DECL_ALGO_9Z', 'DECL_TICKET_9Z',
      'DECL_OPERATOR_9Z', 'DECL_NOTES_9Z',
    ]) {
      expect(index).toContain(marker);
    }
  });

  it('never merges a declared value into the Run Information table', async () => {
    const index = await indexFor(DECLARED);
    const runInfoTable = index.slice(
      index.indexOf('## Run Information'),
      index.indexOf('## Operator-Declared (Unverified)'),
    );
    for (const marker of ['DECL_LABEL_9Z', 'DECL_PRODUCT_9Z', 'DECL_OPERATOR_9Z']) {
      expect(runInfoTable).not.toContain(marker);
    }
  });

  it('says outright that the values are not verified', async () => {
    const index = await indexFor(DECLARED);
    expect(index).toMatch(/not verified/i);
  });

  it('renders all nine rows with em dashes when nothing was declared', async () => {
    const index = await indexFor(null);
    const section = index.slice(
      index.indexOf('## Operator-Declared (Unverified)'),
      index.indexOf('## Artifacts'),
    );
    for (const label of [
      'Label', 'CSMS Product', 'CSMS Version', 'Environment', 'Tags',
      'Algorithm', 'Ticket', 'Operator', 'Notes',
    ]) {
      expect(section).toContain(`| ${label} |`);
    }
    // Nine value cells, every one an em dash.
    expect(section.match(/\| — \|/g) ?? []).toHaveLength(9);
  });

  it('renders an em dash for each field the operator left blank', async () => {
    const index = await indexFor({ label: 'DECL_LABEL_9Z' });
    expect(index).toContain('| Label | DECL_LABEL_9Z |');
    expect(index).toContain('| Notes | — |');
  });

  it('renders tags as a comma-separated list, and an em dash for an empty array', async () => {
    expect(await indexFor({ tags: ['decl-tag-9z', 'decl-other-9z'] }))
      .toContain('| Tags | decl-tag-9z, decl-other-9z |');
    expect(await indexFor({ tags: [] })).toContain('| Tags | — |');
  });

  it('still builds an index for a manifest predating the field', async () => {
    const m = manifestWith(null);
    delete m.operator_declared;
    await builder.generateIndex(m);
    const index = readFileSync(join(builder.auditPackDir, 'index.md'), 'utf-8');
    expect(index).toContain('## Operator-Declared (Unverified)');
    expect(index).toContain('| Label | — |');
  });
});
