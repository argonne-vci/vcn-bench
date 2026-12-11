// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FleetFromProfilePage — Plan 15-10 Task 3.
 *
 * Standalone /scenarios/fleet-from-profile route. Upload an aggregate load
 * curve (CSV), see a deterministic fleet generated to match it, and
 * "Apply to Builder" to land in /scenarios/new with the fleet draft
 * prefilled. Closes GEN-01..06.
 */
import React, { useCallback, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Upload, ChevronLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  parseLoadProfileCsv,
  type LoadProfileCurve,
} from "@/lib/csvProfile";
import {
  generateFleetFromProfile,
  type GeneratorOutput,
} from "@/lib/fleetFromProfile";
import { FitQualityChart } from "@/components/scenarios/fleet-from-profile/FitQualityChart";
import { DEFAULT_EV_MODEL, type EvModelConfig, type ModelEntry } from "@/lib/evModels";
import { DEFAULT_CBID_PREFIX } from "@/lib/scenarioBuilder";
import type { BuilderState, ScenarioBlock } from "@/lib/scenarioBuilder";

const DRAFT_KEY = "vcn-bench.scenarioDraft";

export default function FleetFromProfilePage() {
  const [, navigate] = useLocation();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [curve, setCurve] = useState<LoadProfileCurve | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filename, setFilename] = useState<string | null>(null);
  const [vcnCount, setVcnCount] = useState<number>(100);
  const [vcnCountInput, setVcnCountInput] = useState<string>("100");
  const [seed, setSeed] = useState<number>(42);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // /api/models lookup so we have real maxPowerKw per model.
  const { data: modelsData } = useQuery<{ models: ModelEntry[] }>({
    queryKey: ["/api/models"],
    queryFn: () =>
      fetch("/api/models", { credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      }),
    staleTime: 5 * 60_000,
  });

  const modelEntries = modelsData?.models ?? [];
  const modelPool = useMemo(
    () => (modelEntries.length > 0 ? modelEntries.map((m) => m.name) : [DEFAULT_EV_MODEL]),
    [modelEntries],
  );
  const maxPowerKwByModel = useMemo<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    for (const m of modelEntries) out[m.name] = m.maxPowerKw;
    // Defensive fallback so the generator can run even when /api/models
    // hasn't loaded (DEFAULT_MAX_POWER_KW alignment with maxPower.ts).
    if (!(DEFAULT_EV_MODEL in out)) out[DEFAULT_EV_MODEL] = 50;
    return out;
  }, [modelEntries]);

  // ── File upload + parse ─────────────────────────────────────────────────
  const handleFileUpload = useCallback(async (file: File) => {
    setError(null);
    setCurve(null);
    setFilename(file.name);
    setIsProcessing(true);
    const result = await parseLoadProfileCsv(file);
    setIsProcessing(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setCurve(result.curve);
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void handleFileUpload(file);
    e.target.value = "";
  };

  const handleDragOver = (e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setIsDragging(true);
  };
  const handleDragLeave = (e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };
  const handleDrop = (e: React.DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.name.endsWith(".csv")) {
      void handleFileUpload(file);
    }
  };

  // ── Generator output (memoized; reruns when inputs change) ──────────────
  const generatorOutput = useMemo<GeneratorOutput | null>(() => {
    if (!curve) return null;
    return generateFleetFromProfile({
      curve,
      vcnCount,
      modelPool,
      maxPowerKwByModel,
      seed,
    });
  }, [curve, vcnCount, modelPool, maxPowerKwByModel, seed]);

  const maxPowerKwByVcn = useMemo<number[]>(() => {
    if (!generatorOutput) return [];
    return generatorOutput.modelAssignments.map(
      (m) => maxPowerKwByModel[m] ?? 50,
    );
  }, [generatorOutput, maxPowerKwByModel]);

  const canApply =
    curve !== null &&
    generatorOutput !== null &&
    generatorOutput.sessions.length > 0 &&
    !isProcessing;

  // ── Apply to Builder ────────────────────────────────────────────────────
  const handleApply = useCallback(() => {
    if (!generatorOutput) return;

    // GEN-06: populate evModelConfig in the exact shape Plan 04's
    // computeMaxPowerKwPerVcn consumes. The overrides map must hold one
    // entry per VCN so the builder's downstream maxPowerKw derivation
    // reflects the per-VCN model the generator chose.
    const overrides: Record<string, string> = {};
    for (let i = 0; i < generatorOutput.modelAssignments.length; i++) {
      overrides[String(i)] = generatorOutput.modelAssignments[i];
    }
    const evModelConfig: EvModelConfig = {
      default: modelPool[0],
      overrides,
      seed,
      pool: modelPool,
    };

    // Build per-session blocks. Each block is a `control.session.start` with
    // the explicit duration encoded via params.duration_ms so the builder's
    // computeSmartSpans recognizes it as a fleet-mode 'duration' block
    // (Plan 15-08 / FLEET-03 / FLEET-04).
    const blocks: ScenarioBlock[] = generatorOutput.sessions.map((s, idx) => ({
      id: `gen-${idx}`,
      action: "control.session.start",
      target: `vcn_${s.vcnIndex}`,
      rowId: `vcn_${s.vcnIndex}`,
      span: { start: s.arrival_ms, end: s.departure_ms },
      params: { duration_ms: s.departure_ms - s.arrival_ms },
      label: `Session ${idx}`,
      blockKind: "duration",
    }));

    const draft: BuilderState & { evModelConfig: EvModelConfig } = {
      name: filename ? `Generated from ${filename}` : "Generated Fleet",
      description: `Auto-generated from ${filename ?? "uploaded curve"} (vcnCount=${vcnCount}, seed=${seed}, RMSE=${generatorOutput.fitQuality.rmse.toFixed(1)} kW)`,
      vcnCount,
      startTime: 0,
      mode: "fleet",
      blocks,
      evModelConfig,
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: 240,
      cbidPrefix: DEFAULT_CBID_PREFIX,
      cbidOverrides: {},
    };

    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(`Could not write draft: ${msg}`);
      return;
    }

    navigate("/scenarios/new");
  }, [generatorOutput, modelPool, seed, filename, vcnCount, navigate]);

  return (
    <div className="flex flex-col min-h-0 space-y-3 p-4">
      {/* Header */}
      <div className="flex items-start gap-3">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0 mt-0.5"
          onClick={() => navigate("/scenarios")}
          title="Back to scenarios"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <div className="flex flex-col gap-1 flex-1 min-w-0">
          <h1 className="text-base font-semibold leading-tight">
            Generate Fleet from Load Profile
          </h1>
        </div>
      </div>

      {/* Upload box */}
      <button
        type="button"
        className={`flex w-full flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-8 cursor-pointer transition-colors ${
          isDragging ? "border-primary bg-primary/10" : "border-border bg-muted/30 hover:bg-muted/50"
        }`}
        onClick={() => fileInputRef.current?.click()}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-testid="upload-dropzone"
      >
        <Upload className="h-8 w-8 text-muted-foreground mb-2" />
        {filename ? (
          <span className="block text-center">
            <span className="block text-sm font-medium">{filename}</span>
            {curve && (
              <span className="block text-xs text-muted-foreground mt-0.5">
                {curve.samples.length} samples loaded
              </span>
            )}
          </span>
        ) : (
          <span className="block text-center">
            <span className="block text-sm font-medium">Click to browse or drag and drop</span>
            <span className="block text-xs text-muted-foreground mt-0.5">
              CSV with time and kW columns (.csv, max 5 MB)
            </span>
          </span>
        )}
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Error banner */}
      {error && (
        <p className="text-sm text-destructive rounded border border-destructive/20 bg-destructive/5 px-3 py-2">
          {error}
        </p>
      )}

      {/* Processing indicator */}
      {isProcessing && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-muted border-t-primary" />
          Processing…
        </div>
      )}

      {/* Warnings from the parser */}
      {curve && curve.warnings.length > 0 && (
        <ul className="text-xs text-amber-700 dark:text-amber-300 rounded border border-amber-300/40 bg-amber-50/40 dark:bg-amber-950/20 px-3 py-2 space-y-0.5">
          {curve.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}

      {/* Form inputs */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 rounded-md border border-border bg-muted/20 p-3">
        <label className="flex flex-col gap-1 text-sm">
          <span>VCN count</span>
          <Input
            type="number"
            min={1}
            max={2000}
            value={vcnCountInput}
            onChange={(e) => {
              // Track the raw string so user.clear() / mid-edit empty states
              // don't snap back to the last committed value. Only the parsed
              // numeric value drives generation, and only when it's a valid
              // positive integer ≤ MAX_VCN_COUNT.
              const raw = e.target.value;
              setVcnCountInput(raw);
              if (raw === "") return;
              const n = parseInt(raw, 10);
              if (!isNaN(n) && n > 0) setVcnCount(Math.min(2000, n));
            }}
            className="h-8 text-sm font-mono"
            aria-label="VCN count"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Random seed</span>
          <Input
            type="number"
            value={seed}
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              if (!isNaN(n)) setSeed(n);
            }}
            className="h-8 text-sm font-mono"
            aria-label="Random seed"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>Models in pool</span>
          <span className="rounded border border-border bg-background px-2 py-1.5 text-xs text-muted-foreground truncate">
            {modelPool.length} model{modelPool.length === 1 ? "" : "s"}
          </span>
        </label>
      </div>

      {/* Fit-quality chart */}
      {curve && generatorOutput && generatorOutput.sessions.length > 0 && (
        <FitQualityChart
          curve={curve}
          output={generatorOutput}
          maxPowerKwByVcn={maxPowerKwByVcn}
        />
      )}

      {/* Action bar */}
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={() => navigate("/scenarios")}>
          Cancel
        </Button>
        <Button onClick={handleApply} disabled={!canApply}>
          Apply to Builder
        </Button>
      </div>
    </div>
  );
}

void React;
