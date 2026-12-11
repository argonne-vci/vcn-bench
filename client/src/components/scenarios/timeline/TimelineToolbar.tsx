// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * TimelineToolbar - toolbar for the scenario builder.
 * Contains: block palette, undo/redo, zoom controls, import/export, save, run, error badge.
 */
import React, { useEffect, useCallback, useState, useMemo, useRef } from "react";
import { Link } from "wouter";
import { Plus } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { BuilderMode } from "../../../lib/builderMode.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import { FleetSessionBlockEditor } from "./FleetSessionBlockEditor.js";
import { SiteLimitBlockEditor } from "./SiteLimitBlockEditor.js";
import { SITE_LIMIT_ACTION } from "../../../lib/siteLimitConstants.js";

// Default durations for new blocks (milliseconds)
const BLOCK_DURATIONS: Record<string, number> = {
  "control.session.start": 30_000,
  "control.session.stop": 2_000,
  "control.setpoint": 10_000,
  "control.envelope": 10_000,
  "program.enroll": 5_000,
  "program.unenroll": 2_000,
};

/**
 * Derive the fleet window from existing duration blocks (vcn_N bars).
 * Returns { fleetStart, fleetEnd } or null if no duration blocks exist.
 */
function fleetWindow(blocks: ScenarioBlock[]): { fleetStart: number; fleetEnd: number } | null {
  const durationBlocks = blocks.filter((b) => b.blockKind === "duration");
  if (durationBlocks.length === 0) return null;
  const fleetStart = durationBlocks.reduce((m, b) => Math.min(m, b.span.start), Infinity);
  const fleetEnd = durationBlocks.reduce((m, b) => Math.max(m, b.span.end), 0);
  return { fleetStart, fleetEnd };
}

/** Default params per action type */
function defaultParams(action: string): Record<string, unknown> {
  if (action === "control.setpoint") return { kw: 10 };
  if (action === "control.envelope") return { max_kw: 50, min_kw: 0 };
  return {};
}

/** Default label per action type */
function defaultLabel(action: string): string {
  const map: Record<string, string> = {
    "control.session.start": "Session Start",
    "control.session.stop": "Session Stop",
    "control.setpoint": "Setpoint 10kW",
    "control.envelope": "Envelope",
    "program.enroll": "Enroll",
    "program.unenroll": "Unenroll",
  };
  return map[action] ?? action;
}

interface PaletteEntry {
  action: string;
  label: string;
  tooltip: string;
  paired?: string; // if set, also add this companion action
}

const PALETTE: PaletteEntry[] = [
  {
    action: "control.session.start",
    label: "Session",
    tooltip: "Add Session Start + Stop pair",
    paired: "control.session.stop",
  },
  {
    action: "control.setpoint",
    label: "Setpoint",
    tooltip: "Add Setpoint block",
  },
  {
    action: "program.enroll",
    label: "Enroll",
    tooltip: "Add Enroll + Unenroll pair",
    paired: "program.unenroll",
  },
];

/** The two mode-toggle radio options, in tab order (Home -> first, End -> last). */
const MODE_OPTIONS: BuilderMode[] = ["fleet", "csms-injection"];
const MODE_LABELS: Record<BuilderMode, string> = {
  fleet: "Fleet",
  "csms-injection": "CSMS injection",
};

interface TimelineToolbarProps {
  onAddBlock: (template: Omit<ScenarioBlock, "id">) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onImportYaml: () => void;
  onExportYaml: () => void;
  onImportLoadProfile: () => void;
  /** Existing blocks - used to compute a sensible insertion offset per action. */
  blocks: ScenarioBlock[];
  /** Plan 15-07: current authoring mode (Fleet vs CSMS Injection). */
  mode: BuilderMode;
  /**
   * Plan 15-07: fired when the user toggles the mode. The caller is expected
   * to route this through the useBuilderHistory setState so the change is
   * captured on the undo stack (T-15-07-02 repudiation mitigation).
   */
  onModeChange: (mode: BuilderMode) => void;
  /**
   * Plan 15-07: whether the current timeline contains any setpoint/envelope
   * blocks. When true AND mode='csms-injection', the toolbar surfaces an
   * inline warning that switching to Fleet hides those blocks (FLEET-07 -
   * the switch is reversible; blocks remain in the scenario).
   */
  hasInjectionBlocks: boolean;
  /**
   * Plan 15-08 (FLEET-04): VCN count from builder state. Used to seed the
   * default vcn_id when opening the FleetSessionBlockEditor in fleet mode.
   */
  vcnCount?: number;
  /** Scenario seed — forwarded for SOC auto-suggestion in FleetSessionBlockEditor. */
  seed?: number | null;
  /** Per-VCN model data (vcnId → capacityKwh + maxPowerKw) for SOC constraints. */
  vcnModelsMap?: Map<string, { capacityKwh: number; maxPowerKw: number }>;
  /** Global meter interval (ms) — shown as placeholder in per-VCN field. */
  globalSampleIntervalMs?: number;
  /**
   * Plan 51-03 (D-02 entry point): whether the Script side panel is open.
   * When `onToggleScript` is not supplied, no Script button renders at all.
   */
  scriptOpen?: boolean;
  /** Plan 51-03: fired when the Script toggle button is clicked. */
  onToggleScript?: () => void;
}

