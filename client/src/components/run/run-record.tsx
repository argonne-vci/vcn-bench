// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 49 (RUNDET-01) — the standalone "Run record" block, matching
 * `Run Detail v8.dc.html` lines 144-163. Lifted out of `run-detail.tsx`
 * (Phase 41/42's MEASURED + OPERATOR-DECLARED blocks and the EV Model card)
 * so Plan 49-07 can mount it in place of the page's inline copies.
 *
 * `buildMetadataPatchBody` and `runToFormValue` are moved verbatim (including
 * their doc comments) from `run-detail.tsx` — same behaviour, same PATCH
 * contract, now with exactly one home.
 */
import React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { MissingValue } from "@/components/run/field";
import {
  RunMetadataForm, type RunMetadataFormValue,
} from "@/components/run/run-metadata-form";
import { DECLARED_FIELD_LABELS } from "@shared/declared-metadata";
import { formatRelativeTime } from "@/lib/format";
import type { Run } from "@shared/schema";

// D-07 shape check: only integer values render with no decimal places.
function fmtMs(value: number): string {
  return `${value} ms`;
}

function fmtKw(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)} kW`;
}

/**
 * The flat form value → the `PATCH /api/runs/:id/metadata` body.
 *
 * Deliberately NOT `buildDeclaredMetadataBody` from the run modal. That one
 * OMITS an empty field, which is right for a create: an untouched field should
 * not be sent. On PATCH the two intents are opposite — plan 42-03 made an absent
 * key mean "leave it alone" and an explicitly empty one mean "clear it". Omitting
 * an emptied field here would make a wrong claim permanent, and a revision route
 * that cannot revise is the one thing this dialog must not be.
 *
 * So every one of the nine keys is always sent, and the four operator keys are
 * nested the way the API stores them.
 */
export function buildMetadataPatchBody(
  value: RunMetadataFormValue,
): Record<string, unknown> {
  return {
    label: value.label ?? "",
    csmsProduct: value.csmsProduct ?? "",
    csmsVersion: value.csmsVersion ?? "",
    environment: value.environment ?? "",
    tags: value.tags ?? [],
    operatorMetadata: {
      algorithm: value.algorithm ?? "",
      ticket: value.ticket ?? "",
      operator: value.operator ?? "",
      notes: value.notes ?? "",
    },
  };
}

/** The stored run → the flat shape `RunMetadataForm` takes. */
export function runToFormValue(run: Run): RunMetadataFormValue {
  const meta = run.operatorMetadata ?? {};
  const value: RunMetadataFormValue = {};
  if (run.label) value.label = run.label;
  if (run.csmsProduct) value.csmsProduct = run.csmsProduct;
  if (run.csmsVersion) value.csmsVersion = run.csmsVersion;
  if (run.environment) value.environment = run.environment;
  if (run.tags && run.tags.length > 0) value.tags = run.tags;
  if (meta.algorithm) value.algorithm = meta.algorithm;
  if (meta.ticket) value.ticket = meta.ticket;
  if (meta.operator) value.operator = meta.operator;
  if (meta.notes) value.notes = meta.notes;
  return value;
}

/** Underscore-separated model identifiers display with spaces. */
function modelDisplayName(model: string): string {
  return model.replace(/_/g, " ");
}

interface EvModelConfigShape {
  default?: string;
  overrides?: Record<string, string>;
  pool?: string[] | null;
  vcnIds?: string[];
}

/**
 * The EV models disclosure (Run Detail v8.dc.html lines 156-162). Only
 * rendered by the caller when `evModelConfig?.default` is a non-empty string.
 */
function EvModelsDisclosure({ cfg }: { cfg: EvModelConfigShape }) {
  const [open, setOpen] = React.useState(false);
  const pool = cfg.pool && cfg.pool.length > 0 ? cfg.pool : null;
  const overrides = cfg.overrides ?? {};
  const overrideEntries = Object.entries(overrides);
  const vcnIds = cfg.vcnIds ?? [];

  const clauses = [
    pool ? `${pool.length} models in pool` : null,
    `default ${modelDisplayName(cfg.default!)}`,
    overrideEntries.length > 0
      ? `${overrideEntries.length} per-VCN overrides`
      : "no per-VCN overrides",
  ].filter(Boolean);

  return (
    <div className="flex flex-col gap-4 rounded-panel border border-line-2 px-6 py-5">
      <h3 className="m-0 font-normal">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full flex-wrap items-baseline gap-x-4 gap-y-1 bg-transparent p-0 text-left text-text-1"
        >
          <span className="text-fs-panel">EV models</span>
          <span className="text-fs-label text-text-4">{clauses.join(", ")}</span>
          <span className="ml-auto text-fs-label text-text-3 underline underline-offset-4">
            {open ? "Hide" : "Show"}
          </span>
        </button>
      </h3>
      {open && (
        <>
          {pool && (
            <div className="flex flex-wrap gap-2">
              {pool.map((model) => (
                <span
                  key={model}
                  className="rounded-control bg-surface-3 px-2.5 py-1 text-fs-label text-text-2"
                >
                  {modelDisplayName(model)}
                </span>
              ))}
            </div>
          )}
          {overrideEntries.length > 0 && (
            <div className="grid gap-x-6 gap-y-2 text-fs-label text-text-4 sm:grid-cols-2 lg:grid-cols-4">
              {overrideEntries.map(([index, model]) => (
                <span key={index}>
                  <span className="font-mono text-fs-caption text-text-1">
                    {vcnIds[Number(index)] ?? `#${index}`}
                  </span>
                  <svg
                    aria-hidden="true"
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    className="mx-1.5 inline"
                    style={{ display: "inline" }}
                  >
                    <path
                      d="M2 6H10M10 6L6.5 2.5M10 6L6.5 9.5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className="sr-only"> uses </span>
                  {modelDisplayName(model)}
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Label/value stack used by both System-recorded and Operator-declared panels. */
function RecordField({
  label,
  value,
  caption,
  valueClassName = "text-fs-label text-text-1 [overflow-wrap:anywhere]",
}: {
  label: string;
  value: React.ReactNode;
  caption?: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-fs-label text-text-4">{label}</span>
      <span className={valueClassName}>{value}</span>
      {caption && <span className="text-fs-caption text-text-4">{caption}</span>}
    </div>
  );
}

