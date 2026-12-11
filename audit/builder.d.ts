/**
 * Type shim for `audit/builder.js`. Keep in sync — this is the type system's
 * only view of the module. It previously declared 2 of the 8 public methods and
 * typed `build(manifest: unknown)`, even though `generateIndex` dereferences
 * six manifest fields with no guard (F094).
 */

export interface AuditPackBuilderOptions {
  /** Directory name created under `runDir`. Defaults to `'audit_pack'`. */
  auditPackName?: string;
}

/**
 * The manifest fields `generateIndex` reads. Every one is dereferenced
 * unguarded — a manifest missing `scenario`, `execution`, `cohort`, or
 * `telemetry` throws a TypeError mid-build, after files have already been
 * copied. Typed as required so callers cannot pass a partial manifest.
 */
export interface AuditPackManifest {
  run_id: string;
  scenario: { name: string };
  execution: {
    seed: number | string;
    start_time: string;
    end_time: string;
    duration_ms: number;
  };
  cohort: { vcn_count: number };
  telemetry: { event_count: number };
  /**
   * RDECL-08 — the nine operator-typed claims, rendered into their own
   * `## Operator-Declared (Unverified)` table. Optional and nullable: `null`
   * means nothing was declared, and the key is absent on manifests written
   * before run_manifest 1.2.0. Both render nine em-dashed rows.
   */
  operator_declared?: OperatorDeclaredBlock | null;
}

/** Every field nullable — a null is a blank the operator left, not a measurement. */
export interface OperatorDeclaredBlock {
  label?: string | null;
  csms_product?: string | null;
  csms_version?: string | null;
  environment?: string | null;
  tags?: string[] | null;
  algorithm?: string | null;
  ticket?: string | null;
  operator?: string | null;
  notes?: string | null;
}

export interface AuditPackFileEntry {
  path: string;
  size: number;
}

export class AuditPackBuilder {
  constructor(runDir: string, options?: AuditPackBuilderOptions);

  runDir: string;
  auditPackDir: string;
  files: AuditPackFileEntry[];
  checksums: string[];

  /** Copies artifacts, checksums them, writes index.md. Resolves to `auditPackDir`. */
  build(manifest: AuditPackManifest): Promise<string>;

  /** Missing sources are skipped silently, not treated as an error. */
  copyArtifact(relativePath: string, destSubdir?: string): Promise<void>;
  copyDirectory(srcDir: string, destSubdir: string): Promise<void>;

  /**
   * Writes `checksums.txt`. Note it runs BEFORE `generateIndex`, so `index.md`
   * is absent from the list and cannot be verified by the `sha256sum -c`
   * command index.md itself tells reviewers to run (F083).
   */
  generateChecksums(): Promise<void>;
  generateIndex(manifest: AuditPackManifest): Promise<void>;

  /**
   * RDECL-08 — renders the `## Operator-Declared (Unverified)` markdown table.
   * Always nine rows; an em dash for a null, absent or empty value.
   */
  renderOperatorDeclared(declared: OperatorDeclaredBlock | null | undefined): string;

  /** `'pending'` when no scorecard exists; `'unknown'` when one exists but is unreadable. */
  getOverallStatus(): string;
  formatSize(bytes: number): string;

  /** Resolves to the zip path. Rejects on archiver errors only (F083c). */
  createZip(): Promise<string>;
}