/**
 * Pick an insertion offset for a new block based on existing blocks:
 * - setpoint/envelope → end of the latest setpoint/envelope (so a series
 *   continues), or start of the last session if none exist, or end-of-fleet+1s
 *   if neither.
 * - session start → end of the latest session.stop + 1s, or 0 if none.
 * - session stop / paired markers → handled by caller via paired logic.
 * - everything else → end-of-everything + 1s.
 */
function pickInsertionOffsetMs(action: string, blocks: ScenarioBlock[]): number {
  const maxEnd = blocks.reduce((m, b) => Math.max(m, b.span.end), 0);

  if (action === "control.setpoint" || action === "control.envelope") {
    const sameKind = blocks.filter(
      (b) => b.action === "control.setpoint" || b.action === "control.envelope",
    );
    if (sameKind.length > 0) {
      return sameKind.reduce((m, b) => Math.max(m, b.span.end), 0);
    }
    const sessionStart = blocks.find((b) => b.action === "control.session.start");
    if (sessionStart) return sessionStart.span.end;
    return maxEnd > 0 ? maxEnd + 1_000 : 0;
  }

  if (action === SITE_LIMIT_ACTION) {
    const siteLimits = blocks.filter((b) => b.action === SITE_LIMIT_ACTION);
    if (siteLimits.length > 0) {
      return siteLimits.reduce((m, b) => Math.max(m, b.span.end), 0);
    }
    return 0;
  }

  return maxEnd > 0 ? maxEnd + 1_000 : 0;
}

