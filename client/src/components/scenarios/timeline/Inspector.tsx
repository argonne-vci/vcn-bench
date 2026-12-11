// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Inspector — selection-driven side panel (Plan 51-04 / D-03).
 *
 * Replaces the anchored BlockPopover/duration-editor popovers for the
 * edit-existing-block flow with a persistent panel that renders beside the
 * timeline whenever a block is selected. Writes back ONLY through the
 * existing onBlockUpdate/onBlockResize/onDurationBlockEdit/onBlockDelete
 * callbacks already wired in builder.tsx/ScenarioTimeline.tsx — no parallel
 * state path (D-03).
 *
 * Dispatches by block kind per the Inspector field/action matrix in
 * 51-CONTEXT.md (branches evaluated top to bottom, first match wins):
 *   1. Site limit (duration + SITE_LIMIT_ACTION)           — Task 1
 *   2. Charging session (duration + session.start)         — Task 2
 *   3. Setpoint                                            — Task 3
 *   4. Envelope                                            — Task 3
 *   5. Session event (session.start/stop markers)          — Task 3
 *   6. Program event (enroll/unenroll)                     — Task 3
 *   7. Anything else (generic read-only + Duration)        — Task 3
 *
 * Duration blocks (site limit, fleet session) reuse their existing editor
 * component via variant="inline" — same validation, Save commits once via
 * onDurationBlockEdit. Every other block type (rows 3-7) gets coalesced live
 * fields via the local InspectorNumberField, so a run of keystrokes
 * collapses into one undo entry (F024, RESEARCH Pitfall 1). Rows 3-7 render
 * a "Delete block" button; rows 1-2 delete through their own inline editor.
 */
import React, { useEffect, useRef, useState } from "react";
import { formatScenarioClock } from "@/lib/builder-time";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import type { SetStateOptions } from "../../../hooks/useBuilderHistory.js";
import { SITE_LIMIT_ACTION } from "../../../lib/siteLimitConstants.js";
import { SiteLimitBlockEditor } from "./SiteLimitBlockEditor.js";
import { FleetSessionBlockEditor } from "./FleetSessionBlockEditor.js";

export interface InspectorProps {
  /** Currently selected block, or null if nothing is selected. */
  block: ScenarioBlock | null;
  /** Full validation error list — Inspector filters to this block's own messages. */
  validationErrors: ValidationError[];
  /** Live coalesced field write-back (rows 3-7). */
  onBlockUpdate: (
    blockId: string,
    params: Record<string, unknown>,
    opts?: SetStateOptions,
  ) => void;
  /** Live coalesced resize write-back (rows 3-4, 7 Duration (s) field). */
  onBlockResize: (
    blockId: string,
    span: { start: number; end: number },
    opts?: SetStateOptions,
  ) => void;
  /** Ends the current coalesced run — wired to every live field's onBlur. */
  onEndCoalesce: () => void;
  /** Duration-block (site limit, fleet session) Save write-back — commits once. */
  onDurationBlockEdit: (blockId: string, template: Omit<ScenarioBlock, "id">) => void;
  /** Delete the selected block. */
  onBlockDelete: (blockId: string) => void;
  /** Close the Inspector (Close button / duration-editor Cancel). */
  onClose: () => void;
  /** Total VCN count — forwarded to the inline fleet-session editor. */
  vcnCount: number;
  /** Scenario seed — forwarded to the inline fleet-session editor. */
  seed?: number | null;
  /** EV model data for the selected VCN — forwarded to the inline fleet-session editor. */
  vcnModel?: { capacityKwh: number; maxPowerKw: number } | null;
  /** Global meter interval (ms) — forwarded to the inline fleet-session editor. */
  globalSampleIntervalMs?: number;
}

/** Read-only field box matching the reference's Inspector field shape (lines 119-127). */
function InspectorValue({
  label,
  value,
  help,
}: {
  label: string;
  value: React.ReactNode;
  help?: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-fs-label text-text-3">{label}</span>
      <div className="flex h-10 items-center rounded-control border border-line-2 bg-surface-1 px-3 text-fs-label tabular-nums">
        {value}
      </div>
      {help && <span className="text-fs-caption text-text-4">{help}</span>}
    </div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="Close inspector"
      onClick={onClose}
      className="ml-auto flex h-10 w-10 flex-none cursor-pointer items-center justify-center rounded-control hover:bg-line-2"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <line x1="1" y1="1" x2="11" y2="11" stroke="var(--text-3)" strokeWidth="1.5" />
        <line x1="11" y1="1" x2="1" y2="11" stroke="var(--text-3)" strokeWidth="1.5" />
      </svg>
    </button>
  );
}

/**
 * InspectorNumberField contract (51-CONTEXT.md, review finding 51-04 HIGH).
 *
 * Holds a draft string, the last number it sent (committedRef) and whether
 * it is focused. On input, a draft that parses to a finite number >= min
 * commits immediately (keystroke-per-commit, matching today's property so
 * pressing Save without blurring never saves a pre-edit value); anything
 * else commits NOTHING and shows an inline error. On blur, an invalid or
 * empty draft resets to the stored value — a blank or invalid box can never
 * outlive focus. While focused, the draft only re-syncs to an external value
 * change (undo/redo) when that value differs from what this field itself
 * last committed, so an in-progress "1." or an invalid draft is never
 * clobbered by its own echo.
 */
