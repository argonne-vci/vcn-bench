// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Audit Pack Builder for VCN-BENCH
 * Creates audit pack directory with all artifacts and checksums
 */

import {
  mkdirSync,
  existsSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync
} from 'fs';
import { join, basename, relative } from 'path';
import archiver from 'archiver';
import { createWriteStream } from 'fs';
import { sha256File, sha256 } from '../core/utils/hash.js';

export class AuditPackBuilder {
  constructor(runDir, options = {}) {
    this.runDir = runDir;
    this.auditPackDir = join(runDir, options.auditPackName || 'audit_pack');
    this.files = [];
    this.checksums = [];
  }

  async build(manifest) {
    mkdirSync(this.auditPackDir, { recursive: true });

    await this.copyArtifact('run_manifest.json');
    await this.copyArtifact('resolved_scenario.json');
    await this.copyArtifact('scenario.yaml'); // D-08: pre-run scenario YAML
    await this.copyArtifact('telemetry/events.jsonl', 'telemetry/');

    const metricsDir = join(this.runDir, 'metrics');
    if (existsSync(metricsDir)) {
      await this.copyDirectory(metricsDir, 'metrics/');
    }

    // F083(a): index.md MUST be written before checksums.txt. index.md is the
    // human-readable summary a reviewer reads; while it was written last it was
    // absent from checksums.txt, so `sha256sum -c` could not detect a tampered
    // index. checksums.txt itself is the manifest and cannot cover itself.
    await this.generateIndex(manifest);
    this.checksums.push(`${await sha256File(join(this.auditPackDir, 'index.md'))}  index.md`);

    await this.generateChecksums();

    return this.auditPackDir;
  }

  async copyArtifact(relativePath, destSubdir = '') {
    const srcPath = join(this.runDir, relativePath);
    
    if (!existsSync(srcPath)) {
      console.warn(`Warning: Artifact not found: ${relativePath}`);
      return;
    }

    const destDir = join(this.auditPackDir, destSubdir);
    mkdirSync(destDir, { recursive: true });

    const destPath = join(destDir, basename(relativePath));
    copyFileSync(srcPath, destPath);

    const checksum = await sha256File(destPath);
    const relPath = relative(this.auditPackDir, destPath);

    this.files.push({
      path: relPath,
      size: statSync(destPath).size,
      checksum: checksum
    });

    this.checksums.push(`${checksum}  ${relPath}`);
  }

  async copyDirectory(srcDir, destSubdir) {
    const destDir = join(this.auditPackDir, destSubdir);
    mkdirSync(destDir, { recursive: true });

    const files = readdirSync(srcDir);
    
    for (const file of files) {
      const srcPath = join(srcDir, file);
      const stat = statSync(srcPath);

      if (stat.isFile()) {
        const destPath = join(destDir, file);
        copyFileSync(srcPath, destPath);

        const checksum = await sha256File(destPath);
        const relPath = relative(this.auditPackDir, destPath);

        this.files.push({
          path: relPath,
          size: stat.size,
          checksum: checksum
        });

        this.checksums.push(`${checksum}  ${relPath}`);
      }
    }
  }

  async generateChecksums() {
    const checksumPath = join(this.auditPackDir, 'checksums.txt');
    // D-10: sort alphabetically by path portion (everything after the two-space separator)
    const sorted = [...this.checksums].sort((a, b) => {
      const pathA = a.split('  ')[1] ?? '';
      const pathB = b.split('  ')[1] ?? '';
      return pathA.localeCompare(pathB);
    });
    // D-11: normalize backslashes to forward slashes; D-12 + Pitfall 5: strip CR bytes
    const normalized = sorted.map(line => line.replace(/\\/g, '/').replace(/\r/g, ''));
    const content = normalized.join('\n') + '\n';
    // Write as Buffer to bypass Node's Windows text-mode CRLF conversion (D-12)
    writeFileSync(checksumPath, Buffer.from(content, 'utf-8'));
  }

  /**
   * RDECL-08 — the nine operator-declared fields, in their OWN table.
   *
   * Kept physically separate from the Run Information table above, and never merged into
   * it, because everything here was typed by a person and checked against nothing. Every
   * row renders even when absent (em dash), matching Phase 41's always-render-all-rows
   * discipline: a missing row would read as "this run had no such field" rather than "the
   * operator left it blank".
   *
   * `operator_declared: null` (nothing declared, or a manifest predating the field) renders
   * the same nine em-dashed rows — an absent claim is not a claim of absence.
   */
  renderOperatorDeclared(declared) {
    const rows = [
      ['Label', 'label'],
      ['CSMS Product', 'csms_product'],
      ['CSMS Version', 'csms_version'],
      ['Environment', 'environment'],
      ['Tags', 'tags'],
      ['Algorithm', 'algorithm'],
      ['Ticket', 'ticket'],
      ['Operator', 'operator'],
      ['Notes', 'notes'],
    ];

    let out = `## Operator-Declared (Unverified)

| Field | Value |
|-------|-------|
`;
    for (const [label, key] of rows) {
      const raw = declared ? declared[key] : null;
      const value = Array.isArray(raw)
        ? (raw.length > 0 ? raw.join(', ') : '—')
        : (raw === null || raw === undefined || raw === '' ? '—' : String(raw));
      out += `| ${label} | ${value} |\n`;
    }
    out += `
These values were typed by a person when the run was created. They are not verified against
anything the run did, and nothing in this pack confirms them. The measured values are in
\`run_manifest.json\` under \`measured\`.

`;
    return out;
  }

