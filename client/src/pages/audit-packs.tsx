// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * AuditPacksPage — v3 reskin, Phase 50 Plan 08 (AUDIT-01, RESP-02).
 *
 * /audit-packs route: drop zone → POST /api/audit-packs/verify → verdict band
 * + KPI strip + Files table + "This pack" / Scenario panels → open the
 * embedded scenario (dedup-or-create, then navigate to the builder). Closes
 * AUDIT-07 and AUDIT-08; this plan reskins to `Audit Packs v3.dc.html` and
 * adds the pack/uncovered facts the v3 design needs (PD-50-14).
 */
import React, { useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { MissingValue } from "@/components/missing-value";
import { cn } from "@/lib/utils";
import { ResponsiveTable, type ResponsiveColumn } from "@/components/table/responsive-table";
import { useViewportWidth, PHONE_BELOW, NARROW_BELOW, TABLET_BELOW } from "@/hooks/useViewportWidth";
import {
  AUDIT_UPLOAD_LIMIT_BYTES,
  describePackFile,
  formatBytes,
  sortFilesChangedFirst,
  classifyUploadError,
  type UploadErrorClassification,
} from "@/lib/audit-pack-view";

type IntegrityRow = { path: string; expected: string; actual: string; match: boolean; size: number };

interface PackInfo {
  runId: string | null;
  runLabel: string | null;
  scenarioName: string | null;
  runStatus: string | null;
  endedAt: string | null;
  appVersion: string | null;
  manifestMatch: boolean | null;
}

type VerifyResult = {
  files: IntegrityRow[];
  yamlContent: string | null;
  yamlHash: string | null;
  pack: PackInfo | null;
  uncovered: string[];
};

function FileDetailExpanded({ row, narrow }: { row: IntegrityRow; narrow: boolean }) {
  const gridClass = narrow
    ? "grid grid-cols-1 gap-x-3 gap-y-0.5 items-baseline"
    : "grid grid-cols-[170px_minmax(0,1fr)] gap-x-3 gap-y-0.5 items-baseline";
  return (
    <div className={cn("flex flex-col gap-2", !narrow && "pl-[140px]")}>
      <div className={gridClass}>
        <span className="text-fs-caption text-text-4">Recorded in checksums.txt</span>
        <span className="font-mono text-fs-caption [overflow-wrap:anywhere]">{row.expected}</span>
      </div>
      <div className={gridClass}>
        <span className="text-fs-caption text-text-4">Hash of this file</span>
        <span
          className={cn(
            "font-mono text-fs-caption [overflow-wrap:anywhere]",
            !row.match && "text-status-fail-text",
          )}
        >
          {row.actual}
        </span>
      </div>
    </div>
  );
}

/** PD-50-16: "completed" / "failed" / "completed_with_errors" (docs/contracts/run_manifest.md). */
function mapRunStatus(status: string | null): string | null {
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "completed_with_errors") return "Completed with errors";
  return status;
}

function formatRunFinished(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: false,
  });
}