type RunRecordRun = Run & { metadataEditedByUsername: string | null };

export function RunRecord({ run }: { run: RunRecordRun }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [editOpen, setEditOpen] = React.useState(false);
  const [metadataDraft, setMetadataDraft] = React.useState<RunMetadataFormValue>({});

  const evCfg = run.evModelConfig as EvModelConfigShape | null | undefined;

  const declaredMetadata = run.operatorMetadata ?? {};
  // "Declared anything at all" — the empty state is reserved for genuinely zero
  // fields. An empty tag array is not a declaration, so it is checked by
  // length, not by truthiness of the array object.
  const hasAnyDeclaredField = Boolean(
    run.label ||
      run.csmsProduct ||
      run.csmsVersion ||
      run.environment ||
      (run.tags && run.tags.length > 0) ||
      declaredMetadata.algorithm ||
      declaredMetadata.ticket ||
      declaredMetadata.operator ||
      declaredMetadata.notes,
  );

  /**
   * Save the declared metadata. Raw `fetch` rather than `apiRequest` on purpose:
   * `apiRequest` throws `"${status}: ${text}"` on a non-2xx, which buries the
   * server's own `{ error: { message } }` envelope inside a prefixed string. The
   * toast is supposed to show that message, so this reads the envelope itself.
   */
  const saveMetadataMutation = useMutation({
    mutationFn: async (value: RunMetadataFormValue) => {
      const res = await fetch(`/api/runs/${run.id}/metadata`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(buildMetadataPatchBody(value)),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        const message = (body as { error?: { message?: string } } | null)?.error?.message;
        throw new Error(message || "Check your connection and try again.");
      }
      return res.json();
    },
    onSuccess: () => {
      setEditOpen(false);
      // Re-render the block from the server's answer — no page reload. The
      // list shows label and tags too, so it goes stale on the same edit.
      queryClient.invalidateQueries({ queryKey: ["/api/runs", run.id] });
      queryClient.invalidateQueries({ queryKey: ["/api/runs"] });
      toast({ title: "Run details saved" });
    },
    onError: (err: Error) => {
      // The dialog stays open and `metadataDraft` is untouched, so every typed
      // value survives and the operator can retry without retyping.
      toast({
        title: "Couldn't save run details",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  function openMetadataEditor() {
    setMetadataDraft(runToFormValue(run));
    setEditOpen(true);
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-4 lg:grid-cols-2">
        {/* System-recorded — MEASURED provenance, cannot be edited. */}
        <div
          data-testid="system-recorded-block"
          className="flex min-w-0 flex-col gap-5 rounded-panel border border-line-2 p-[clamp(16px,1.7vw,24px)]"
        >
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <h3 className="m-0 text-fs-panel font-normal">System-recorded</h3>
            <span className="rounded-control bg-surface-3 px-2 py-[3px] text-fs-caption text-text-3">
              Cannot be edited
            </span>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-4">
            <RecordField
              label="CSMS endpoint"
              value={run.csmsUrl != null ? run.csmsUrl : <MissingValue />}
              valueClassName="font-mono text-fs-caption text-text-1 [overflow-wrap:anywhere]"
            />
            <RecordField
              label="Seed"
              value={run.seed != null ? run.seed : <MissingValue />}
            />
            <RecordField
              label="Concurrency"
              value={run.concurrency != null ? run.concurrency : <MissingValue />}
            />
            <RecordField
              label="Sample interval"
              value={run.sampleIntervalMs != null ? fmtMs(run.sampleIntervalMs) : <MissingValue />}
            />
            <RecordField
              label="Site limit"
              value={run.siteCapKw != null ? fmtKw(run.siteCapKw) : <MissingValue />}
              caption="min of active schedule, if scheduled"
            />
            <RecordField
              label="VCN Bench"
              value={run.appVersion != null ? run.appVersion : <MissingValue />}
            />
          </div>
        </div>

        {/* Operator-declared — typed by a person, never used in scoring. */}
        <div
          data-testid="operator-declared-block"
          className="flex min-w-0 flex-col gap-5 rounded-panel border border-dashed border-line-4 p-[clamp(16px,1.7vw,24px)]"
        >
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <h3 className="m-0 text-fs-panel font-normal">Operator-declared</h3>
            <span className="rounded-control bg-status-fail-bg px-2 py-[3px] text-fs-caption text-status-fail-text">
              Unverified, not used in scoring
            </span>
            {/* Enabled in EVERY state, the empty one included: editing after
                the run is the only way an older run ever gets metadata. */}
            <button
              type="button"
              aria-label="Edit run metadata"
              className="ml-auto bg-transparent p-0 text-fs-label text-text-3 underline underline-offset-4 hover:text-text-1"
              onClick={openMetadataEditor}
            >
              Edit
            </button>
          </div>

          {hasAnyDeclaredField ? (
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
              {/* RATIFIED BY THE HUMAN OPERATOR (D-01 sign-off, 2026-09-23):
                  this block renders NINE declared fields, Label included. */}
              <RecordField
                label={DECLARED_FIELD_LABELS.label}
                value={run.label ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.csmsProduct}
                value={run.csmsProduct ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.csmsVersion}
                value={run.csmsVersion ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.environment}
                value={run.environment ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.algorithm}
                value={declaredMetadata.algorithm ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.ticket}
                value={declaredMetadata.ticket ?? <MissingValue />}
              />
              <RecordField
                label={DECLARED_FIELD_LABELS.operator}
                value={declaredMetadata.operator ?? <MissingValue />}
              />
              {/* Tags — read-only chips here; this card shows a value, not a filter. */}
              <RecordField
                label={DECLARED_FIELD_LABELS.tags}
                value={
                  run.tags && run.tags.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {run.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded-control bg-surface-3 px-2.5 py-1 text-fs-label text-text-2"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <MissingValue />
                  )
                }
              />
              {/* Notes — prose, so sans-serif, NOT font-mono. The one declared
                  value that breaks the mono-for-values rule; do not "fix" it. */}
              <RecordField
                label={DECLARED_FIELD_LABELS.notes}
                value={declaredMetadata.notes ?? <MissingValue />}
                valueClassName="text-fs-label text-text-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              />
            </div>
          ) : (
            <p className="text-fs-label text-text-4">No metadata declared for this run.</p>
          )}

          {/* The footnote reads identically in both states — an annotation,
              never an alert. */}
          <p className="text-fs-caption text-text-4">Typed by a person. Not verified.</p>
          {/* D-05, ratified by the human operator 2026-09-28. A revision is a
              fact, not an error — same muted treatment as the footnote, never
              the destructive colour. Omitted entirely for a run that has
              never been edited: no placeholder, no partial line. */}
          {run.metadataEditedAt && (
            <p className="text-fs-caption text-text-4">
              Last edited by {run.metadataEditedByUsername ?? "unknown"},{" "}
              {formatRelativeTime(run.metadataEditedAt)}
            </p>
          )}
        </div>
      </div>

      {/* EV models — only rendered when the run declares a default model. */}
      {evCfg?.default && <EvModelsDisclosure cfg={evCfg} />}

      {/* The edit dialog. The SAME nine-field form the run modal renders
          (D-03), unmodified, so a bug in a field has exactly one home. */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Run details</DialogTitle>
            <DialogDescription>
              Every field is optional. Nothing here is verified by the tool.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 rounded-panel border border-dashed border-line-4 p-4">
            <RunMetadataForm value={metadataDraft} onChange={setMetadataDraft} />
            <p className="text-fs-caption text-text-4">Typed by a person. Not verified.</p>
          </div>

          {/* Secondary left, primary right. */}
          <DialogFooter>
            <button
              type="button"
              className="h-10 rounded-control border border-line-3 bg-transparent px-4 text-fs-label text-text-1"
              onClick={() => setEditOpen(false)}
              disabled={saveMetadataMutation.isPending}
            >
              Discard Changes
            </button>
            <button
              type="button"
              className="h-10 rounded-control bg-chalk px-4 text-fs-label font-medium text-bg-page disabled:opacity-60"
              onClick={() => saveMetadataMutation.mutate(metadataDraft)}
              disabled={saveMetadataMutation.isPending}
            >
              {saveMetadataMutation.isPending && (
                <Loader2 className="mr-2 inline h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              Save Run Details
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