  async generateIndex(manifest) {
    const indexPath = join(this.auditPackDir, 'index.md');

    const overallStatus = this.getOverallStatus();
    const statusIcon = overallStatus === 'pass' ? '✓' : overallStatus === 'fail' ? '✗' : '-';

    let content = `# Audit Pack: ${manifest.run_id}

**Generated:** ${new Date().toISOString()}
**Scenario:** ${manifest.scenario.name}
**Status:** ${statusIcon} ${overallStatus.toUpperCase()}

---

## Run Information

| Field | Value |
|-------|-------|
| Run ID | \`${manifest.run_id}\` |
| Seed | \`${manifest.execution.seed}\` |
| Start Time | ${manifest.execution.start_time} |
| End Time | ${manifest.execution.end_time} |
| Duration | ${manifest.execution.duration_ms}ms |
| VCN Count | ${manifest.cohort.vcn_count} |
| Event Count | ${manifest.telemetry.event_count} |

---

${this.renderOperatorDeclared(manifest.operator_declared)}
---

## Artifacts

| File | Size | SHA-256 |
|------|------|---------|
`;

    for (const file of this.files) {
      const sizeStr = this.formatSize(file.size);
      content += `| \`${file.path}\` | ${sizeStr} | \`${file.checksum.slice(0, 16)}...\` |\n`;
    }

    content += `
---

## Verification

To verify artifact integrity:

\`\`\`bash
cd ${basename(this.auditPackDir)}
sha256sum -c checksums.txt
\`\`\`

---

## Scorecard Summary

`;

    const scorecardPath = join(this.auditPackDir, 'metrics', 'scorecard.json');
    if (existsSync(scorecardPath)) {
      try {
        const scorecard = JSON.parse(readFileSync(scorecardPath, 'utf-8'));
        content += `**Overall Status:** ${scorecard.overall_status.toUpperCase()}\n\n`;
        content += `| Metric | Status | Value | Threshold |\n`;
        content += `|--------|--------|-------|------------|\n`;

        for (const metric of scorecard.metrics) {
          const statusIcon = metric.status === 'pass' ? '✓' : metric.status === 'fail' ? '✗' : '-';
          const value = metric.value !== null ? `${metric.value}${metric.unit || ''}` : 'N/A';
          const threshold = metric.threshold !== null ? `${metric.threshold}${metric.unit || ''}` : '-';
          content += `| ${metric.name} | ${statusIcon} ${metric.status} | ${value} | ${threshold} |\n`;
        }
      } catch (e) {
        // F083(b): the file EXISTS but could not be read or parsed. Saying "not yet
        // generated" here sends a reviewer looking for a missing file instead of a
        // corrupt one. Name the failure.
        content += `**⚠ Scorecard present but unreadable — treat this pack's metrics as unverified.**\n\n`;
        content += `\`${scorecardPath}\` failed to parse: ${e instanceof Error ? e.message : String(e)}\n`;
      }
    } else {
      // NOTE: must point at the TypeScript scorer. This string ships inside audit packs,
      // so a stale command here sends a reviewer to the wrong tool. The superseded Python
      // scorer that this warning originally guarded against was deleted 2026-08-24.
      content += `*Scorecard not yet generated. Run \`npx tsx tools/vcn-bench.js score --run ${this.runDir}\` to generate.*\n`;
    }

    writeFileSync(indexPath, content);
  }

  getOverallStatus() {
    const scorecardPath = join(this.auditPackDir, 'metrics', 'scorecard.json');
    
    if (existsSync(scorecardPath)) {
      try {
        const scorecard = JSON.parse(readFileSync(scorecardPath, 'utf-8'));
        return scorecard.overall_status || 'unknown';
      } catch (e) {
        return 'unknown';
      }
    }
    
    return 'pending';
  }

  formatSize(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }

  async createZip() {
    const zipPath = this.auditPackDir + '.zip';

    return new Promise((resolve, reject) => {
      const output = createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 9 } });

      // F083(c): 'close' alone is not enough. A write failure (disk full, EACCES)
      // emits on the stream, not on the archiver, so without this the promise
      // never settles and the caller hangs instead of reporting the failure.
      output.on('error', reject);
      output.on('close', () => resolve(zipPath));
      archive.on('error', reject);
      archive.on('warning', (err) => {
        // ENOENT here means a file vanished mid-archive — the zip would be short
        // one artifact and still look successful. Everything else is fatal too.
        reject(err);
      });

      archive.pipe(output);
      archive.directory(this.auditPackDir, basename(this.auditPackDir));
      archive.finalize();
    });
  }
}
