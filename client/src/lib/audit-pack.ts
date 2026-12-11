// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Download audit pack — the single consolidated "builds if needed, then
 * downloads" action (RUNDET-03, 49-UI-SPEC.md "Finding: Download audit pack
 * needs real behavior consolidation"). Replaces the former two-button
 * build-then-download flow in run-detail.tsx.
 *
 * Flow: GET /api/runs/:id/audit-pack first (cheapest path — most runs already
 * have a built pack). Only on a 404 NO_AUDIT_PACK does this POST
 * /api/runs/:id/build-audit-pack and retry the GET once. Any other error is
 * surfaced as-is; it never silently builds when the GET failed for an
 * unrelated reason.
 */
import React from "react";
import { useToast } from "@/hooks/use-toast";

/** The locked naming contract (DESIGN.md): audit_<first-8-chars-of-run-id>.zip. */
export function auditPackFilename(runId: string): string {
  return `audit_${runId.slice(0, 8)}.zip`;
}

/**
 * Error-code -> human message map for the build endpoint's known non-2xx
 * responses. A code not in this map falls back to the server's own
 * `error.message`, then to `res.statusText`.
 */
export const AUDIT_PACK_ERROR_MESSAGES: Record<string, string> = {
  NO_MANIFEST: "This run predates audit packs, so no pack can be built for it.",
  RUN_IN_PROGRESS: "The run is still going. Download the audit pack when it finishes.",
  NO_RUN_DIR: "No run files were found on disk for this run.",
};

type FetchImpl = typeof fetch;

export type FetchAuditPackResult =
  | { ok: true; blob: Blob; built: boolean }
  | { ok: false; code?: string; message: string };

async function parseErrorEnvelope(res: Response): Promise<{ code?: string; message?: string }> {
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  return { code: body?.error?.code, message: body?.error?.message };
}

function messageFor(code: string | undefined, serverMessage: string | undefined, res: Response): string {
  if (code && AUDIT_PACK_ERROR_MESSAGES[code]) return AUDIT_PACK_ERROR_MESSAGES[code];
  return serverMessage ?? res.statusText;
}

/**
 * GET-first, build-on-404-NO_AUDIT_PACK, retry-once. See module docblock for
 * the full sequencing contract.
 */
export async function fetchAuditPack(
  runId: string,
  fetchImpl: FetchImpl = fetch,
): Promise<FetchAuditPackResult> {
  const firstRes = await fetchImpl(`/api/runs/${runId}/audit-pack`, { credentials: "include" });

  if (firstRes.ok) {
    const blob = await firstRes.blob();
    return { ok: true, blob, built: false };
  }

  const firstError = await parseErrorEnvelope(firstRes);
  if (firstError.code !== "NO_AUDIT_PACK") {
    return { ok: false, code: firstError.code, message: messageFor(firstError.code, firstError.message, firstRes) };
  }

  const buildRes = await fetchImpl(`/api/runs/${runId}/build-audit-pack`, {
    method: "POST",
    credentials: "include",
  });

  if (!buildRes.ok) {
    const buildError = await parseErrorEnvelope(buildRes);
    return {
      ok: false,
      code: buildError.code,
      message: messageFor(buildError.code, buildError.message, buildRes),
    };
  }

  const secondRes = await fetchImpl(`/api/runs/${runId}/audit-pack`, { credentials: "include" });
  if (!secondRes.ok) {
    const secondError = await parseErrorEnvelope(secondRes);
    return {
      ok: false,
      code: secondError.code,
      message: messageFor(secondError.code, secondError.message, secondRes),
    };
  }

  const blob = await secondRes.blob();
  return { ok: true, blob, built: true };
}

/**
 * Trigger a browser download of `blob` named `filename`. Mirrors the prior
 * inline handler exactly (object URL, temporary anchor, 60s revoke).
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * The single hook run-detail.tsx's "Download audit pack" button calls.
 * `isBuilding` spans the whole GET/POST/GET sequence, and a synchronous
 * in-flight ref guard makes a second activation during that window a no-op
 * (RUNDET-03 concurrency edge) — no second request is ever issued.
 */
export function useAuditPackDownload(runId: string | undefined): {
  download: () => Promise<void>;
  isBuilding: boolean;
} {
  const { toast } = useToast();
  const [isBuilding, setIsBuilding] = React.useState(false);
  const inFlightRef = React.useRef(false);

  const download = React.useCallback(async () => {
    if (!runId) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsBuilding(true);
    try {
      const result = await fetchAuditPack(runId);
      if (!result.ok) {
        toast({ title: "Audit pack unavailable", description: result.message, variant: "destructive" });
        return;
      }
      saveBlob(result.blob, auditPackFilename(runId));
    } catch {
      // Network rejection — without this the promise rejects unhandled and the
      // button gives no feedback at all (F086 parity with the prior handler).
      toast({ title: "Download failed", description: "Unexpected error", variant: "destructive" });
    } finally {
      inFlightRef.current = false;
      setIsBuilding(false);
    }
  }, [runId, toast]);

  return { download, isBuilding };
}
