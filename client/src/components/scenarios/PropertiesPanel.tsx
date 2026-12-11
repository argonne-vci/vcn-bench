// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * PropertiesPanel — Plan 29-03 / SCN-03, restyled in Plan 51-06 / Task 2 as
 * the Fleet tab body inside BuilderTabs (D-03). The form always renders —
 * the old collapsible toggle is gone, since BuilderTabs now owns visibility.
 * Only rendered for visual-builder scenarios (D-08 guard in builder.tsx).
 *
 * Review finding 51-06 HIGH: every one of the 10 fields below is
 * programmatically named via a real label element associated to the
 * matching control's id — PROPERTIES_FIELDS is the single list both the
 * labels and the Fleet tab's derived count (builder.tsx) read from.
 */
import React, { useMemo } from "react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { BuilderState, ScenarioBlock } from "@/lib/scenarioBuilder.js";
import type { ValidationError } from "@/lib/scenarioValidation.js";
import type { SetStateOptions } from "@/hooks/useBuilderHistory.js";
import { SITE_LIMIT_ACTION } from "@/lib/siteLimitConstants.js";
import { NOMINAL_VOLTAGES } from "@shared/voltage";
import { useViewportWidth, PHONE_BELOW, TABLET_BELOW } from "@/hooks/useViewportWidth";

/** Longest block end in seconds, rounded up to nearest second. 0 if no blocks. */
function longestBlockEndS(blocks: ScenarioBlock[]): number {
  const maxMs = blocks.reduce((m, b) => Math.max(m, b.span.end), 0);
  return Math.ceil(maxMs / 1000);
}

// ─── Field registry (review finding 51-06 HIGH, LOW) ──────────────────────────
// Single source for every field's id + label, in the reference's order. Both
// the labels below and builder.tsx's `${PROPERTIES_FIELDS.length} settings`
// tab count read from this list so they can never drift apart.

export const PROPERTIES_FIELDS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "prop-vcn-count", label: "VCN count" },
  { id: "prop-nominal-voltage", label: "Nominal voltage" },
  { id: "prop-duration", label: "Duration (s)" },
  { id: "prop-site-limit", label: "Site Limit (kW)" },
  { id: "prop-meter-interval", label: "Meter interval (s)" },
  { id: "prop-physics-sample", label: "Physics sample (ms)" },
  { id: "prop-seed", label: "Seed" },
  { id: "prop-csms-url", label: "CSMS URL" },
  { id: "prop-skip-scp-wait", label: "Skip SCP wait" },
  { id: "prop-per-vcn-idtag", label: "Per-VCN idTag" },
];

const FIELD_ID: Record<string, string> = Object.fromEntries(
  PROPERTIES_FIELDS.map((f) => [f.label, f.id]),
);

