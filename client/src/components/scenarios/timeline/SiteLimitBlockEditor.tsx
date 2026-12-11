// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * SiteLimitBlockEditor - fleet-mode site limit block editor (Plan 31-04 / D-05).
 *
 * Captures a site limit value in kW and emits a ScenarioBlock template with:
 *   - action:    SITE_LIMIT_ACTION ("control.site_limit")
 *   - target:    SITE_LIMIT_ROW_ID ("__site_limit__")
 *   - rowId:     SITE_LIMIT_ROW_ID ("__site_limit__")
 *   - span:      { start: 0, end: 300_000 } (5 min default for new blocks;
 *                 subsequent drag/resize handled by dnd-timeline framework)
 *   - params:    { kw: Number(kwStr) }
 *   - label:     `${kwStr} kW`
 *   - blockKind: "duration" (styled as an interval bar, not a point marker)
 *
 * Wraps a Radix Popover via the shadcn wrapper at @/components/ui/popover.
 * Modeled exactly on FleetSessionBlockEditor.tsx — same structural pattern,
 * same PopoverAnchor idiom, same useEffect re-sync on block prop change.
 *
 * REVIEWS MED #6: All site-limit identifiers (action, rowId, default kW) are
 * imported from client/src/lib/siteLimitConstants.ts — no raw magic strings.
 * REVIEWS HIGH #2 alignment: kw == 0 is VALID (full-curtailment / grid-outage
 * DR scenario); only kw < 0 is rejected.
 */
import React, { useEffect, useState, useMemo } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Popover, PopoverContent } from "@/components/ui/popover";
// PopoverAnchor is not re-exported by the shadcn wrapper; use the primitive directly.
const PopoverAnchor = PopoverPrimitive.Anchor;
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import {
  SITE_LIMIT_ACTION,
  SITE_LIMIT_ROW_ID,
  DEFAULT_SITE_LIMIT_KW,
} from "../../../lib/siteLimitConstants.js";

// ─── Validation ──────────────────────────────────────────────────────────────

interface ValidationResult {
  ok: boolean;
  error: string | null;
}

function validate(kwStr: string): ValidationResult {
  const kw = Number(kwStr);
  if (Number.isNaN(kw)) {
    return { ok: false, error: "Site limit must be a valid number" };
  }
  if (kw < 0) {
    return {
      ok: false,
      error: "Site limit cannot be negative (use 0 kW for full curtailment)",
    };
  }
  return { ok: true, error: null };
}

// ─── Component ───────────────────────────────────────────────────────────────

export interface SiteLimitBlockEditorProps {
  /** When defined, fields pre-populate from this block (edit mode). */
  block?: ScenarioBlock;
  /** Whether the popover is open. Defaults to true. Ignored when variant="inline". */
  open?: boolean;
  /** Optional anchor element (parent renders the trigger). Ignored when variant="inline". */
  anchor?: React.ReactNode;
  /**
   * "popover" (default) wraps the form in a Radix Popover for the toolbar's
   * add-new-block flow. "inline" renders the same form directly with no
   * popover/anchor, for the Inspector panel (Plan 51-04).
   */
  variant?: "popover" | "inline";
  /** Called on Save with a ScenarioBlock template (no `id` — parent assigns). */
  onCommit: (block: Omit<ScenarioBlock, "id">) => void;
  /** Called on Cancel or close. */
  onCancel: () => void;
  /** If provided, renders a Delete button that calls this handler. */
  onDelete?: () => void;
}

export function SiteLimitBlockEditor({
  block,
  open = true,
  anchor,
  variant = "popover",
  onCommit,
  onCancel,
  onDelete,
}: SiteLimitBlockEditorProps) {
  // ── Form state (string, parsed at validate-time) ─────────────────────────
  const [kwStr, setKwStr] = useState<string>(
    String(block?.params?.kw ?? DEFAULT_SITE_LIMIT_KW),
  );

  // Re-sync when `block` prop changes (popover re-opens for a different block).
  useEffect(() => {
    setKwStr(String(block?.params?.kw ?? DEFAULT_SITE_LIMIT_KW));
  }, [block]);

  // ── Validation (re-runs on every keystroke) ──────────────────────────────
  const validation = useMemo<ValidationResult>(() => validate(kwStr), [kwStr]);

  // ── Submit handler ───────────────────────────────────────────────────────
  function handleSave() {
    if (!validation.ok) return;
    const kw = Number(kwStr);
    const label = `${kwStr} kW`;
    onCommit({
      action: SITE_LIMIT_ACTION,
      target: SITE_LIMIT_ROW_ID,
      rowId: SITE_LIMIT_ROW_ID,
      span: block?.span ?? { start: 0, end: 300_000 },
      params: { kw },
      label,
      blockKind: "duration",
    });
  }

  // ── Content (rendered inside Popover, or directly when inline) ───────────
  const kwFieldId = variant === "inline" ? "slb-inline-kw" : "slb-kw";

  const content = (
    <div
      className={
        variant === "inline"
          ? "flex flex-col gap-4"
          : "flex w-64 flex-col gap-3 rounded-panel border border-line-3 bg-surface-3 p-4"
      }
    >
      {variant === "popover" && (
        <div className="text-fs-label text-text-1">
          {block ? "Edit site limit" : "Add site limit"}
        </div>
      )}

      {/* Site Limit kW */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={kwFieldId} className="text-fs-label text-text-3">
          Site Limit (kW)
        </Label>
        <Input
          id={kwFieldId}
          type="number"
          min={0}
          step={1}
          value={kwStr}
          onChange={(e) => setKwStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
          placeholder={String(DEFAULT_SITE_LIMIT_KW)}
        />
        <p className="text-fs-caption text-text-4">
          Enter 0 kW to fully curtail the site (grid-outage DR scenario).
        </p>
      </div>

      {/* Validation error */}
      {!validation.ok && validation.error && (
        <p role="alert" className="text-fs-label text-status-fail-text">
          {validation.error}
        </p>
      )}

      {/* Buttons */}
      <div className="flex items-center justify-end gap-2 pt-1">
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="mr-auto h-10 cursor-pointer rounded-control px-3.5 text-fs-label text-status-fail-text hover:bg-status-fail-bg"
          >
            Delete
          </button>
        )}
        <button
          type="button"
          onClick={onCancel}
          className="h-10 cursor-pointer rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={!validation.ok}
          className="h-10 cursor-pointer rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Save
        </button>
      </div>
    </div>
  );

  if (variant === "inline") {
    return content;
  }

  return (
    <Popover open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      {anchor && <PopoverAnchor asChild>{anchor as React.ReactElement}</PopoverAnchor>}
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className="p-0 w-auto"
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}
