// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * DisaggregationPanel — Modal dialog for CSV upload, load profile disaggregation
 * preview, and "Apply to Builder" workflow.
 *
 * Entry point: "Import Load Profile" button in the builder toolbar.
 */
import React, { useRef } from "react";
import { Link } from "wouter";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Upload, Users, Info } from "lucide-react";
import { useDialogReturnFocus } from "@/hooks/useDialogReturnFocus";
import { useDisaggregation } from "./useDisaggregation.js";
import { DisaggregationChart } from "./DisaggregationChart.js";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { DisaggregationResult } from "../../../lib/disaggregate.js";

export interface DisaggregationPanelProps {
  open: boolean;
  onClose: () => void;
  vcnCount: number;
  maxPowerKwPerVcn: number[];
  onApply: (blocks: Omit<ScenarioBlock, "id">[]) => void;
  onVcnCountChange: (count: number) => void;
}

/** Compute generated sum curve from disaggregation result, aligned to original timestamps */
function buildGeneratedSum(
  result: DisaggregationResult[],
  originalTs: number[]
): { t: number; kw: number }[] {
  return originalTs.map((t, tIdx) => ({
    t,
    kw: result.reduce((sum, vcn) => sum + (vcn.setpoints[tIdx]?.kw ?? 0), 0),
  }));
}

export function DisaggregationPanel({
  open,
  onClose,
  vcnCount,
  maxPowerKwPerVcn,
  onApply,
  onVcnCountChange,
}: DisaggregationPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onCloseAutoFocus = useDialogReturnFocus(open);

  const { rawCsv, result, fitQuality, error, isProcessing, handleFileUpload, getBlocks, reset } =
    useDisaggregation({ vcnCount, maxPowerKwPerVcn });

  const [filename, setFilename] = React.useState<string | null>(null);
  const [isDragging, setIsDragging] = React.useState(false);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFilename(file.name);
    handleFileUpload(file);
    // Reset input so re-selecting same file triggers onChange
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
      setFilename(file.name);
      handleFileUpload(file);
    }
  };

  const handleApply = () => {
    const blocks = getBlocks();
    onApply(blocks);
    onClose();
  };

  const handleClose = () => {
    reset();
    setFilename(null);
    onClose();
  };

  const canApply =
    result !== null &&
    fitQuality !== null &&
    fitQuality >= 50 &&
    !isProcessing;

  const applyDisabledReason =
    !result
      ? "Upload a CSV file to generate profiles"
      : fitQuality !== null && fitQuality < 50
        ? `Fit quality ${fitQuality.toFixed(1)}% is too low (minimum 50%)`
        : null;

  const generatedSum =
    result && rawCsv
      ? buildGeneratedSum(result, rawCsv.map((p) => p.t))
      : null;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) handleClose(); }}>
      <DialogContent className="max-w-3xl w-full" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>CSMS Injection: Scheduled Setpoints</DialogTitle>
          <DialogDescription>
            Disaggregate an aggregate load curve into per-VCN setpoints for CSMS scheduled injection
          </DialogDescription>
        </DialogHeader>

        {/* GEN-07: differentiate from the fleet-mode generator. */}
        <div className="flex items-start gap-2 rounded-md border border-blue-300/40 bg-blue-50/40 dark:border-blue-700/40 dark:bg-blue-950/30 px-3 py-2 text-xs">
          <Info className="h-3.5 w-3.5 text-blue-600 dark:text-blue-300 mt-0.5 shrink-0" />
          <span>
            Looking for fleet-mode session generation?{" "}
            <Link
              href="/scenarios/fleet-from-profile"
              className="font-medium text-blue-700 dark:text-blue-300 underline underline-offset-2"
            >
              Use /scenarios/fleet-from-profile instead.
            </Link>
          </span>
        </div>

        <div className="flex flex-col gap-4 py-2">
          {/* CSV Upload area */}
          <button
            type="button"
            className={`flex w-full flex-col items-center justify-center rounded-lg border-2 border-dashed px-6 py-8 cursor-pointer transition-colors ${
              isDragging ? "border-primary bg-primary/10" : "border-border bg-muted/30 hover:bg-muted/50"
            }`}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <Upload className="h-8 w-8 text-muted-foreground mb-2" />
            {filename ? (
              <span className="block text-center">
                <span className="block text-sm font-medium">{filename}</span>
                {rawCsv && (
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {rawCsv.length} rows loaded
                  </span>
                )}
              </span>
            ) : (
              <span className="block text-center">
                <span className="block text-sm font-medium">Click to browse or drag and drop</span>
                <span className="block text-xs text-muted-foreground mt-0.5">
                  CSV with timestamp and kW columns (.csv)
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

          {/* Error message */}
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

          {/* VCN count — inline editable; mirrors the builder header input */}
          <div className="flex items-center justify-between rounded-md border border-border bg-muted/20 px-4 py-3">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-muted-foreground" />
              <label htmlFor="disagg-vcn-count" className="text-sm">
                Distribute across
              </label>
              <Input
                id="disagg-vcn-count"
                type="number"
                min={1}
                value={vcnCount}
                onChange={(e) => {
                  const n = parseInt(e.target.value, 10);
                  if (!isNaN(n) && n > 0) onVcnCountChange(n);
                }}
                className="h-7 w-20 text-sm font-mono"
              />
              <span className="text-sm">{vcnCount === 1 ? "VCN" : "VCNs"}</span>
            </div>
          </div>

          {/* Preview chart */}
          {result && rawCsv && generatedSum && fitQuality !== null && (
            <div className="rounded-md border border-border overflow-hidden">
              <div className="px-4 pt-3 pb-1">
                <p className="text-sm font-medium">Preview</p>
              </div>
              <div className="px-2 pb-3">
                <DisaggregationChart
                  originalCurve={rawCsv}
                  generatedSum={generatedSum}
                  fitQuality={fitQuality}
                />
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="ghost" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            className="bg-green-600 hover:bg-green-700 text-white border-green-700"
            onClick={handleApply}
            disabled={!canApply}
            title={applyDisabledReason ?? undefined}
          >
            Apply to Builder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
