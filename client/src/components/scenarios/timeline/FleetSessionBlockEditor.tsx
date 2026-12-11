// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FleetSessionBlockEditor - fleet-mode session block editor (Plan 15-08 / FLEET-04).
 *
 * Captures arrival_ms, departure_ms, vcn_id, arrival_soc_pct (optional),
 * target_soc_pct (optional), and sample_interval_ms (optional, per-VCN override)
 * and emits a ScenarioBlock template with:
 *   - action:   "control.session.start"
 *   - target:   vcn_id
 *   - rowId:    vcn_id
 *   - span:     { start: arrival_ms, end: departure_ms }
 *   - params:   { arrival_soc_pct?, target_soc_pct?, target_energy_kwh?, sample_interval_ms? }
 *   - blockKind: "duration"  (so the timeline styles it as a session strip;
 *                             on YAML round-trip computeSmartSpans will tag
 *                             the same way via the FLEET-03 explicit-duration
 *                             gate in scenarioBuilder.ts.)
 *
 * When `seed` and `vcnModel` are provided and the block is new (no existing
 * arrival_soc_pct/target_soc_pct), SOC fields are auto-populated once on open
 * using a deterministic mulberry32 draw keyed to the VCN index.
 *
 * Wraps a Radix Popover via the shadcn wrapper at @/components/ui/popover.
 * Rendered "controlled" - the parent decides when the popover is open.
 */
import React, { useEffect, useState, useMemo } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Popover, PopoverContent } from "@/components/ui/popover";
// PopoverAnchor is not re-exported by the shadcn wrapper; use the primitive directly.
const PopoverAnchor = PopoverPrimitive.Anchor;
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import { mulberry32 } from "../../../lib/evModels.js";

// ─── Defaults ────────────────────────────────────────────────────────────────

/** Default arrival = 0ms (scenario start). */
const DEFAULT_ARRIVAL_MS = 0;
/** Default departure = 1 hour from scenario start. */
const DEFAULT_DEPARTURE_MS = 60 * 60 * 1000;
/** Default VCN id when creating a new block (parent overrides via prop). */
const DEFAULT_VCN_ID = "vcn_0";
/** Round-trip charging efficiency (matches ev_models.js ENERGY_SOC_CONVERSION_EFFICIENCY). */
const CHARGE_EFFICIENCY = 0.9;