export function TimelineToolbar({
  onAddBlock,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  onImportYaml,
  onExportYaml,
  onImportLoadProfile,
  blocks,
  mode,
  onModeChange,
  hasInjectionBlocks,
  vcnCount,
  seed,
  vcnModelsMap,
  globalSampleIntervalMs,
  scriptOpen,
  onToggleScript,
}: TimelineToolbarProps) {
  // Plan 15-08 / FLEET-04: state for the Fleet "Add Charging Session" popover.
  const [fleetSessionEditorOpen, setFleetSessionEditorOpen] = useState(false);
  // Plan 31-04 / D-05: state for the Fleet "Add Site Limit" popover (Fleet mode only).
  const [siteLimitEditorOpen, setSiteLimitEditorOpen] = useState(false);

  // Next vcn id = one past the highest vcn_<N> index already in duration blocks.
  const nextVcnId = useMemo(() => {
    const re = /^vcn_(\d+)$/;
    let max = -1;
    for (const b of blocks) {
      if (b.blockKind !== 'duration') continue;
      const m = re.exec(b.target);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    return `vcn_${max + 1}`;
  }, [blocks]);

  // Plan 51-03 / review round 2 (51-REVIEWS.md MEDIUM finding): the mode
  // radiogroup's keyboard contract and focus restoration. `radioRefs` lets the
  // keydown handler and the mode-keyed effect move DOM focus to the newly
  // checked option; `focusWithinRef` (set via onFocus/onBlur on the container)
  // ensures the effect only steals focus into the group when it was already
  // there — an external mode change (e.g. Undo) must never grab focus.
  const radioRefs = useRef<Record<BuilderMode, HTMLButtonElement | null>>({
    fleet: null,
    "csms-injection": null,
  });
  const focusWithinRef = useRef(false);

  const handleRadiogroupFocus = useCallback(() => {
    focusWithinRef.current = true;
  }, []);

  const handleRadiogroupBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      focusWithinRef.current = false;
    }
  }, []);

  const handleRadiogroupKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      let target: BuilderMode | null = null;
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown"
      ) {
        target = mode === "fleet" ? "csms-injection" : "fleet";
      } else if (e.key === "Home") {
        target = "fleet";
      } else if (e.key === "End") {
        target = "csms-injection";
      } else {
        return;
      }
      e.preventDefault();
      if (target !== mode) onModeChange(target);
      radioRefs.current[target]?.focus();
    },
    [mode, onModeChange],
  );

  // Re-focus the checked radio after a mode change, but only when focus was
  // already inside the radiogroup — never steal focus on an external change.
  useEffect(() => {
    if (focusWithinRef.current) {
      radioRefs.current[mode]?.focus();
    }
  }, [mode]);

  // Keyboard shortcuts for undo/redo
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        if (canUndo) onUndo();
      }
      if (e.ctrlKey && e.shiftKey && e.key === "Z") {
        e.preventDefault();
        if (canRedo) onRedo();
      }
      // Also handle Ctrl+Y as redo (Windows convention)
      if (e.ctrlKey && e.key === "y") {
        e.preventDefault();
        if (canRedo) onRedo();
      }
    },
    [canUndo, canRedo, onUndo, onRedo]
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  const handleAddBlock = (entry: PaletteEntry) => {
    // In CSMS Injection mode, anchor markers/setpoints to the fleet window
    // derived from existing duration (vcn_N) bars so they land at meaningful
    // positions instead of always piling up at the end.
    const fw = mode === "csms-injection" ? fleetWindow(blocks) : null;

    let startOffset: number;
    let endOffset: number;
    let pairedStartOffset: number;
    let pairedEndOffset: number;

    if (fw) {
      const { fleetStart, fleetEnd } = fw;
      const fleetSpan = fleetEnd - fleetStart;

      if (entry.action === "control.session.start") {
        // Start marker at fleet start, Stop marker at fleet end
        startOffset = fleetStart;
        endOffset = fleetStart + (BLOCK_DURATIONS["control.session.start"] ?? 30_000);
        pairedStartOffset = fleetEnd;
        pairedEndOffset = fleetEnd + (BLOCK_DURATIONS["control.session.stop"] ?? 2_000);
      } else if (entry.action === "program.enroll") {
        // Enroll at fleet start, Unenroll at fleet end
        startOffset = fleetStart;
        endOffset = fleetStart + (BLOCK_DURATIONS["program.enroll"] ?? 5_000);
        pairedStartOffset = fleetEnd;
        pairedEndOffset = fleetEnd + (BLOCK_DURATIONS["program.unenroll"] ?? 2_000);
      } else if (entry.action === "control.setpoint") {
        // Setpoint spans the full fleet window (minimum 5 min if fleet is very narrow)
        startOffset = fleetStart;
        endOffset = fleetStart + Math.max(fleetSpan, 5 * 60_000);
        pairedStartOffset = 0; // unused
        pairedEndOffset = 0;
      } else {
        startOffset = pickInsertionOffsetMs(entry.action, blocks);
        const dur = BLOCK_DURATIONS[entry.action] ?? 5_000;
        endOffset = startOffset + dur;
        pairedStartOffset = endOffset + 1_000;
        pairedEndOffset = pairedStartOffset + (BLOCK_DURATIONS[entry.paired ?? ""] ?? 5_000);
      }
    } else {
      startOffset = pickInsertionOffsetMs(entry.action, blocks);
      const dur = BLOCK_DURATIONS[entry.action] ?? 5_000;
      endOffset = startOffset + dur;
      pairedStartOffset = endOffset + 1_000;
      pairedEndOffset = pairedStartOffset + (BLOCK_DURATIONS[entry.paired ?? ""] ?? 5_000);
    }

    onAddBlock({
      action: entry.action,
      target: "all",
      rowId: "all",
      span: { start: startOffset, end: endOffset },
      params: defaultParams(entry.action),
      label: defaultLabel(entry.action),
    });

    if (entry.paired) {
      onAddBlock({
        action: entry.paired,
        target: "all",
        rowId: "all",
        span: { start: pairedStartOffset, end: pairedEndOffset },
        params: defaultParams(entry.paired),
        label: defaultLabel(entry.paired),
      });
    }
  };

  return (
    <TooltipProvider>
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2 pt-5">
          {/* Plan 51-03: Fleet / CSMS injection mode toggle, restyled as a
              plain-button radiogroup matching the v3 reference (lines 43-54).
              Real role="radio" elements (not shadcn ToggleGroup, which hardcodes
              legacy wrapper classes) so aria-checked/keyboard semantics are
              explicit and under our control. Touch target extended to 44px via
              the `before:` pseudo-element per PD-51-17 while the visual pill
              stays 34px tall. */}
          <div
            role="radiogroup"
            aria-label="Scenario authoring mode"
            className="flex rounded-control border border-line-2 bg-surface-1 p-[3px]"
            onKeyDown={handleRadiogroupKeyDown}
            onFocus={handleRadiogroupFocus}
            onBlur={handleRadiogroupBlur}
          >
            {MODE_OPTIONS.map((value) => {
              const checked = mode === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  ref={(el) => {
                    radioRefs.current[value] = el;
                  }}
                  onClick={() => {
                    if (value !== mode) onModeChange(value);
                  }}
                  className={cn(
                    "relative h-[34px] min-w-11 whitespace-nowrap rounded-[2px] px-3 text-fs-label cursor-pointer",
                    "before:absolute before:inset-x-0 before:-inset-y-[5px] before:content-['']",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk",
                    checked ? "bg-line-2 text-text-1" : "bg-transparent text-text-4 hover:text-text-1",
                  )}
                >
                  {MODE_LABELS[value]}
                </button>
              );
            })}
          </div>
          <span aria-hidden="true" className="mx-1.5 h-6 w-px bg-line-2" />

          {/* Block palette - Plan 15-08 (FLEET-04): swap palette per mode.
              Fleet mode shows two session/limit add buttons that open their
              respective popovers. CSMS Injection mode → legacy
              setpoint/envelope/enroll palette (unchanged v1.1 surface).
              Plan 51-03: restyled as plain buttons matching the v3 reference;
              add-flow behavior (popover open/commit/cancel) is unchanged. */}
          {mode === "fleet" ? (
            /* Pass the button as `anchor` so Radix PopoverAnchor has a reference
               element for floating-ui positioning. Without an anchor, PopoverContent
               renders at viewport (0,0) — invisible. TooltipTrigger asChild is
               incompatible with PopoverAnchor asChild on the same element, so use
               a native `title` attribute instead. */
            <>
              <FleetSessionBlockEditor
                open={fleetSessionEditorOpen}
                vcnCount={vcnCount ?? 1}
                defaultVcnId={nextVcnId}
                seed={seed}
                vcnModel={vcnModelsMap?.get(nextVcnId) ?? null}
                globalSampleIntervalMs={globalSampleIntervalMs}
                anchor={
                  <button
                    type="button"
                    className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                    onClick={() => setFleetSessionEditorOpen(true)}
                    title="Add a per-VCN charging session (arrival/departure/SOC)"
                  >
                    + Charging session
                  </button>
                }
                onCommit={(template) => {
                  onAddBlock(template);
                  setFleetSessionEditorOpen(false);
                }}
                onCancel={() => setFleetSessionEditorOpen(false)}
              />
              {/* Plan 31-04 / D-05: Add Site Limit button (Fleet mode only). */}
              <SiteLimitBlockEditor
                open={siteLimitEditorOpen}
                anchor={
                  <button
                    type="button"
                    className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                    onClick={() => setSiteLimitEditorOpen(true)}
                    title="Add a site-wide power limit step (kW ceiling for the DR event)"
                  >
                    + Site limit
                  </button>
                }
                onCommit={(template) => {
                  const start = pickInsertionOffsetMs(SITE_LIMIT_ACTION, blocks);
                  const duration = template.span.end - template.span.start;
                  onAddBlock({ ...template, span: { start, end: start + duration } });
                  setSiteLimitEditorOpen(false);
                }}
                onCancel={() => setSiteLimitEditorOpen(false)}
              />
            </>
          ) : (
            PALETTE.map((entry) => (
              <Tooltip key={entry.action}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex h-10 items-center gap-1 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                    onClick={() => handleAddBlock(entry)}
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                    {entry.label}
                  </button>
                </TooltipTrigger>
                <TooltipContent>{entry.tooltip}</TooltipContent>
              </Tooltip>
            ))
          )}

        {/* Undo/Redo (Plan 51-03): plain text buttons matching the v3 reference
            (lines 48-49) — the icons are dropped, but disabled state, onClick,
            aria-label and tooltip are unchanged, as is the Ctrl+Z/Ctrl+Shift+Z/
            Ctrl+Y keyboard effect above. */}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canUndo}
              onClick={onUndo}
              aria-label="Undo (Ctrl+Z)"
            >
              Undo
            </button>
          </TooltipTrigger>
          <TooltipContent>Undo (Ctrl+Z)</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canRedo}
              onClick={onRedo}
              aria-label="Redo (Ctrl+Shift+Z)"
            >
              Redo
            </button>
          </TooltipTrigger>
          <TooltipContent>Redo (Ctrl+Shift+Z)</TooltipContent>
        </Tooltip>

        {/* No zoom buttons here (F023). They existed, were enabled and
            aria-labelled, and called `() => {}` -- an announced control that
            did nothing. Zoom presets now live in ScenarioTimeline's overview
            panel (Plan 51-02); zoom is also still available by mouse wheel
            (ScenarioTimeline.tsx:769-818) with a "Fit" reset at :825. */}
        <span aria-hidden="true" className="mx-1.5 h-6 w-px bg-line-2" />

        {/* Script toggle (D-02 entry point, Plan 51-03 Task 2). Only rendered
            when the caller wires a script panel — callers that don't pass
            onToggleScript get no button at all (not a disabled one). */}
        {onToggleScript && (
          <button
            type="button"
            aria-pressed={!!scriptOpen}
            onClick={onToggleScript}
            className={cn(
              "flex h-10 items-center gap-2 rounded-control px-3 text-fs-label hover:bg-surface-3",
              scriptOpen ? "bg-line-2 text-text-1" : "bg-transparent text-text-2",
            )}
          >
            <svg width="14" height="12" viewBox="0 0 14 12" aria-hidden="true">
              <line x1="1" y1="1.5" x2="13" y2="1.5" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
              <line x1="1" y1="6" x2="13" y2="6" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
              <line x1="1" y1="10.5" x2="13" y2="10.5" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
            </svg>
            Script
          </button>
        )}

        {/* Tools cluster (Plan 51-03 Task 2): Import/Export YAML, the
            relabelled CSV disaggregation dialog entry point, and the
            fleet-from-load-profile link — pushed to the row's end via
            ml-auto. */}
        <div className="ml-auto flex flex-wrap gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                onClick={onImportYaml}
              >
                Import YAML
              </button>
            </TooltipTrigger>
            <TooltipContent>Import scenario from YAML file</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                onClick={onExportYaml}
              >
                Export YAML
              </button>
            </TooltipTrigger>
            <TooltipContent>Export scenario as YAML file</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="h-10 whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
                onClick={onImportLoadProfile}
              >
                Injection limits from CSV
              </button>
            </TooltipTrigger>
            <TooltipContent>
              Disaggregate a CSV load profile into per-VCN scheduled setpoints (for CSMS injection)
            </TooltipContent>
          </Tooltip>
          {/* GEN-07: sibling link for the fleet-mode generator workflow.
              Navigates to the standalone /scenarios/fleet-from-profile page
              where the user uploads a curve and generates a deterministic
              fleet. The "Apply to Builder" step on that page hydrates a
              draft via localStorage and returns to /scenarios/new. Plan
              51-03: the Link itself carries the button chrome — no nested
              button element. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Link
                href="/scenarios/fleet-from-profile"
                className="inline-flex h-10 items-center whitespace-nowrap rounded-control bg-transparent px-3 text-fs-label text-text-2 hover:bg-surface-3"
              >
                Fleet from load profile
              </Link>
            </TooltipTrigger>
            <TooltipContent>
              Generate a fleet of charging sessions whose aggregate matches a target curve
            </TooltipContent>
          </Tooltip>
        </div>
        </div>

        {/* Plan 15-07 / FLEET-07: inline warning when leaving CSMS Injection
            would hide setpoint/envelope blocks. The switch is reversible -
            blocks remain in the scenario YAML; the Fleet timeline simply
            does not render them. */}
        {mode === "csms-injection" && hasInjectionBlocks && (
          <p className="pt-2 text-fs-label text-status-warn">
            Switching to Fleet mode hides CSMS Injection blocks - they remain in the scenario but the Fleet timeline won&apos;t render them.
          </p>
        )}
      </div>
    </TooltipProvider>
  );
}

