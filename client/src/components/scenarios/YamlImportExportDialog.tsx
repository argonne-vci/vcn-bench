// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * YamlImportExportDialog — two-mode dialog for YAML scenario import and export.
 * Import: accepts file upload or pasted text, parses to BuilderState.
 * Export: shows generated YAML with copy-to-clipboard and file download.
 */
import React, { useRef, useState } from "react";
import { useDialogReturnFocus } from "@/hooks/useDialogReturnFocus";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { yamlToBuilderState, builderStateToYaml, type BuilderState } from "@/lib/scenarioBuilder";
import type { ValidationError } from "@/lib/scenarioValidation";
import { AlertCircle, Copy, Download, Upload } from "lucide-react";

// ─── Import mode ──────────────────────────────────────────────────────────────

interface ImportDialogProps {
  open: boolean;
  onClose: () => void;
  onImport: (state: BuilderState) => void;
}

export function YamlImportDialog({ open, onClose, onImport }: ImportDialogProps) {
  const [yamlText, setYamlText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onCloseAutoFocus = useDialogReturnFocus(open);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const text = event.target?.result as string;
      setYamlText(text);
      setError(null);
    };
    reader.readAsText(file);
  }

  function handleImport() {
    const text = yamlText.trim();
    if (!text) {
      setError("Paste YAML text or select a file to import.");
      return;
    }
    try {
      const state = yamlToBuilderState(text);
      onImport(state);
      onClose();
      setYamlText("");
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to parse YAML. Check the format and try again.");
    }
  }

  function handleClose() {
    onClose();
    setYamlText("");
    setError(null);
  }

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) handleClose(); }}>
      <DialogContent className="sm:max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Import YAML Scenario</DialogTitle>
          <DialogDescription>
            Upload a .yaml file or paste its contents below. This replaces the
            current scenario in the builder.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* File input */}
          <div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".yaml,.yml"
              className="hidden"
              onChange={handleFileChange}
            />
            <Button
              variant="outline"
              size="sm"
              className="gap-1"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              Choose YAML File
            </Button>
            <span className="ml-2 text-xs text-muted-foreground">or paste below</span>
          </div>

          {/* Text area for paste */}
          <Textarea
            placeholder="Paste YAML scenario content here..."
            className="font-mono text-xs h-48 resize-none"
            value={yamlText}
            onChange={(e) => {
              setYamlText(e.target.value);
              setError(null);
            }}
          />

          {/* Error message */}
          {error && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>Cancel</Button>
          <Button onClick={handleImport} disabled={!yamlText.trim()}>
            Import
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Export mode ──────────────────────────────────────────────────────────────

interface ExportDialogProps {
  open: boolean;
  onClose: () => void;
  state: BuilderState;
  validationErrors: ValidationError[];
}

export function YamlExportDialog({ open, onClose, state, validationErrors }: ExportDialogProps) {
  const [copied, setCopied] = useState(false);
  const yamlText = builderStateToYaml(state);
  const onCloseAutoFocus = useDialogReturnFocus(open);

  function handleCopy() {
    navigator.clipboard.writeText(yamlText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  function handleDownload() {
    const filename = `${state.name || "scenario"}.yaml`;
    const blob = new Blob([yamlText], { type: "text/yaml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent className="sm:max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Export YAML</DialogTitle>
          <DialogDescription>
            The current scenario, serialized to YAML. Copy it or download it as a
            file.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Validation warning banner */}
          {validationErrors.length > 0 && (
            <div className="flex items-start gap-2 rounded-md bg-yellow-500/10 border border-yellow-500/30 px-3 py-2 text-sm text-yellow-700 dark:text-yellow-400">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>
                This scenario has {validationErrors.length} validation error{validationErrors.length !== 1 ? "s" : ""}.
                Exported YAML may not run correctly.
              </span>
            </div>
          )}

          {/* Read-only YAML */}
          <Textarea
            readOnly
            className="font-mono text-xs h-48 resize-none bg-muted/30"
            value={yamlText}
          />
        </div>

        <DialogFooter className="flex-row gap-2">
          <Button variant="outline" onClick={handleCopy} className="gap-1">
            <Copy className="h-3.5 w-3.5" />
            {copied ? "Copied!" : "Copy to Clipboard"}
          </Button>
          <Button variant="outline" onClick={handleDownload} className="gap-1">
            <Download className="h-3.5 w-3.5" />
            Download
          </Button>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
