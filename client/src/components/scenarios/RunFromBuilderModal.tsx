// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * RunFromBuilderModal — slim run-launch dialog for the scenario builder.
 *
 * Run-time settings (CSMS URL, meter interval, seed, VCN count) are authored
 * in the Properties panel and passed in as props — this modal does not
 * duplicate them. Only run-execution overrides with no Properties panel
 * equivalent are editable here:
 *
 *   - Handshake Concurrency
 *   - Site Limit (kW)
 *
 * The modal shows a read-only summary of the properties-panel values so the
 * user can verify them before launching.
 */
import React, { useState } from "react";
import { useLocation } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MissingValue } from "@/components/missing-value";
import { useDialogReturnFocus } from "@/hooks/useDialogReturnFocus";
import {
  RunMetadataForm,
  type RunMetadataFormValue,
} from "@/components/run/run-metadata-form";
import { apiRequest } from "@/lib/queryClient";
import { AlertCircle, Info, Loader2, Play, RotateCcw } from "lucide-react";
import {
  type EvModelConfig,
  isDefaultEvModelConfig,
} from "@/lib/evModels";

/** Subset of the scenario row's `runDefaults` JSON — run-execution overrides only. */
export interface RunDefaults {
  csmsUrl?: string;
  /**
   * Held for backward-compat: scenarios saved by the v1.1 modal may still
   * carry an evModelConfig in runDefaults. The builder owns it now; we
   * continue to round-trip it transparently so existing scenarios don't lose data.
   */
  evModelConfig?: EvModelConfig;
  sampleIntervalMs?: number;
  seed?: number;
  concurrency?: number;
  siteCapKw?: number;
}

interface RunFromBuilderModalProps {
  open: boolean;
  onClose: () => void;
  /** DB scenario id — null if scenario hasn't been saved yet */
  scenarioId: string | null;
  /** Current scenario name (for display) */
  scenarioName: string;
  /** VCN count from builder state (read-only) */
  vcnCount: number;
  /** CSMS URL from builder state (read-only — edited in Properties panel) */
  csmsUrl: string;
  /** Seed from builder state (read-only — edited in Properties panel) */
  seed: number | null;
  /** Meter interval in ms from builder state (read-only — edited in Properties panel) */
  sampleIntervalMs: number;
  /** Site cap from builder state (read-only — edited in Properties panel) */
  siteCapKw: number | null;
  /** Called to auto-save scenario before running — returns the scenario id */
  onSaveFirst: () => Promise<string>;
  /** Per-scenario preferred run settings, used only for concurrency + siteCapKw. */
  initialRunDefaults?: RunDefaults | null;
  /**
   * Plan 15-08 / FLEET-05: the builder owns evModelConfig. It passes the
   * live value here so this modal can include it in the /api/runs POST.
   */
  evModelConfig?: EvModelConfig | null;
}

interface RunResponse {
  id: string;
}

/**
 * Phase 42 RDECL-03 — flat form value → the `POST /api/runs` body shape.
 *
 * `RunMetadataFormValue` is flat; the API takes `algorithm`/`ticket`/
 * `operator`/`notes` nested under `operatorMetadata` (`shared/schema.ts`
 * `declaredMetadataFields`). That mapping happens here, at this modal's save
 * site, so the shared form stays consumer-agnostic (plan 42-05 decision).
 *
 * A key is included only when it is non-empty, matching the conditional style
 * the body builder already uses for the measured fields. `operatorMetadata` is
 * `.strict()` zod, so it is omitted entirely rather than sent as `{}`.
 */
const DECLARED_SCALAR_KEYS = [
  "label",
  "csmsProduct",
  "csmsVersion",
  "environment",
] as const;

const OPERATOR_METADATA_KEYS = [
  "algorithm",
  "ticket",
  "operator",
  "notes",
] as const;

/**
 * `GET /api/runs/last-declared` (plan 42-03). Scoped to the requesting user,
 * `label` deliberately omitted server-side, and an operator with no prior run
 * gets `200 {}` rather than a 404 — a first run is a normal state.
 */