/** Looks up a field's id by its stable key (the field's reference label). */
function fid(label: string): string {
  const id = FIELD_ID[label];
  if (!id) throw new Error(`PropertiesPanel: no PROPERTIES_FIELDS entry for "${label}"`);
  return id;
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface PropertiesPanelProps {
  state: BuilderState;
  /**
   * F024: `opts.coalesceKey` collapses a run of per-keystroke updates into one
   * undo entry. Every free-text and number field below passes one, or typing a
   * 21-char CSMS URL alone fills the 20-deep history stack.
   */
  onStateChange: (next: BuilderState, opts?: SetStateOptions) => void;
  /** Ends the coalesced run. Wired to onBlur of every coalescing field. */
  onEndCoalesce: () => void;
  errors: ValidationError[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Filter errors whose message contains the given keyword (case-insensitive). */
function fieldErrors(errors: ValidationError[], keyword: string): ValidationError[] {
  const kw = keyword.toLowerCase();
  return errors.filter((e) => e.message.toLowerCase().includes(kw));
}

function FieldError({ errors, keyword }: { errors: ValidationError[]; keyword: string }) {
  const matches = fieldErrors(errors, keyword);
  if (matches.length === 0) return null;
  return (
    <>
      {matches.map((e, i) => (
        <p key={i} className="text-fs-caption text-status-fail-text" role="alert">
          {e.message}
        </p>
      ))}
    </>
  );
}

const LABEL_CLASS = "text-fs-label text-text-3";
const CONTROL_CLASS = "h-10 w-full rounded-control border-line-2 bg-surface-1 text-fs-label tabular-nums";
const HELP_CLASS = "text-fs-caption leading-[1.4] text-text-4";

function Field({
  label,
  help,
  children,
  gridColumn,
}: {
  label: string;
  help: string;
  children: React.ReactNode;
  gridColumn?: string;
}) {
  const id = fid(label);
  return (
    <div className="flex flex-col gap-1.5" style={gridColumn ? { gridColumn } : undefined}>
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      {children}
      <p className={HELP_CLASS}>{help}</p>
    </div>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export function PropertiesPanel({ state, onStateChange, onEndCoalesce, errors }: PropertiesPanelProps) {
  const autoEndS = useMemo(() => longestBlockEndS(state.blocks), [state.blocks]);
  const hasSiteLimit = useMemo(
    () => state.blocks.some((b) => b.action === SITE_LIMIT_ACTION),
    [state.blocks],
  );

  const vw = useViewportWidth();
  const isPhone = vw < PHONE_BELOW;
  const gridTemplateColumns =
    vw < PHONE_BELOW ? "minmax(0,1fr)" : vw < TABLET_BELOW ? "repeat(2,minmax(0,1fr))" : "repeat(4,minmax(0,1fr))";

  return (
    <div className="grid max-w-[1200px] gap-6" style={{ gridTemplateColumns }}>
      {/* VCN count */}
      <Field label="VCN count" help="Number of simulated chargers.">
        <Input
          id={fid("VCN count")}
          type="number"
          min={1}
          max={2000}
          step={1}
          className={`${CONTROL_CLASS} font-mono`}
          value={state.vcnCount}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (Number.isInteger(parsed) && Number.isFinite(parsed)) {
              onStateChange({ ...state, vcnCount: parsed }, { coalesceKey: "vcnCount" });
            }
          }}
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="vcn count" />
      </Field>

      {/* Nominal voltage */}
      <Field
        label="Nominal voltage"
        help="Site line voltage (Vrms). US EVSE nominals: 120 V (L1), 208 V (L2 split-phase commercial), 240 V (L2 residential), 277 V (L2 commercial), 480 V (three-phase commercial). Required; it affects A↔kW conversion."
      >
        <Select
          value={state.nominalVoltageV != null ? String(state.nominalVoltageV) : ""}
          onValueChange={(v) => onStateChange({ ...state, nominalVoltageV: Number(v) })}
        >
          <SelectTrigger id={fid("Nominal voltage")} className={`${CONTROL_CLASS} font-mono`}>
            <SelectValue placeholder="— V" />
          </SelectTrigger>
          <SelectContent>
            {/* Rendered from @shared/voltage so the picker can never offer
                a voltage the server rejects, or omit one it accepts (F133). */}
            {NOMINAL_VOLTAGES.map((v) => (
              <SelectItem key={v} value={String(v)}>{v} V</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldError errors={errors} keyword="voltage" />
      </Field>

      {/* Duration */}
      <Field label="Duration (s)" help="The run stops here, even if sessions are still active.">
        <Input
          id={fid("Duration (s)")}
          type="number"
          min={1}
          step={1}
          className={`${CONTROL_CLASS} font-mono`}
          value={state.durationMs != null ? state.durationMs / 1000 : ""}
          placeholder={autoEndS > 0 ? String(autoEndS) : "auto"}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === "") {
              onStateChange({ ...state, durationMs: null }, { coalesceKey: "durationMs" });
            } else {
              const parsed = parseFloat(raw);
              if (Number.isFinite(parsed) && parsed > 0) {
                onStateChange({ ...state, durationMs: Math.round(parsed * 1000) }, { coalesceKey: "durationMs" });
              } else if (Number.isFinite(parsed) && parsed <= 0) {
                onStateChange({ ...state, durationMs: null }, { coalesceKey: "durationMs" });
              }
            }
          }}
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="duration" />
      </Field>

      {/* Site Limit */}
      <Field
        label="Site Limit (kW)"
        help="A fixed limit for the whole run, on top of any scheduled site limit."
      >
        {hasSiteLimit ? (
          <input
            id={fid("Site Limit (kW)")}
            readOnly
            value="From schedule"
            className={`${CONTROL_CLASS} px-3 text-text-3`}
          />
        ) : (
          <Input
            id={fid("Site Limit (kW)")}
            type="number"
            min={1}
            step={1}
            className={`${CONTROL_CLASS} font-mono`}
            value={state.siteCapKw ?? ""}
            placeholder="none"
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === "") {
                onStateChange({ ...state, siteCapKw: null }, { coalesceKey: "siteCapKw" });
              } else {
                const parsed = parseFloat(raw);
                if (Number.isFinite(parsed) && parsed > 0) {
                  onStateChange({ ...state, siteCapKw: parsed }, { coalesceKey: "siteCapKw" });
                }
              }
            }}
            onBlur={onEndCoalesce}
          />
        )}
        <FieldError errors={errors} keyword="site limit" />
      </Field>

      {/* Meter interval */}
      <Field
        label="Meter interval (s)"
        help="How often OCPP MeterValues messages are sent to the CSMS. Larger values reduce network traffic and telemetry file size."
      >
        <Input
          id={fid("Meter interval (s)")}
          type="number"
          min={0.05}
          max={300}
          step={0.5}
          className={`${CONTROL_CLASS} font-mono`}
          value={state.sampleIntervalMs / 1000}
          onChange={(e) => {
            const parsed = parseFloat(e.target.value);
            if (Number.isFinite(parsed) && parsed > 0) {
              onStateChange({ ...state, sampleIntervalMs: Math.round(parsed * 1000) }, { coalesceKey: "sampleIntervalMs" });
            }
          }}
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="meter interval" />
      </Field>

      {/* Physics sample interval */}
      <Field
        label="Physics sample (ms)"
        help="How often the physics model ticks internally. Controls chart resolution and telemetry file size. Minimum 50 ms. Increase for long runs to reduce file size."
      >
        <Input
          id={fid("Physics sample (ms)")}
          type="number"
          min={50}
          step={50}
          className={`${CONTROL_CLASS} font-mono`}
          value={state.physicsSampleIntervalMs}
          onChange={(e) => {
            const parsed = parseInt(e.target.value, 10);
            if (Number.isInteger(parsed) && parsed >= 50) {
              onStateChange({ ...state, physicsSampleIntervalMs: parsed }, { coalesceKey: "physicsSampleIntervalMs" });
            }
          }}
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="physics sample" />
      </Field>

      {/* Seed */}
      <Field label="Seed" help="Fix it to make arrival jitter repeatable.">
        <Input
          id={fid("Seed")}
          type="number"
          step={1}
          className={`${CONTROL_CLASS} font-mono`}
          value={state.seed ?? ""}
          placeholder="random"
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === "" || raw === null) {
              onStateChange({ ...state, seed: null }, { coalesceKey: "seed" });
            } else {
              const parsed = parseInt(raw, 10);
              if (Number.isFinite(parsed)) {
                onStateChange({ ...state, seed: parsed }, { coalesceKey: "seed" });
              }
            }
          }}
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="seed" />
      </Field>

      {/* CSMS URL — spans 2 columns on tablet/desktop (never on phone, 1 col total) */}
      <Field
        label="CSMS URL"
        help="WebSocket endpoint each VCN connects to."
        gridColumn={isPhone ? undefined : "span 2"}
      >
        <Input
          id={fid("CSMS URL")}
          type="text"
          className={`${CONTROL_CLASS} font-mono`}
          value={state.csmsUrl}
          onChange={(e) => {
            onStateChange({ ...state, csmsUrl: e.target.value }, { coalesceKey: "csmsUrl" });
          }}
          placeholder="ws://localhost:9000"
          onBlur={onEndCoalesce}
        />
        <FieldError errors={errors} keyword="csms url" />
      </Field>

      {/* Skip SCP wait */}
      <Field
        label="Skip SCP wait"
        help="Skip the 5-second SetChargingProfile waiter after StartTransaction. Enable when your CSMS doesn't send SCP automatically, or to speed up sequential session starts on CitrineOS."
      >
        <div className="flex h-10 items-center gap-2.5">
          <Switch
            id={fid("Skip SCP wait")}
            checked={state.skipScpWait}
            onCheckedChange={(checked) => onStateChange({ ...state, skipScpWait: checked })}
          />
          <span className={LABEL_CLASS}>{state.skipScpWait ? "On" : "Off"}</span>
        </div>
      </Field>

      {/* Per-VCN idTag */}
      <Field
        label="Per-VCN idTag"
        help="Use each VCN's ID as its idTag instead of the shared VCN-BENCH_TAG_001. Required for CitrineOS to avoid the concurrentTransaction bug when running many sessions simultaneously."
      >
        <div className="flex h-10 items-center gap-2.5">
          <Switch
            id={fid("Per-VCN idTag")}
            checked={state.perVcnIdTag}
            onCheckedChange={(checked) => onStateChange({ ...state, perVcnIdTag: checked })}
          />
          <span className={LABEL_CLASS}>{state.perVcnIdTag ? "On" : "Off"}</span>
        </div>
      </Field>
    </div>
  );
}