function InspectorNumberField({
  id,
  label,
  value,
  min,
  step = 1,
  onChange,
  onBlur,
  help,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  step?: number;
  onChange: (value: number) => void;
  onBlur: () => void;
  help?: string;
}) {
  const [draft, setDraft] = useState<string>(String(value));
  const [error, setError] = useState<string | null>(null);
  const committedRef = useRef<number>(value);
  const focusedRef = useRef<boolean>(false);

  useEffect(() => {
    if (!focusedRef.current || value !== committedRef.current) {
      setDraft(String(value));
      committedRef.current = value;
      setError(null);
    }
    // Only re-sync off an external value change — draft/error state is
    // intentionally excluded so typing doesn't re-trigger this effect.
  }, [value]);

  const errorId = `${id}-error`;

  function handleChange(next: string) {
    setDraft(next);
    const trimmed = next.trim();
    const n = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(n)) {
      if (n >= min) {
        onChange(n);
        committedRef.current = n;
        setError(null);
        return;
      }
      setError(`Must be at least ${min}`);
      return;
    }
    setError("Enter a number");
  }

  function handleFocus() {
    focusedRef.current = true;
  }

  function handleBlur() {
    focusedRef.current = false;
    if (error) {
      setDraft(String(value));
      setError(null);
    }
    onBlur();
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-fs-label text-text-3">
        {label}
      </label>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        step={step}
        value={draft}
        aria-invalid={error ? "true" : "false"}
        aria-describedby={error ? errorId : undefined}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={handleFocus}
        onBlur={handleBlur}
        className="h-10 rounded-control border border-line-2 bg-surface-1 px-3 text-fs-label tabular-nums aria-[invalid=true]:border-status-fail"
      />
      {help && !error && <span className="text-fs-caption text-text-4">{help}</span>}
      {error && (
        <p role="alert" id={errorId} className="text-fs-caption text-status-fail-text">
          {error}
        </p>
      )}
    </div>
  );
}

/** "All N VCNs" for target "all", otherwise the target id verbatim. */
function targetDisplay(target: string, vcnCount: number): string {
  return target === "all" ? `All ${vcnCount} VCNs` : target;
}

function DeleteBlockButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="self-start h-10 cursor-pointer rounded-control px-3.5 text-fs-label text-status-fail-text hover:bg-status-fail-bg"
    >
      Delete block
    </button>
  );
}

function ValidationMessages({
  errors,
}: {
  errors: ValidationError[];
}) {
  if (errors.length === 0) return null;
  return (
    <>
      {errors.map((e, i) => (
        <p
          key={i}
          role="alert"
          className={
            e.severity === "warning" ? "text-fs-label text-status-warn" : "text-fs-label text-status-fail-text"
          }
        >
          {e.message}
        </p>
      ))}
    </>
  );
}