interface LastDeclaredResponse {
  csmsProduct?: string | null;
  csmsVersion?: string | null;
  environment?: string | null;
  tags?: string[] | null;
  operatorMetadata?: {
    algorithm?: string | null;
    ticket?: string | null;
    operator?: string | null;
    notes?: string | null;
  } | null;
}

export function buildDeclaredMetadataBody(
  metadata: RunMetadataFormValue,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const key of DECLARED_SCALAR_KEYS) {
    const value = metadata[key]?.trim();
    if (value) out[key] = value;
  }

  if (metadata.tags && metadata.tags.length > 0) out.tags = metadata.tags;

  const operatorMetadata: Record<string, string> = {};
  for (const key of OPERATOR_METADATA_KEYS) {
    const value = metadata[key]?.trim();
    if (value) operatorMetadata[key] = value;
  }
  if (Object.keys(operatorMetadata).length > 0) {
    out.operatorMetadata = operatorMetadata;
  }

  return out;
}

export function RunFromBuilderModal({
  open,
  onClose,
  scenarioName,
  vcnCount,
  csmsUrl,
  seed,
  sampleIntervalMs,
  siteCapKw,
  onSaveFirst,
  initialRunDefaults,
  evModelConfig,
}: RunFromBuilderModalProps) {
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const onCloseAutoFocus = useDialogReturnFocus(open);
  const [step, setStep] = useState<"idle" | "saving" | "starting">("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [concurrency, setConcurrency] = useState<number>(
    () => initialRunDefaults?.concurrency ?? 1,
  );
  const [formError, setFormError] = useState<string | null>(null);
  /**
   * Phase 42 RDECL-03 — operator-declared metadata. Starts empty on every open
   * (D-02): nothing is carried over from the last time the modal was used, and
   * cancelling discards it with no prompt because nothing was submitted.
   */
  const [metadata, setMetadata] = useState<RunMetadataFormValue>({});

  // Re-hydrate concurrency when the modal opens.
  React.useEffect(() => {
    if (!open) return;
    setConcurrency(initialRunDefaults?.concurrency ?? 1);
    setMetadata({});
  }, [open, initialRunDefaults]);

  /**
   * RDECL-04 — the operator's most recent declared metadata, for the
   * "Same as last run" chip. `retry: false` so a failure settles quickly and
   * leaves the chip disabled; it must never block launching a run.
   */
  const { data: lastDeclared } = useQuery<LastDeclaredResponse>({
    queryKey: ["/api/runs/last-declared"],
    queryFn: () =>
      fetch("/api/runs/last-declared", { credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      }),
    enabled: open,
    retry: false,
    staleTime: 30_000,
  });

  // An empty 200 body means "no prior run": chip visible but disabled.
  const hasLastDeclared = Boolean(
    lastDeclared &&
      (lastDeclared.csmsProduct ||
        lastDeclared.csmsVersion ||
        lastDeclared.environment ||
        (lastDeclared.tags && lastDeclared.tags.length > 0) ||
        (lastDeclared.operatorMetadata &&
          Object.values(lastDeclared.operatorMetadata).some(Boolean))),
  );

  /**
   * Replaces the eight non-label fields, deliberately overwriting rather than
   * merging: it is an explicit operator action, and a silent merge would be
   * more surprising. `label` is never touched — a label is run-specific, and a
   * stale one carried forward would lie in the run list (D-07).
   */
  function applySameAsLastRun() {
    if (!lastDeclared) return;
    const om = lastDeclared.operatorMetadata ?? {};
    setMetadata((prev) => {
      const next: RunMetadataFormValue = {};
      if (prev.label) next.label = prev.label;
      if (lastDeclared.csmsProduct) next.csmsProduct = lastDeclared.csmsProduct;
      if (lastDeclared.csmsVersion) next.csmsVersion = lastDeclared.csmsVersion;
      if (lastDeclared.environment) next.environment = lastDeclared.environment;
      if (lastDeclared.tags && lastDeclared.tags.length > 0) {
        next.tags = [...lastDeclared.tags];
      }
      if (om.algorithm) next.algorithm = om.algorithm;
      if (om.ticket) next.ticket = om.ticket;
      if (om.operator) next.operator = om.operator;
      if (om.notes) next.notes = om.notes;
      return next;
    });
  }

  const startRunMutation = useMutation({
    mutationFn: async (scenarioId: string) => {
      const body: Record<string, unknown> = {
        scenarioId,
        vcnCount,
      };
      // Pass builder-state values through to the run API.
      if (csmsUrl.trim()) body.csmsUrl = csmsUrl.trim();
      if (evModelConfig && !isDefaultEvModelConfig(evModelConfig)) {
        body.evModelConfig = evModelConfig;
      }
      if (seed !== null) body.seed = seed;
      if (sampleIntervalMs !== 1000) body.sampleIntervalMs = sampleIntervalMs;
      if (concurrency > 1) body.concurrency = concurrency;
      if (siteCapKw !== null) body.siteCapKw = siteCapKw;
      // Operator-declared fields, each included only when non-empty.
      Object.assign(body, buildDeclaredMetadataBody(metadata));
      const res = await apiRequest("POST", "/api/runs", body);
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(
          (data as { error?: { message?: string } })?.error?.message ||
            `Failed to start run (${res.status})`,
        );
      }
      return res.json() as Promise<RunResponse>;
    },
    onSuccess: () => {
      // navigate("/") alone only closes this dialog when the caller lives on a
      // different route (Scenarios, the builder) — on the Live Dashboard itself
      // it's a same-route no-op, which left the dialog stuck on "Starting run..."
      // forever (step never leaves "starting", so handleClose()'s guard blocked
      // every close path: X button, Escape, backdrop). Close explicitly so every
      // caller works the same way regardless of where it's mounted.
      setStep("idle");
      onClose();
      navigate("/");
    },
    onError: (err: Error) => {
      setErrorMessage(err.message);
      setStep("idle");
    },
  });

  function validate(): boolean {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) {
      setFormError("Concurrency must be an integer between 1 and 100");
      return false;
    }
    setFormError(null);
    return true;
  }

  function buildRunDefaults(): RunDefaults | null {
    const out: RunDefaults = {};
    if (csmsUrl.trim()) out.csmsUrl = csmsUrl.trim();
    if (evModelConfig && !isDefaultEvModelConfig(evModelConfig)) {
      out.evModelConfig = evModelConfig;
    } else if (initialRunDefaults?.evModelConfig) {
      out.evModelConfig = initialRunDefaults.evModelConfig;
    }
    if (seed !== null) out.seed = seed;
    if (sampleIntervalMs !== 1000) out.sampleIntervalMs = sampleIntervalMs;
    if (concurrency > 1) out.concurrency = concurrency;
    return Object.keys(out).length > 0 ? out : null;
  }

  async function handleRun() {
    if (!validate()) return;
    setErrorMessage(null);

    try {
      setStep("saving");
      const savedId = await onSaveFirst();

      const runDefaults = buildRunDefaults();
      try {
        await apiRequest("PUT", `/api/scenarios/db/${savedId}`, { runDefaults });
        qc.invalidateQueries({ queryKey: ["scenarios"] });
        qc.invalidateQueries({ queryKey: ["/api/scenarios/db", savedId] });
      } catch (err) {
        console.warn("Failed to persist runDefaults:", err);
      }

      setStep("starting");
      startRunMutation.mutate(savedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save scenario");
      setStep("idle");
    }
  }

  function handleClose() {
    if (step !== "idle") return;
    setErrorMessage(null);
    setFormError(null);
    onClose();
  }

  const isPending = step !== "idle" || startRunMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) handleClose(); }}>
      {/* sm:max-w-lg (512px), not md: the nine-field section below needs room
          for the tag-chip row and the notes textarea. Deliberately no wider —
          this is a transient launch action, not an editor (42-UI-SPEC). */}
      <DialogContent className="sm:max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Run Scenario</DialogTitle>
          <DialogDescription>
            Launching{" "}
            <span className="font-medium text-foreground">{scenarioName}</span>.
            The scenario will be saved before starting.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">

          {/* Read-only summary from Properties panel */}
          <div className="rounded-md border bg-muted/30 px-3 py-2 space-y-1 text-xs">
            <p className="font-medium text-muted-foreground mb-1.5">From Properties panel</p>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
              <span className="text-muted-foreground">CSMS URL</span>
              <span className="font-mono truncate">{csmsUrl || "(not set)"}</span>
              <span className="text-muted-foreground">VCN count</span>
              <span className="font-mono">{vcnCount}</span>
              <span className="text-muted-foreground">Meter interval</span>
              <span className="font-mono">{sampleIntervalMs / 1000} s</span>
              <span className="text-muted-foreground">Seed</span>
              <span className="font-mono">{seed !== null ? seed : "random"}</span>
              <span className="text-muted-foreground">Site Limit</span>
              <span className="font-mono">
                {siteCapKw !== null ? `${siteCapKw} kW` : <MissingValue />}
              </span>
            </div>
            <p className="text-muted-foreground mt-1.5">Set in the Properties panel.</p>
          </div>

          {/* Handshake Concurrency */}
          <div className="space-y-1">
            <Label htmlFor="run-concurrency">Handshake Concurrency</Label>
            <Input
              id="run-concurrency"
              type="number"
              min={1}
              max={100}
              step={1}
              className="h-8 w-24 font-mono text-sm"
              value={concurrency}
              onChange={(e) => {
                const val = parseInt(e.target.value, 10);
                if (Number.isInteger(val) && val >= 1) setConcurrency(val);
                setFormError(null);
              }}
              disabled={isPending}
            />
            <p className="text-xs text-muted-foreground">
              Parallel OCPP handshakes during enrollment (1 = sequential, 4 = recommended for EC2)
            </p>
          </div>

          {/* Run details (optional) — Phase 42 RDECL-03, Surface 1.
              Collapsed on every open: no `defaultValue`, and the modal never
              forces it open. An operator who ignores it launches exactly as
              they did before Phase 42. Every field inside is optional. */}
          <Accordion type="single" collapsible className="border-0">
            <AccordionItem value="run-details" className="border-0">
              <AccordionTrigger className="text-sm font-medium py-2 hover:no-underline">
                Run details (optional)
              </AccordionTrigger>
              <AccordionContent className="pt-0 pb-0">
                {/* The dashed, muted-tint container is this phase's unverified
                    treatment. It is the same container the run-detail block
                    uses, so the visual language is learned once. */}
                <div className="rounded-md border border-dashed border-border bg-muted/30 p-4 space-y-4">
                  {/* The prefill chip sits INSIDE the container, above the
                      fields: it acts on the data the container holds. When
                      there is no prior run it is disabled with a reason, not
                      hidden — a hidden control teaches nobody it exists. */}
                  <div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1 text-xs cursor-pointer transition-colors duration-200"
                      disabled={!hasLastDeclared}
                      aria-describedby={
                        hasLastDeclared ? undefined : "run-prefill-hint"
                      }
                      onClick={applySameAsLastRun}
                    >
                      <RotateCcw className="h-3 w-3" aria-hidden="true" />
                      Same as last run
                    </Button>
                    {!hasLastDeclared && (
                      <p
                        id="run-prefill-hint"
                        className="mt-1 text-[11px] text-muted-foreground"
                      >
                        No previous run to copy from yet
                      </p>
                    )}
                  </div>

                  <RunMetadataForm value={metadata} onChange={setMetadata} />
                  <p className="text-[11px] text-muted-foreground">
                    <Info className="h-3 w-3 inline mr-1" aria-hidden="true" />
                    Typed by a person. Not verified.
                  </p>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>

          {formError && (
            <p className="text-xs text-destructive">{formError}</p>
          )}

          {step !== "idle" && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {step === "saving" ? "Saving scenario..." : "Starting run..."}
            </div>
          )}

          {errorMessage && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose} disabled={isPending} className="cursor-pointer">
            Cancel
          </Button>
          <Button
            onClick={handleRun}
            disabled={isPending}
            className="gap-1 bg-green-600 hover:bg-green-700 text-white cursor-pointer transition-colors duration-200"
          >
            {isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            {isPending ? "Starting..." : "Run"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