/** Inline SVG link arrow — A11Y-01: drawn strokes, never a Unicode glyph. */
function LinkArrow() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className="inline-block">
      <path
        d="M1 9L9 1M9 1H3M9 1V7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function AuditPacksPage() {
  const [, navigate] = useLocation();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [filename, setFilename] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState<number | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const [error, setError] = useState<UploadErrorClassification | null>(null);
  const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null);
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const width = useViewportWidth();

  // ── File upload ─────────────────────────────────────────────────────────
  async function handleFileUpload(file: File) {
    // Client-side checks (run BEFORE any request) — same canonical copy the
    // server's own error codes map to via classifyUploadError.
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError(classifyUploadError({ name: file.name }));
      return;
    }
    if (file.size > AUDIT_UPLOAD_LIMIT_BYTES) {
      setError(classifyUploadError({ size: file.size }));
      return;
    }

    setError(null);
    setVerifyResult(null);
    setFilename(file.name);
    setFileSize(file.size);
    setIsVerifying(true);
    const formData = new FormData();
    formData.append("auditPack", file);
    try {
      const res = await fetch("/api/audit-packs/verify", {
        method: "POST",
        credentials: "include",
        body: formData,
        // NOTE: do NOT set Content-Type — browser sets multipart boundary automatically
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: { code?: string; message?: string } };
        setError(classifyUploadError({ code: err.error?.code, message: err.error?.message }));
        return;
      }
      const result = (await res.json()) as VerifyResult;
      setVerifyResult(result);
    } catch (e) {
      setError({
        title: "This zip can't be checked",
        body: e instanceof Error ? e.message : "Upload failed",
      });
    } finally {
      setIsVerifying(false);
    }
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void handleFileUpload(file);
    e.target.value = ""; // reset so same file can be re-selected
  };

  const handleDragOver = (e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
  };

  const handleDrop = (e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) void handleFileUpload(file);
  };

  // ── Open scenario in builder (dedup-or-create, then navigate) ───────────
  async function handleRecoverScenario() {
    if (!verifyResult?.yamlContent || !verifyResult?.yamlHash) return;
    setIsRecovering(true);
    try {
      // Step 1: dedup lookup
      const findRes = await fetch(
        `/api/scenarios/db/find-by-hash?hash=${encodeURIComponent(verifyResult.yamlHash)}`,
        { credentials: "include" },
      );
      if (findRes.ok) {
        const { scenarioId } = (await findRes.json()) as { scenarioId: string };
        navigate(`/scenarios/${scenarioId}/edit`);
        return;
      }
      // Step 2: create new scenario
      const createRes = await fetch("/api/scenarios/db", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `Recovered Scenario ${new Date().toLocaleDateString()}`,
          yamlContent: verifyResult.yamlContent,
        }),
      });
      if (!createRes.ok) {
        const err = (await createRes.json()) as { error: { message: string } };
        setError({ title: "This zip can't be checked", body: err.error?.message ?? "Failed to create scenario" });
        return;
      }
      const newScenario = (await createRes.json()) as { id: string };
      navigate(`/scenarios/${newScenario.id}/edit`);
    } catch (e) {
      setError({
        title: "This zip can't be checked",
        body: e instanceof Error ? e.message : "Recovery failed",
      });
    } finally {
      setIsRecovering(false);
    }
  }

  // ── Reset to empty state ─────────────────────────────────────────────────
  function handleResetToEmpty() {
    setVerifyResult(null);
    setError(null);
    setFilename(null);
    setFileSize(null);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────
  function isRowOpen(row: IntegrityRow): boolean {
    const override = openRows[row.path];
    if (override !== undefined) return override;
    return !row.match;
  }

  function toggleRow(path: string, current: boolean) {
    setOpenRows((s) => ({ ...s, [path]: !current }));
  }

  const hasPack = !!verifyResult;
  const nBad = verifyResult ? verifyResult.files.filter((f) => !f.match).length : 0;
  const nTotal = verifyResult ? verifyResult.files.length : 0;
  const isModified = nBad > 0;
  const pack = verifyResult?.pack ?? null;
  const packSizeBytes = verifyResult ? verifyResult.files.reduce((sum, f) => sum + f.size, 0) : 0;
  const firstChangedPath = verifyResult?.files.find((f) => !f.match)?.path ?? null;
  const sortedFiles = verifyResult ? sortFilesChangedFirst(verifyResult.files) : [];
  const narrow = width < PHONE_BELOW;
  const scenarioRow = verifyResult?.files.find((f) => f.path === "scenario.yaml");
  const scenarioWarn = isModified && scenarioRow?.match === true;

  const runExistsQuery = useQuery<boolean>({
    queryKey: ["/api/runs", pack?.runId ?? null, "exists-check"],
    queryFn: async () => {
      const res = await fetch(`/api/runs/${pack!.runId}`, { credentials: "include" });
      return res.ok;
    },
    enabled: !!pack?.runId,
    retry: false,
  });

  function metaRow(label: string, value: string | null, mono = false) {
    return (
      <div className="flex flex-col gap-0.5" key={label}>
        <span className="text-fs-caption text-text-4">{label}</span>
        <span
          className={cn(
            "text-fs-label",
            mono && "font-mono [overflow-wrap:anywhere]",
            pack?.manifestMatch === false && "text-text-3",
          )}
        >
          {value ?? <MissingValue className="text-text-4" />}
        </span>
      </div>
    );
  }

  const fileColumns: ResponsiveColumn<IntegrityRow>[] = [
    {
      key: "result",
      header: "Result",
      width: narrow ? "88px" : "104px",
      cell: (row) => (
        <span
          data-testid={`row-status-${row.path}`}
          className={cn(
            "inline-block whitespace-nowrap rounded-control px-2 py-[3px] text-fs-caption font-medium",
            row.match ? "bg-surface-3 text-text-3" : "bg-status-fail-bg text-status-fail-text",
          )}
        >
          {row.match ? "Match" : "Changed"}
        </span>
      ),
    },
    {
      key: "file",
      header: "File",
      cell: (row) => {
        const { dir, base, what } = describePackFile(row.path);
        return (
          <div className="flex min-w-0 flex-col">
            <span className="overflow-hidden text-ellipsis whitespace-nowrap font-mono text-fs-label">
              <span className="text-text-4">{dir}</span>
              {base}
            </span>
            <span className="text-fs-caption text-text-4">
              {what}, {formatBytes(row.size)}
            </span>
          </div>
        );
      },
    },
    {
      key: "sha",
      header: "SHA-256",
      width: "180px",
      minViewport: PHONE_BELOW,
      cell: (row) => (
        <span className={cn("font-mono text-fs-caption", !row.match && "text-status-fail-text")}>
          {row.actual.slice(0, 12)}…
        </span>
      ),
    },
    {
      key: "disclosure",
      header: "",
      width: "56px",
      cell: (row) => {
        const open = isRowOpen(row);
        return (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} hashes for ${row.path}`}
            onClick={() => toggleRow(row.path, open)}
            className="text-fs-caption text-text-3 underline decoration-line-4 underline-offset-[3px] after:absolute after:inset-0 after:content-['']"
          >
            {open ? "Hide" : "Show"}
          </button>
        );
      },
    },
  ];

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
      {/* Header */}
      <div className="flex flex-wrap items-end gap-4 pb-8 pt-10">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h1 className="m-0 text-fs-title font-normal">Audit packs</h1>
            {filename && (
              <span className="font-mono text-fs-label text-text-3 [overflow-wrap:anywhere]">
                {filename}
              </span>
            )}
          </div>
          <span className="max-w-[760px] text-fs-body text-text-3">
            Check that an audit pack hasn&apos;t been changed since VCN Bench created it, and open
            the scenario it was run with.
          </span>
        </div>
        {hasPack && (
          <button
            type="button"
            onClick={handleResetToEmpty}
            className="ml-auto h-10 whitespace-nowrap rounded-control bg-surface-2 px-4 text-fs-label text-text-1 hover:bg-surface-3"
            data-testid="check-another-pack"
          >
            Check another pack
          </button>
        )}
      </div>

      {/* Empty / error / explainer */}
      {!hasPack && !isVerifying && (
        <div className="flex flex-col gap-4">
          {error && (
            <div
              role="alert"
              className="flex flex-col gap-0.5 rounded-panel border border-status-fail bg-status-fail-well px-5 py-4"
            >
              <span className="text-fs-body">{error.title}</span>
              <span className="text-fs-label text-text-3">{error.body}</span>
            </div>
          )}
          <button
            type="button"
            className={cn(
              "flex min-h-[280px] w-full flex-col items-center justify-center gap-3.5 rounded-panel border border-dashed bg-chart-well px-5 py-8 text-center transition-colors hover:bg-surface-1",
              error ? "border-status-fail" : "border-line-4",
            )}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
            data-testid="upload-dropzone"
            aria-label="Upload audit pack ZIP file"
          >
            <h2 className="m-0 text-fs-section font-normal">Drop an audit pack here</h2>
            <span className="text-fs-label text-text-4">
              .zip from Run detail, "Download audit pack," up to 200 MB
            </span>
            <span className="mt-1.5 inline-flex h-10 items-center rounded-control bg-chalk px-4 text-fs-label text-bg-page">
              Choose file
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip"
            className="hidden"
            onChange={handleFileChange}
            aria-label="File input for audit pack ZIP"
          />
          <div className={cn("grid gap-6 pt-6", width < NARROW_BELOW ? "grid-cols-1" : "grid-cols-3")}>
            <div className="flex flex-col gap-1">
              <h3 className="m-0 text-fs-body font-normal">Checksums</h3>
              <span className="text-fs-label text-text-4">
                Every file is hashed (SHA-256) and compared with the hash recorded in
                checksums.txt when the pack was made.
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <h3 className="m-0 text-fs-body font-normal">Result</h3>
              <span className="text-fs-label text-text-4">
                If every hash matches, the pack is exactly what VCN Bench produced. One changed
                byte shows up as a mismatch.
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <h3 className="m-0 text-fs-body font-normal">Scenario</h3>
              <span className="text-fs-label text-text-4">
                Packs that include scenario.yaml can be opened in the scenario builder to re-run
                the same test.
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Checking pack… */}
      {isVerifying && (
        <div className="flex flex-col gap-4 rounded-panel border border-line-2 p-[clamp(20px,2.8vw,32px)]">
          <h2 className="m-0 text-fs-section font-normal">Checking pack…</h2>
          <span className="font-mono text-fs-label text-text-4">
            {filename}, {formatBytes(fileSize ?? 0)}
          </span>
          <div
            role="progressbar"
            aria-label="Checking pack"
            className="h-1.5 overflow-hidden rounded-control bg-surface-3"
          >
            <div className="h-full w-full bg-text-1 motion-safe:animate-pulse" />
          </div>
          <span className="text-fs-label text-text-3">Hashing files on the server.</span>
        </div>
      )}

      {/* Verdict band + KPI strip + Files / This pack */}
      {verifyResult && !isVerifying && (
        <div className="space-y-4">
          {/* Verdict band */}
          <div
            className={
              "flex flex-col gap-2 rounded-panel px-[clamp(20px,2.8vw,40px)] py-6 text-on-status " +
              (isModified ? "bg-status-fail" : "bg-status-pass")
            }
          >
            <span className="text-fs-verdict">{isModified ? "Modified" : "Intact"}</span>
            <span className="text-fs-panel">
              {isModified
                ? `${nBad} of ${nTotal} files changed since the pack was made`
                : `All ${nTotal} files match the checksums recorded when VCN Bench made this pack`}
            </span>
          </div>

          {/* KPI strip */}
          <div className="mt-2 grid grid-cols-3 gap-px overflow-hidden rounded-panel border border-line-2 bg-line-2">
            <div className="flex flex-col gap-2 bg-bg-page px-5 py-[18px]">
              <span className="text-fs-label text-text-4">Files checked</span>
              <span className="text-fs-value">{nTotal}</span>
            </div>
            <div className="flex flex-col gap-2 bg-bg-page px-5 py-[18px]">
              <span className="text-fs-label text-text-4">Changed</span>
              <span className="text-fs-value">{nBad}</span>
            </div>
            <div className="flex flex-col gap-2 bg-bg-page px-5 py-[18px]">
              <span className="text-fs-label text-text-4">Pack size</span>
              <span className="text-fs-value">{formatBytes(packSizeBytes)}</span>
            </div>
          </div>

          {/* What changed */}
          {isModified && firstChangedPath && (
            <div className="mt-3 flex flex-col gap-1 rounded-panel border border-status-fail bg-status-fail-well px-6 py-5">
              <span className="text-fs-label text-status-fail-text">What changed</span>
              <span className="text-fs-panel">{firstChangedPath} is not the file VCN Bench wrote.</span>
              <span className="text-fs-label text-text-3">
                Its hash differs from the one in checksums.txt, so the run ID, timing or declared
                metadata it holds can&apos;t be trusted. The other files are unchanged. Download a
                fresh pack from the run if you still have it.
              </span>
            </div>
          )}

          {/* Main grid: Files (left) / This pack + Scenario (right) */}
          <div
            className={cn(
              "grid items-start gap-x-6 gap-y-10 pt-12",
              width < TABLET_BELOW ? "grid-cols-1" : "grid-cols-[minmax(0,1fr)_380px]",
            )}
          >
            <div className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <h2 className="m-0 text-fs-section font-normal">Files</h2>
                {nBad > 0 && <span className="text-fs-label text-text-4">Changed files first</span>}
              </div>
              <ResponsiveTable<IntegrityRow>
                ariaLabel="Files"
                collapseMode="drop-columns"
                columns={fileColumns}
                rows={sortedFiles}
                getRowKey={(row) => row.path}
                renderExpanded={(row) =>
                  isRowOpen(row) ? <FileDetailExpanded row={row} narrow={narrow} /> : null
                }
                footer={
                  <div className="flex flex-col gap-0.5">
                    <span className="text-fs-label text-text-3">Not covered by checksums</span>
                    <span className="font-mono text-fs-caption text-text-4">
                      {["checksums.txt (the reference itself)", ...verifyResult.uncovered].join(", ")}
                    </span>
                  </div>
                }
              />
            </div>

            <div className="flex flex-col gap-10">
              {pack && (
                <div className="flex flex-col gap-4">
                  <h2 className="m-0 text-fs-section font-normal">This pack</h2>
                  <div className="flex flex-col gap-3.5 rounded-panel border border-line-2 px-6 py-5">
                    {metaRow("Run", pack.runLabel)}
                    {metaRow("Run ID", pack.runId, true)}
                    {metaRow("Scenario", pack.scenarioName, true)}
                    {metaRow("Run result", mapRunStatus(pack.runStatus))}
                    {metaRow("Run finished", formatRunFinished(pack.endedAt))}
                    {metaRow("VCN Bench", pack.appVersion, true)}
                    {pack.manifestMatch === false && (
                      <span className="text-fs-label text-status-fail-text">
                        From run_manifest.json, which failed its check. Don&apos;t rely on these
                        values.
                      </span>
                    )}
                    {pack.runId && runExistsQuery.data === true && (
                      <Link
                        href={`/runs/${pack.runId}`}
                        className="self-start text-fs-label text-text-3 underline decoration-line-4 underline-offset-[4px] hover:text-text-1"
                      >
                        Open run in VCN Bench <LinkArrow />
                      </Link>
                    )}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-3">
                <h3 className="m-0 text-fs-panel font-normal">Scenario</h3>
                <div className="flex flex-col gap-3 rounded-panel border border-line-2 px-6 py-5">
                  {verifyResult.yamlContent ? (
                    <>
                      <span className="text-fs-label text-text-3">
                        Finds this scenario in your library, or saves it as a new one, then opens
                        it in the builder.
                      </span>
                      {scenarioWarn && (
                        <span className="text-fs-label text-status-fail-text">
                          This pack failed its check. scenario.yaml itself matched, but confirm
                          the settings before running.
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRecoverScenario()}
                        disabled={isRecovering}
                        className="h-10 w-full rounded-control bg-chalk text-fs-label text-bg-page disabled:opacity-60"
                        data-testid="recover-scenario"
                      >
                        {isRecovering ? "Recovering…" : "Open scenario in builder"}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="text-fs-label text-text-3">
                        This pack has no scenario.yaml. It was made before VCN Bench started
                        including one, so the scenario can&apos;t be opened from here.
                      </span>
                      <span className="text-fs-label text-text-4">
                        resolved_scenario.json is in the pack and lists the settings that were
                        used.
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