// ─── BuilderHeaderActions (Plan 51-09 / PD-51-06) ──────────────────────────
// Save / Run / error chrome, split out of TimelineToolbar so it can render in
// the reskinned page header (reference lines 25-37) instead of the toolbar
// row. The error-count gating that T-51-19 depends on lives here now —
// unchanged in spirit from the toolbar's prior Save/Run buttons.

export interface BuilderHeaderActionsProps {
  errorCount: number;
  /** Error-severity validation messages shown in the "Fix before running" panel. */
  errors: ValidationError[];
  warnings: string[];
  /**
   * blockId of the first error-severity message whose block is a real
   * timeline block (not the "properties" sentinel). Null hides "Show on
   * timeline" entirely — scenario-property errors already surface under
   * their own Fleet-tab field (PD-51-08).
   */
  showTargetBlockId: string | null;
  onShowOnTimeline: (blockId: string) => void;
  onSave: () => void;
  onRun: () => void;
  isSaving: boolean;
}

export function BuilderHeaderActions({
  errorCount,
  errors,
  warnings,
  showTargetBlockId,
  onShowOnTimeline,
  onSave,
  onRun,
  isSaving,
}: BuilderHeaderActionsProps) {
  const [panelOpen, setPanelOpen] = useState(false);

  // Close the panel if it was open and the last error is fixed out from under
  // it (e.g. an Inspector edit resolves the only remaining error).
  useEffect(() => {
    if (errorCount === 0) setPanelOpen(false);
  }, [errorCount]);

  useEffect(() => {
    if (!panelOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setPanelOpen(false);
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [panelOpen]);

  return (
    <TooltipProvider>
      <div className="relative ml-auto flex flex-wrap items-center gap-2">
        {warnings.length > 0 && errorCount === 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex h-10 items-center rounded-control px-3 text-fs-label text-status-warn">
                {warnings.length} warning{warnings.length !== 1 ? "s" : ""}
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs whitespace-pre-wrap">
              {warnings.join("\n\n")}
            </TooltipContent>
          </Tooltip>
        )}

        {errorCount > 0 && (
          <button
            type="button"
            aria-expanded={panelOpen}
            aria-controls="builder-error-panel"
            onClick={() => setPanelOpen((o) => !o)}
            className="h-10 whitespace-nowrap rounded-control bg-status-fail-bg px-3.5 text-fs-label text-status-fail-text"
          >
            {errorCount} error{errorCount !== 1 ? "s" : ""}
          </button>
        )}

        {panelOpen && errorCount > 0 && (
          <div
            id="builder-error-panel"
            role="dialog"
            aria-label="Fix before running"
            className="absolute right-0 top-full z-30 mt-2 flex w-[min(400px,calc(100vw-40px))] flex-col gap-2.5 rounded-panel border border-status-fail bg-surface-3 px-[18px] py-4"
          >
            <span className="text-fs-label text-status-fail-text">Fix before running</span>
            {errors.map((e, i) => (
              <p key={i} className="m-0 text-fs-body leading-[1.4]">
                {e.message}
              </p>
            ))}
            <div className="flex gap-2">
              {showTargetBlockId && (
                <button
                  type="button"
                  onClick={() => {
                    onShowOnTimeline(showTargetBlockId);
                    setPanelOpen(false);
                  }}
                  className="h-10 rounded-control bg-chalk px-3.5 text-fs-label text-bg-page hover:bg-[#e6e6e6]"
                >
                  Show on timeline
                </button>
              )}
              <button
                type="button"
                onClick={() => setPanelOpen(false)}
                className="h-10 rounded-control bg-line-2 px-3.5 text-fs-label text-text-1"
              >
                Close
              </button>
            </div>
          </div>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={onSave}
              disabled={errorCount > 0 || isSaving}
              className="h-10 rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSaving ? "Saving…" : "Save Scenario"}
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {errorCount > 0 ? "Fix validation errors before saving" : "Save scenario"}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={onRun}
              disabled={errorCount > 0}
              className="h-10 whitespace-nowrap rounded-control bg-chalk px-4 text-fs-label text-bg-page hover:bg-[#e6e6e6] disabled:cursor-not-allowed disabled:opacity-50"
            >
              Run scenario
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {errorCount > 0 ? "Fix validation errors before running" : "Run this scenario"}
          </TooltipContent>
        </Tooltip>
      </div>
    </TooltipProvider>
  );
}