export function Inspector({
  block,
  validationErrors,
  onBlockUpdate,
  onBlockResize,
  onEndCoalesce,
  onDurationBlockEdit,
  onBlockDelete,
  onClose,
  vcnCount,
  seed,
  vcnModel,
  globalSampleIntervalMs,
}: InspectorProps) {
  useEffect(() => {
    if (!block) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [block, onClose]);

  const isSiteLimit =
    !!block && block.action === SITE_LIMIT_ACTION && block.blockKind === "duration";
  const isFleetSession =
    !!block && block.blockKind === "duration" && block.action === "control.session.start";
  const isSetpoint = !!block && block.action === "control.setpoint";
  const isEnvelope = !!block && block.action === "control.envelope";
  const isSessionEvent =
    !!block &&
    (block.action === "control.session.start" || block.action === "control.session.stop");
  const isProgramEvent =
    !!block && (block.action === "program.enroll" || block.action === "program.unenroll");

  let kind = "";
  let body: React.ReactNode = null;
  const blockErrors = block ? validationErrors.filter((e) => e.blockId === block.id) : [];

  function durationField(b: ScenarioBlock, keySuffix: string) {
    const durationSec = Math.round((b.span.end - b.span.start) / 1000);
    return (
      <InspectorNumberField
        id="inspector-duration"
        label="Duration (s)"
        value={durationSec}
        min={1}
        step={1}
        onChange={(v) =>
          onBlockResize(
            b.id,
            { start: b.span.start, end: b.span.start + Math.round(v) * 1000 },
            { coalesceKey: `inspector:${b.id}:${keySuffix}` },
          )
        }
        onBlur={onEndCoalesce}
      />
    );
  }

  if (!block) {
    body = <p className="text-fs-label text-text-3">Nothing selected.</p>;
  } else if (isSiteLimit) {
    kind = "Site limit";
    body = (
      <>
        <InspectorValue label="Starts" value={formatScenarioClock(block.span.start)} />
        <InspectorValue label="Ends" value={formatScenarioClock(block.span.end)} />
        <SiteLimitBlockEditor
          variant="inline"
          block={block}
          onCommit={(template) => onDurationBlockEdit(block.id, template)}
          onCancel={onClose}
          onDelete={() => onBlockDelete(block.id)}
        />
      </>
    );
  } else if (isFleetSession) {
    kind = "Charging session";
    body = (
      <FleetSessionBlockEditor
        variant="inline"
        block={block}
        vcnCount={vcnCount}
        seed={seed}
        vcnModel={vcnModel}
        globalSampleIntervalMs={globalSampleIntervalMs}
        onCommit={(template) => onDurationBlockEdit(block.id, template)}
        onCancel={onClose}
        onDelete={() => onBlockDelete(block.id)}
      />
    );
  } else if (isSetpoint) {
    kind = "Setpoint";
    const kw = Number(block.params.kw ?? 0);
    body = (
      <>
        <ValidationMessages errors={blockErrors} />
        <InspectorValue label="Target" value={targetDisplay(block.target, vcnCount)} />
        <InspectorValue label="Time offset" value={formatScenarioClock(block.span.start)} />
        <InspectorNumberField
          id="inspector-kw"
          label="kW"
          value={kw}
          min={0}
          step={0.1}
          onChange={(v) =>
            onBlockUpdate(block.id, { kw: v }, { coalesceKey: `inspector:${block.id}:kw` })
          }
          onBlur={onEndCoalesce}
        />
        {durationField(block, "duration")}
        <DeleteBlockButton onClick={() => onBlockDelete(block.id)} />
      </>
    );
  } else if (isEnvelope) {
    kind = "Envelope";
    const maxKw = Number(block.params.max_kw ?? 0);
    const minKw = Number(block.params.min_kw ?? 0);
    body = (
      <>
        <ValidationMessages errors={blockErrors} />
        <InspectorValue label="Target" value={targetDisplay(block.target, vcnCount)} />
        <InspectorNumberField
          id="inspector-max-kw"
          label="Max kW"
          value={maxKw}
          min={0}
          step={0.1}
          onChange={(v) =>
            onBlockUpdate(
              block.id,
              { max_kw: v },
              { coalesceKey: `inspector:${block.id}:max_kw` },
            )
          }
          onBlur={onEndCoalesce}
        />
        <InspectorNumberField
          id="inspector-min-kw"
          label="Min kW"
          value={minKw}
          min={0}
          step={0.1}
          onChange={(v) =>
            onBlockUpdate(
              block.id,
              { min_kw: v },
              { coalesceKey: `inspector:${block.id}:min_kw` },
            )
          }
          onBlur={onEndCoalesce}
        />
        <InspectorValue label="Time offset" value={formatScenarioClock(block.span.start)} />
        {durationField(block, "duration")}
        <DeleteBlockButton onClick={() => onBlockDelete(block.id)} />
      </>
    );
  } else if (isSessionEvent) {
    kind = "Session event";
    body = (
      <>
        <ValidationMessages errors={blockErrors} />
        <InspectorValue label="Target" value={targetDisplay(block.target, vcnCount)} />
        <InspectorValue label="At" value={formatScenarioClock(block.span.start)} />
        <DeleteBlockButton onClick={() => onBlockDelete(block.id)} />
      </>
    );
  } else if (isProgramEvent) {
    kind = "Program event";
    body = (
      <>
        <ValidationMessages errors={blockErrors} />
        <InspectorValue label="Target" value={targetDisplay(block.target, vcnCount)} />
        <InspectorValue label="At" value={formatScenarioClock(block.span.start)} />
        <DeleteBlockButton onClick={() => onBlockDelete(block.id)} />
      </>
    );
  } else {
    // Row 7: generator/legacy actions, and a site-limit action without
    // blockKind: "duration" — anything that falls through every named kind.
    kind = "Block";
    body = (
      <>
        <ValidationMessages errors={blockErrors} />
        <InspectorValue label="Target" value={targetDisplay(block.target, vcnCount)} />
        <InspectorValue label="Action" value={<span className="font-mono">{block.action}</span>} />
        {Object.entries(block.params).map(([key, value]) => (
          <InspectorValue key={key} label={key} value={<span className="font-mono">{String(value)}</span>} />
        ))}
        <InspectorValue label="Time offset" value={formatScenarioClock(block.span.start)} />
        {durationField(block, "duration")}
        <DeleteBlockButton onClick={() => onBlockDelete(block.id)} />
      </>
    );
  }

  return (
    <aside
      aria-label="Inspector"
      className="sticky top-4 overflow-hidden rounded-panel border border-line-2"
    >
      <div className="flex items-start gap-3 border-b border-line-2 bg-surface-2 px-5 py-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-fs-caption text-text-4">{kind}</span>
          <span className="truncate text-fs-panel">{block?.label ?? ""}</span>
        </div>
        <CloseButton onClose={onClose} />
      </div>
      <div className="flex flex-col gap-4 px-5 py-[18px]">{body}</div>
    </aside>
  );
}