/** Derive VCN index from "vcn_N" string, returns 0 if unparseable. */
function vcnIndex(id: string): number {
  const m = /^vcn_(\d+)$/.exec(id);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Compute seeded SOC suggestions for a given VCN.
 * Arrival SOC: 10–90% (uniform). Target SOC: arrival + up to the physically
 * achievable delta given maxPowerKw, durationHours, capacityKwh.
 * Returns null when seed or vcnModel is unavailable.
 */
function suggestSoc(
  seed: number,
  vcnId: string,
  durationMs: number,
  vcnModel: { capacityKwh: number; maxPowerKw: number },
): { arrival: number; target: number } {
  // Two independent draws per VCN: offset seed by index * prime to avoid
  // correlating with model-assignment draws (which use index * 1).
  const idx = vcnIndex(vcnId);
  const rngA = mulberry32(seed + idx * 97 + 13);
  const rngB = mulberry32(seed + idx * 97 + 41);
  const arrival = Math.round(rngA() * 80 + 10); // 10–90%
  const durationHours = durationMs / 3_600_000;
  const maxDeltaSoc =
    Math.min(100 - arrival,
      (durationHours * vcnModel.maxPowerKw * CHARGE_EFFICIENCY) /
        vcnModel.capacityKwh *
        100,
    );
  const target = Math.min(100, Math.round(arrival + rngB() * maxDeltaSoc));
  return { arrival, target };
}

// ─── Validation ──────────────────────────────────────────────────────────────

/** vcn id pattern - alphanumeric + underscore (mitigates T-15-08-03 tampering). */
const VCN_ID_PATTERN = /^vcn_\d+$/;

interface ValidationResult {
  ok: boolean;
  error: string | null;
}

function validate({
  arrival,
  departure,
  vcnId,
  arrivalSoc,
  targetSoc,
  sampleIntervalMs,
  vcnModel,
}: {
  arrival: number | null;
  departure: number | null;
  vcnId: string;
  arrivalSoc: number | null;
  targetSoc: number | null;
  sampleIntervalMs: number | null;
  vcnModel?: { capacityKwh: number; maxPowerKw: number } | null;
}): ValidationResult {
  if (arrival === null || Number.isNaN(arrival)) {
    return { ok: false, error: "Arrival must be a number ≥ 0 minutes" };
  }
  if (arrival < 0) {
    return { ok: false, error: "Arrival must be a number ≥ 0 minutes" };
  }
  if (departure === null || Number.isNaN(departure)) {
    return { ok: false, error: "Departure must be a number in minutes" };
  }
  if (departure <= arrival) {
    return {
      ok: false,
      error: "Departure must be after Arrival",
    };
  }
  if (!VCN_ID_PATTERN.test(vcnId)) {
    return {
      ok: false,
      error: "VCN id must match vcn_<number> (e.g. vcn_0, vcn_3)",
    };
  }
  if (arrivalSoc !== null && (arrivalSoc < 0 || arrivalSoc > 100)) {
    return { ok: false, error: "Arrival SOC must be between 0 and 100" };
  }
  if (targetSoc !== null && (targetSoc < 0 || targetSoc > 100)) {
    return { ok: false, error: "Target SOC must be between 0 and 100" };
  }
  if (targetSoc !== null && arrivalSoc !== null && targetSoc < arrivalSoc) {
    return { ok: false, error: "Target SOC must be ≥ Arrival SOC" };
  }
  if (
    targetSoc !== null &&
    arrivalSoc !== null &&
    vcnModel &&
    departure !== null &&
    arrival !== null
  ) {
    const durationHours = (departure - arrival) / 60;
    const maxDelta =
      (durationHours * vcnModel.maxPowerKw * CHARGE_EFFICIENCY) /
      vcnModel.capacityKwh *
      100;
    if (targetSoc - arrivalSoc > maxDelta + 0.5) {
      return {
        ok: false,
        error: `Target SOC exceeds what's physically achievable in this session (~${Math.round(arrivalSoc + maxDelta)}% max)`,
      };
    }
  }
  if (sampleIntervalMs !== null && (sampleIntervalMs < 0.1 || !Number.isFinite(sampleIntervalMs))) {
    return { ok: false, error: "Meter interval must be ≥ 0.1 s" };
  }
  return { ok: true, error: null };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function minToMs(min: number): number {
  return Math.round(min * 60000);
}

function msToMin(ms: number): number {
  return ms / 60000;
}

function parseFloatOrNull(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : NaN; // NaN flows through validate()
}

// ─── Component ───────────────────────────────────────────────────────────────

export interface FleetSessionBlockEditorProps {
  /** When defined, fields pre-populate from this block (edit mode). */
  block?: ScenarioBlock;
  /** Total VCN count - kept for callers; use defaultVcnId for the initial id. */
  vcnCount: number;
  /** Pre-computed next vcn id to use when creating a new block (e.g. "vcn_2"). */
  defaultVcnId?: string;
  /** Whether the popover is open. Defaults to true. Ignored when variant="inline". */
  open?: boolean;
  /** Optional anchor element id (parent renders the trigger). Ignored when variant="inline". */
  anchor?: React.ReactNode;
  /**
   * "popover" (default) wraps the form in a Radix Popover for the toolbar's
   * add-new-block flow. "inline" renders the same form directly with no
   * popover/anchor, for the Inspector panel (Plan 51-04).
   */
  variant?: "popover" | "inline";
  /** Called on Save with a ScenarioBlock template (no `id` - parent assigns). */
  onCommit: (block: Omit<ScenarioBlock, "id">) => void;
  /** Called on Cancel or close. */
  onCancel: () => void;
  /** If provided, renders a Delete button that calls this handler. */
  onDelete?: () => void;
  /**
   * Scenario seed — used to auto-generate deterministic SOC suggestions for
   * new blocks. No effect when editing an existing block that already has SOC.
   */
  seed?: number | null;
  /**
   * EV model data for the VCN being edited. Used for physical constraint on
   * target SOC and to derive target energy display.
   */
  vcnModel?: { capacityKwh: number; maxPowerKw: number } | null;
  /** Global meter interval (ms) — shown as placeholder when per-VCN field is empty. */
  globalSampleIntervalMs?: number;
}

export function FleetSessionBlockEditor({
  block,
  vcnCount: _vcnCount,
  defaultVcnId,
  open = true,
  anchor,
  variant = "popover",
  onCommit,
  onCancel,
  onDelete,
  seed,
  vcnModel,
  globalSampleIntervalMs,
}: FleetSessionBlockEditorProps) {
  void _vcnCount;

  // ── Form state (strings, parsed at validate-time) ────────────────────────
  const initialArrival = block?.span.start ?? DEFAULT_ARRIVAL_MS;
  const initialDeparture = block?.span.end ?? DEFAULT_DEPARTURE_MS;
  const initialVcn = block?.target ?? defaultVcnId ?? DEFAULT_VCN_ID;

  // SOC auto-suggest: seed wins over stored values so SOC is always derived from seed when present.
  function computeInitialSoc(vcnId: string, arrivalMs: number, departureMs: number) {
    if (seed == null || !vcnModel) return { arrival: "", target: "" };
    const s = suggestSoc(seed, vcnId, departureMs - arrivalMs, vcnModel);
    return { arrival: String(s.arrival), target: String(s.target) };
  }
  const initialSocSuggestion = computeInitialSoc(initialVcn, initialArrival, initialDeparture);

  const initialArrivalSoc =
    (seed != null && vcnModel)
      ? initialSocSuggestion.arrival
      : typeof block?.params?.arrival_soc_pct === "number"
        ? String(block.params.arrival_soc_pct)
        : "";
  const initialTargetSoc =
    (seed != null && vcnModel)
      ? initialSocSuggestion.target
      : typeof block?.params?.target_soc_pct === "number"
        ? String(block.params.target_soc_pct)
        : "";
  // Field is displayed in seconds; stored in params as ms.
  const initialSampleInterval =
    typeof block?.params?.sample_interval_ms === "number"
      ? String(block.params.sample_interval_ms / 1000)
      : "";

  const [arrivalStr, setArrivalStr] = useState<string>(String(msToMin(initialArrival)));
  const [departureStr, setDepartureStr] = useState<string>(String(msToMin(initialDeparture)));
  const [vcnId, setVcnId] = useState<string>(initialVcn);
  const [arrivalSocStr, setArrivalSocStr] = useState<string>(initialArrivalSoc);
  const [targetSocStr, setTargetSocStr] = useState<string>(initialTargetSoc);
  const [sampleIntervalStr, setSampleIntervalStr] = useState<string>(initialSampleInterval);

  // Re-sync when `block` or `defaultVcnId` prop changes (popover re-opens).
  useEffect(() => {
    const newArrival = block?.span.start ?? DEFAULT_ARRIVAL_MS;
    const newDeparture = block?.span.end ?? DEFAULT_DEPARTURE_MS;
    const newVcnId = block?.target ?? defaultVcnId ?? DEFAULT_VCN_ID;
    setArrivalStr(String(msToMin(newArrival)));
    setDepartureStr(String(msToMin(newDeparture)));
    setVcnId(newVcnId);

    if (seed != null && vcnModel) {
      const s = suggestSoc(seed, newVcnId, newDeparture - newArrival, vcnModel);
      setArrivalSocStr(String(s.arrival));
      setTargetSocStr(String(s.target));
    } else if (typeof block?.params?.arrival_soc_pct === "number") {
      setArrivalSocStr(String(block.params.arrival_soc_pct));
      setTargetSocStr(
        typeof block?.params?.target_soc_pct === "number"
          ? String(block.params.target_soc_pct)
          : "",
      );
    } else {
      setArrivalSocStr("");
      setTargetSocStr("");
    }

    setSampleIntervalStr(
      typeof block?.params?.sample_interval_ms === "number"
        ? String(block.params.sample_interval_ms / 1000)
        : "",
    );
  }, [block, defaultVcnId, seed, vcnModel]);

  // ── Derived: target energy display ──────────────────────────────────────
  const targetEnergyKwh = useMemo(() => {
    if (!vcnModel) return null;
    const a = parseFloatOrNull(arrivalSocStr);
    const t = parseFloatOrNull(targetSocStr);
    if (a === null || t === null || t <= a) return null;
    return ((t - a) / 100 * vcnModel.capacityKwh / CHARGE_EFFICIENCY);
  }, [arrivalSocStr, targetSocStr, vcnModel]);

  // ── Validation (re-runs on every keystroke) ──────────────────────────────
  const validation = useMemo<ValidationResult>(() => {
    const arrival = parseFloatOrNull(arrivalStr);
    const departure = parseFloatOrNull(departureStr);
    const arrivalSoc = arrivalSocStr.trim() === "" ? null : parseFloatOrNull(arrivalSocStr);
    const targetSoc = targetSocStr.trim() === "" ? null : parseFloatOrNull(targetSocStr);
    // Field is in seconds; validate expects seconds (renamed for clarity).
    const sampleIntervalMs = sampleIntervalStr.trim() === "" ? null : parseFloatOrNull(sampleIntervalStr);
    return validate({
      arrival,
      departure,
      vcnId,
      arrivalSoc,
      targetSoc,
      sampleIntervalMs, // seconds — validate threshold is 0.1 s
      vcnModel,
    });
  }, [arrivalStr, departureStr, vcnId, arrivalSocStr, targetSocStr, sampleIntervalStr, vcnModel]);

  // ── Submit handler ───────────────────────────────────────────────────────
  function handleSave() {
    if (!validation.ok) return;
    const arrivalMin = parseFloatOrNull(arrivalStr)!;
    const departureMin = parseFloatOrNull(departureStr)!;
    const arrival = minToMs(arrivalMin);
    const departure = minToMs(departureMin);
    const params: Record<string, unknown> = {};
    if (arrivalSocStr.trim() !== "") {
      params.arrival_soc_pct = Number(arrivalSocStr);
    }
    if (targetSocStr.trim() !== "") {
      params.target_soc_pct = Number(targetSocStr);
    }
    if (targetEnergyKwh !== null) {
      params.target_energy_kwh = Math.round(targetEnergyKwh * 100) / 100;
    }
    if (sampleIntervalStr.trim() !== "") {
      params.sample_interval_ms = Math.round(Number(sampleIntervalStr) * 1000);
    }
    const label = vcnId;
    onCommit({
      action: "control.session.start",
      target: vcnId,
      rowId: vcnId,
      span: { start: arrival, end: departure },
      params,
      label,
      // FLEET-03: flag this as a duration block so the timeline styles it
      // as a session strip; computeSmartSpans will re-derive the same
      // discriminator on the next YAML round-trip.
      blockKind: "duration",
    });
  }

  // ── Content (rendered inside Popover, or directly when inline) ───────────
  const idPrefix = variant === "inline" ? "fsb-inline-" : "fsb-";

  const content = (
    <div
      className={
        variant === "inline"
          ? "flex flex-col gap-4"
          : "flex w-72 flex-col gap-3 rounded-panel border border-line-3 bg-surface-3 p-4"
      }
    >
      {variant === "popover" && (
        <div className="text-fs-label text-text-1">
          {block ? "Edit charging session" : "Add charging session"}
        </div>
      )}

      {/* VCN id */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}vcn-id`} className="text-fs-label text-text-3">
          VCN id
        </Label>
        <Input
          id={`${idPrefix}vcn-id`}
          type="text"
          value={vcnId}
          onChange={(e) => setVcnId(e.target.value)}
          pattern="^vcn_\d+$"
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Arrival */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}arrival`} className="text-fs-label text-text-3">
          Arrival (min)
        </Label>
        <Input
          id={`${idPrefix}arrival`}
          type="number"
          min={0}
          step={1}
          value={arrivalStr}
          onChange={(e) => setArrivalStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Departure */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}departure`} className="text-fs-label text-text-3">
          Departure (min)
        </Label>
        <Input
          id={`${idPrefix}departure`}
          type="number"
          min={0}
          step={1}
          value={departureStr}
          onChange={(e) => setDepartureStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Arrival SOC (optional) */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}arrival-soc`} className="text-fs-label text-text-3">
          Arrival SOC (%) - optional
        </Label>
        <Input
          id={`${idPrefix}arrival-soc`}
          type="number"
          min={0}
          max={100}
          step={1}
          value={arrivalSocStr}
          placeholder="-"
          onChange={(e) => setArrivalSocStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Target SOC (optional) */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}target-soc`} className="text-fs-label text-text-3">
          Target SOC (%) - optional
        </Label>
        <Input
          id={`${idPrefix}target-soc`}
          type="number"
          min={0}
          max={100}
          step={1}
          value={targetSocStr}
          placeholder="-"
          onChange={(e) => setTargetSocStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Target energy (read-only derived) */}
      {targetEnergyKwh !== null && (
        <div className="flex items-center justify-between px-0.5 text-fs-caption text-text-4">
          <span>Target energy</span>
          <span className="font-mono">{targetEnergyKwh.toFixed(1)} kWh</span>
        </div>
      )}

      {/* Per-VCN meter interval (optional override) */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${idPrefix}sample-interval`} className="text-fs-label text-text-3">
          Meter interval (s) - optional
        </Label>
        <Input
          id={`${idPrefix}sample-interval`}
          type="number"
          min={0.1}
          step={0.1}
          value={sampleIntervalStr}
          placeholder={globalSampleIntervalMs != null ? String(globalSampleIntervalMs / 1000) : "global"}
          onChange={(e) => setSampleIntervalStr(e.target.value)}
          className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
        />
      </div>

      {/* Validation error (T-15-08-01 mitigation surfaced inline) */}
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
