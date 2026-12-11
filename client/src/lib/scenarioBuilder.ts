// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Builder — pure function foundation for the visual scenario builder.
 * Provides typed builder state model, block manipulation, YAML import/export.
 */
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { detectBuilderMode, type BuilderMode } from "./builderMode.js";
import type { ScenarioBlock } from "./scenarioTypes.js";
import {
  SITE_LIMIT_ACTION,
  SITE_LIMIT_ROW_ID,
} from "./siteLimitConstants.js";
import { isValidNominalVoltage } from "@shared/voltage";
import { normalizeCbidOverrides } from "./cbidYamlSync.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Defined in scenarioTypes.ts to keep builderMode.ts off this module (F113). */
export type { ScenarioBlock };

export interface BuilderState {
  name: string;
  description: string;
  vcnCount: number;
  /** Millisecond offset of scenario start (0 = beginning) */
  startTime: number;
  /**
   * Authoring mode (Plan 15-07 / FLEET-01 / FLEET-02). 'fleet' is the v1.2
   * default for new scenarios; 'csms-injection' is the legacy v1.1 model
   * where the timeline carries explicit setpoint/envelope blocks.
   *
   * Serialized as the top-level `builder_mode` YAML key. When that key is
   * absent (v1.1-era scenarios), yamlToBuilderState derives it via
   * detectBuilderMode for FLEET-08 schema-stable backward compatibility.
   */
  mode: BuilderMode;
  blocks: ScenarioBlock[];
  /** D-08: adapter.options.csms_url — default "ws://localhost:9000" */
  csmsUrl: string;
  /** D-08: time.duration_ms — null = not set (runtime infers from timeline) */
  durationMs: number | null;
  /** D-08: model.seed — null = random per run */
  seed: number | null;
  /** D-08: model.sample_interval_ms — OCPP MeterValues cadence, default 1000 ms */
  sampleIntervalMs: number;
  /** model.physics_sample_interval_ms — physics model tick rate, default 50 ms, min 50 ms */
  physicsSampleIntervalMs: number;
  /** model.site_cap_kw — static fleet cap for scoring; null = not set.
   *  Ignored by scorer when site_limit_schedule blocks are present (schedule takes precedence). */
  siteCapKw: number | null;
  /** adapter.options.skipScpWait — skip 5s SetChargingProfile waiter after StartTransaction */
  skipScpWait: boolean;
  /** adapter.options.perVcnIdTag — use vcn.id as idTag instead of shared idTag */
  perVcnIdTag: boolean;
  /**
   * adapter.options.auth === "basic" — present HTTP Basic auth on the
   * WebSocket upgrade (adapters/ocpp16j/ocpp_messaging.ts). Required by some
   * real CSMS vendors; the mock CSMS doesn't check it. Only the mode
   * flag lives here — the password itself is looked up server-side from
   * vendor/private/ by charge box identity and never enters this state or
   * the saved YAML.
   */
  authBasic: boolean;
  /** model.nominal_voltage_v — site line voltage (Vrms). Required; null = not set (load-time error). */
  nominalVoltageV: number | null;
  /**
   * adapter.options.cbid_prefix — the charge box identity prefix. Each VCN
   * presents `${cbidPrefix}_000`, `_001`, … derived from its index, and that
   * string is both the WebSocket URL path and the BootNotification identity.
   *
   * Until v1.6 this was hardcoded to "VCN-BENCH" in builderStateToYaml and never
   * read back by yamlToBuilderState, so any prefix a user set was silently reset
   * on every save/reload. It must stay plumbed in BOTH directions.
   *
   * Per-VCN overrides of the derived identity live in the raw YAML under
   * `adapter.options.cbid_overrides` and are managed by cbidYamlSync.ts, not
   * here — same split as the EV-model picker, and for the same reason: writing
   * through BuilderState would lose them on round-trip.
   */
  cbidPrefix: string;
  /**
   * adapter.options.cbid_overrides — sparse per-VCN charge box identity
   * overrides, keyed `vcn_<index>` in the YAML but by plain index (`"0"`)
   * here, matching the `cbidYamlSync.CbidConfig.overrides` shape. Until this
   * field existed, these overrides only round-tripped for generator
   * scenarios (saved via raw YAML); a hand-built scenario silently dropped
   * them on Save because builderStateToYaml had no field to write them into.
   */
  cbidOverrides: Record<string, string>;
}

/** Fallback charge box identity prefix when a scenario does not name one. */
export const DEFAULT_CBID_PREFIX = "VCN-BENCH";

// ─── Default span duration constants ─────────────────────────────────────────

/** Minimum visual width for blocks that can't compute a span from context */
const MIN_BLOCK_WIDTH_MS = 5000;
/** Thin marker width for terminal events (session.stop) */
const MARKER_WIDTH_MS = 2000;

/**
 * Local mirror of ScenarioTimeline.tsx's MARKER_ACTIONS constant.
 * Lists actions that are rendered as thin marker lines by default (point-in-time
 * events) but MAY be authored as duration bars in fleet mode.
 *
 * D-04: This set is used in `builderStateToYaml` to decide whether to emit
 * `block_kind: duration` for a block — only blocks in this set can be authored
 * as fleet duration bars. Non-MARKER_ACTIONS blocks (setpoint, envelope) always
 * carry a meaningful duration via `duration_ms` alone and never need `block_kind`.
 *
 * Kept as a local constant to avoid a cross-module import cycle. The shared
 * vocabulary is small and stable; any additions here should also be reflected
 * in ScenarioTimeline.tsx.
 */
const MARKER_ACTIONS = new Set([
  "control.session.start",
  "control.session.stop",
  "program.enroll",
  "program.unenroll",
]);


// ─── Block manipulation (pure, immutable) ────────────────────────────────────

export function addBlock(
  state: BuilderState,
  template: Omit<ScenarioBlock, "id">,
  id: string = globalThis.crypto.randomUUID()
): BuilderState {
  // A target like "vcn_30" past the current cohort (TimelineToolbar's nextVcnId
  // deliberately picks one past the highest vcn_<N> already in use, to grow the
  // fleet by one) must grow vcnCount too, or the adapter never instantiates the
  // VCN this block targets and the new session silently never runs.
  const vcnMatch = /^vcn_(\d+)$/.exec(template.target);
  const vcnCount = vcnMatch
    ? Math.max(state.vcnCount, parseInt(vcnMatch[1], 10) + 1)
    : state.vcnCount;
  return {
    ...state,
    vcnCount,
    blocks: [...state.blocks, { ...template, id }],
  };
}

export function removeBlock(state: BuilderState, blockId: string): BuilderState {
  return {
    ...state,
    blocks: state.blocks.filter((b) => b.id !== blockId),
  };
}

export function moveBlock(
  state: BuilderState,
  blockId: string,
  newStart: number
): BuilderState {
  return {
    ...state,
    blocks: state.blocks.map((b) => {
      if (b.id !== blockId) return b;
      const duration = b.span.end - b.span.start;
      return { ...b, span: { start: newStart, end: newStart + duration } };
    }),
  };
}

export function resizeBlock(
  state: BuilderState,
  blockId: string,
  newSpan: { start: number; end: number }
): BuilderState {
  return {
    ...state,
    blocks: state.blocks.map((b) =>
      b.id === blockId ? { ...b, span: newSpan } : b
    ),
  };
}

export function updateBlock(
  state: BuilderState,
  blockId: string,
  partialParams: Record<string, unknown>
): BuilderState {
  return {
    ...state,
    blocks: state.blocks.map((b) => {
      if (b.id !== blockId) return b;
      const nextParams = { ...b.params, ...partialParams };
      return { ...b, params: nextParams, label: deriveLabel(b.action, nextParams, b.target) };
    }),
  };
}

// ─── YAML export ─────────────────────────────────────────────────────────────

export function builderStateToYaml(state: BuilderState): string {
  const sortedBlocks = [...state.blocks].sort(
    (a, b) => a.span.start - b.span.start
  );

  // Collect site_limit blocks → top-level site_limit_schedule (D-04 CONTEXT rule)
  // REVIEWS MED #6: use SITE_LIMIT_ACTION constant (no magic string)
  // Pitfall 5: site_limit blocks must NOT appear in the timeline array
  // Sort only — do NOT auto-prepend a synthetic offset_s:0 step here. The sidecar
  // handles a missing t=0 step by falling back to its SITE_POWER_LIMIT_KW default
  // (app.py:163–164). Auto-prepend was causing a phantom block at t=0 to appear
  // after save→reload because yamlToBuilderState reconstructs every schedule step
  // as a visual block. DemandEnvelopeChart.mergeSiteLimit still calls
  // normalizeSiteLimitSchedule for the chart overlay so the visual line reaches t=0.
  const siteLimitSchedule = sortedBlocks
    .filter((b) => b.action === SITE_LIMIT_ACTION)
    .map((b) => ({
      offset_s: Math.round(b.span.start / 1000),
      kw: (b.params.kw as number) ?? 0,
    }))
    .sort((a, b) => a.offset_s - b.offset_s);

  // Filter site_limit blocks out of the timeline array (Pitfall 5)
  const timeline = sortedBlocks
    .filter((b) => b.action !== SITE_LIMIT_ACTION)
    .map((b) => {
    // Emit canonical scenario YAML: offset_ms + action (matches scenario/validator.js
    // and scenario/examples/*.yaml). Keep the full "control.*" action names —
    // the validator rejects bare "session.start".
    //
    // We also emit `duration_ms` (the block's visual end - start). The runtime
    // ignores this field, but the builder reads it back on import so user
    // edits to setpoint/envelope end times survive a save/reload round-trip.
    // Without it, computeSmartSpans would recompute every duration from the
    // next event's offset and silently overwrite the user's resize.
    const event: Record<string, unknown> = {
      offset_ms: b.span.start,
      action: b.action,
      target: b.target,
    };
    // Only emit duration_ms for duration blocks. Marker blocks (session.start
    // and program.enroll without a fleet-authored span) must NOT emit
    // duration_ms — doing so makes yamlToBuilderState see _hasExplicitDuration=true
    // on reload, which promotes them from markers to row blocks (regression).
    if (b.blockKind !== 'marker') {
      event.duration_ms = Math.max(0, b.span.end - b.span.start);
    }
    // D-04: persist block_kind for fleet session blocks authored as duration bars.
    // Only emit for blocks in MARKER_ACTIONS (actions that would otherwise default
    // to the marker render path) — non-MARKER_ACTIONS blocks (setpoint, envelope)
    // always carry their duration via `duration_ms` and never need this field.
    // Pitfall 2: do NOT emit block_kind for non-MARKER_ACTIONS blocks even if they
    // carry blockKind='duration', to keep the YAML schema clean.
    if (b.blockKind === 'duration' && MARKER_ACTIONS.has(b.action)) {
      event.block_kind = 'duration';
    }
    const exportParams = paramsForExport(b.action, b.params);
    // Fleet session duration blocks need session_duration_ms in params so the
    // runtime's vcn.executeAction('control.session.start') → startSession() path
    // knows when to stop. Without it the VCN starts but never stops.
    const fleetSessionDurationMs =
      b.blockKind === 'duration' && b.action === 'control.session.start'
        ? Math.max(0, b.span.end - b.span.start)
        : null;
    const mergedParams = fleetSessionDurationMs != null
      ? { ...exportParams, session_duration_ms: fleetSessionDurationMs }
      : exportParams;
    if (Object.keys(mergedParams).length > 0) {
      event.params = mergedParams;
    }
    return event;
  });

  const scenario: Record<string, unknown> = {
    name: state.name,
    // Plan 15-07: persist the authoring mode at the document root so a
    // save/reload round-trip preserves the user's mode choice. The runtime
    // validator (scenario/validator.js) does not reject unknown top-level
    // keys, so this is a schema-stable addition (FLEET-08 / T-15-07-03).
    builder_mode: state.mode,
    version: "1.0",
    // Default to ocpp16j so saved scenarios actually emit MeterValues. The stub
    // adapter (the runtime default when no adapter block is present) does not
    // send OCPP traffic, so DB-saved scenarios would silently produce no telemetry.
    adapter: {
      type: "ocpp16j",
      options: {
        // v1.6: was the literal "VCN-BENCH". Now comes from state, and
        // yamlToBuilderState reads it back, so a user-set prefix survives a save.
        cbid_prefix: state.cbidPrefix || DEFAULT_CBID_PREFIX,
        csms_url: state.csmsUrl,
        meter_values_interval_s: 2,
        ...(state.skipScpWait ? { skipScpWait: true } : {}),
        ...(state.perVcnIdTag ? { perVcnIdTag: true } : {}),
        ...(state.authBasic ? { auth: "basic" } : {}),
        ...(Object.keys(state.cbidOverrides).length > 0
          ? {
              cbid_overrides: Object.fromEntries(
                Object.entries(state.cbidOverrides).map(([index, identity]) => [
                  `vcn_${index}`,
                  identity,
                ]),
              ),
            }
          : {}),
      },
    },
    vcn_cohort: {
      count: state.vcnCount,
      config: {},
    },
    ...(state.durationMs != null ? { time: { duration_ms: state.durationMs } } : {}),
    ...(state.seed != null || state.sampleIntervalMs !== 1000 || state.physicsSampleIntervalMs !== 50 || state.siteCapKw != null || state.nominalVoltageV != null
      ? {
          model: {
            ...(state.seed != null ? { seed: state.seed } : {}),
            ...(state.sampleIntervalMs !== 1000 ? { sample_interval_ms: state.sampleIntervalMs } : {}),
            ...(state.physicsSampleIntervalMs !== 50 ? { physics_sample_interval_ms: state.physicsSampleIntervalMs } : {}),
            ...(state.siteCapKw != null ? { site_cap_kw: state.siteCapKw } : {}),
            ...(state.nominalVoltageV != null ? { nominal_voltage_v: state.nominalVoltageV } : {}),
          },
        }
      : {}),
    timeline,
    // D-04/REVIEWS MED #6: top-level site_limit_schedule (sorted, auto-first-step enforced)
    // Only emitted when schedule is non-empty; omitted entirely for no-schedule runs (SC4)
    ...(siteLimitSchedule.length > 0 ? { site_limit_schedule: siteLimitSchedule } : {}),
  };

  if (state.description) {
    scenario.description = state.description;
  }

  return yamlStringify(scenario);
}

/**
 * Translate builder-internal param keys to the keys the legacy runtime reads.
 * Builder uses `kw` for setpoints; vcn_runtime/vcn.js reads `setpoint_kw`.
 */
function paramsForExport(
  action: string,
  params: Record<string, unknown>
): Record<string, unknown> {
  if (action === "control.setpoint" && params.kw != null && params.setpoint_kw == null) {
    const { kw, ...rest } = params;
    return { ...rest, setpoint_kw: kw };
  }
  return params;
}

// ─── YAML import ─────────────────────────────────────────────────────────────

function deriveRowId(target: string): string {
  return target ?? "all";
}

/** Default duration when adding a new block from the toolbar (no timeline context). */
function defaultDuration(action: string): number {
  if (action === "control.session.stop") return MARKER_WIDTH_MS;
  return MIN_BLOCK_WIDTH_MS;
}

/**
 * Compute smart spans for imported blocks based on timeline context.
 *
 * Tags every block with a `blockKind` discriminator:
 * - 'marker': thin terminal event clamped to MARKER_WIDTH_MS
 *   (session.stop, program.unenroll always; session.start / program.enroll only
 *   when no user-meaningful explicit duration was authored)
 * - 'duration': block whose span is user-meaningful and preserved as-authored
 *   (setpoint, envelope, AND fleet-mode session.start with explicit
 *   duration_ms > MARKER_WIDTH_MS)
 *
 * The fleet-mode rule (FLEET-03 gate): a `control.session.start` block that
 * carries `_hasExplicitDuration === true` AND whose span exceeds MARKER_WIDTH_MS
 * is the signature of a fleet-authored session block (arrival → departure), so
 * we must preserve its span — otherwise the next save/reload silently clamps
 * 4-hour charging sessions to 2 seconds.
 */
export function computeSmartSpans(
  blocks: Array<ScenarioBlock & { _hasExplicitDuration?: boolean; blockKind?: 'marker' | 'duration' }>,
): Array<ScenarioBlock & { _hasExplicitDuration?: boolean; blockKind?: 'marker' | 'duration' }> {
  return blocks.map((block, i) => {
    // D-05: if blockKind was restored from YAML (block_kind field), honor it directly.
    // Pitfall 3: do NOT re-derive from _hasExplicitDuration — the YAML-sourced value
    // is authoritative and must be preserved as-is through computeSmartSpans.
    if (block.blockKind === 'duration') return block;

    const { action, target } = block;
    const span = block.span;
    const duration = span.end - span.start;

    // session.stop / program.unenroll: always thin markers (no meaningful duration on their own)
    if (action === "control.session.stop" || action === "program.unenroll") {
      return {
        ...block,
        blockKind: 'marker',
        span: { start: span.start, end: span.start + MARKER_WIDTH_MS },
      };
    }

    // session.start / program.enroll: duration bar only for per-VCN blocks (target=vcn_N).
    // "all"-target blocks are CSMS Injection markers regardless of duration_ms.
    if (action === "control.session.start" || action === "program.enroll") {
      const isPerVcn = target !== "all";
      const isFleetDuration =
        isPerVcn && block._hasExplicitDuration === true && duration > MARKER_WIDTH_MS;
      if (isFleetDuration) {
        return { ...block, blockKind: 'duration' };
      }
      return {
        ...block,
        blockKind: 'marker',
        span: { start: span.start, end: span.start + MARKER_WIDTH_MS },
      };
    }

    // Explicit user-edited duration on setpoint/envelope/anything else: honor it as 'duration'
    if (block._hasExplicitDuration) {
      return { ...block, blockKind: 'duration' };
    }

    // Find the next relevant event on the same target (or "all")
    const sameTargetAfter = blocks.filter((b, j) =>
      j > i &&
      b.span.start > span.start &&
      (b.target === target || b.target === "all" || target === "all")
    );

    if (action === "control.setpoint" || action === "control.envelope") {
      // Extend to next setpoint, envelope, or session.stop
      const next = sameTargetAfter.find((b) =>
        b.action === "control.setpoint" ||
        b.action === "control.envelope" ||
        b.action === "control.session.stop"
      );
      if (next) {
        return {
          ...block,
          blockKind: 'duration',
          span: { start: span.start, end: next.span.start },
        };
      }
      // No following event → fall through to MIN_BLOCK_WIDTH_MS fallback below
    }

    // Fallback: keep default width, but ensure at least MIN_BLOCK_WIDTH_MS
    if (duration < MIN_BLOCK_WIDTH_MS) {
      return {
        ...block,
        blockKind: 'duration',
        span: { start: span.start, end: span.start + MIN_BLOCK_WIDTH_MS },
      };
    }
    return { ...block, blockKind: 'duration' };
  });
}

function deriveLabel(action: string, params?: Record<string, unknown>, target?: string): string {
  if (action === "control.session.start") return target && target !== "all" ? target : "Session Start";
  if (action === "control.session.stop") return "Session Stop";
  if (action === "control.setpoint") {
    const kw = params?.kw ?? params?.setpoint_kw;
    return kw != null ? `Setpoint ${kw}kW` : "Setpoint";
  }
  if (action === "control.envelope") return "Envelope";
  if (action === "program.enroll") return "Enroll";
  if (action === "program.unenroll") return "Unenroll";
  // REVIEWS MED #6: use SITE_LIMIT_ACTION constant (no magic string literal)
  if (action === SITE_LIMIT_ACTION) {
    return params?.kw != null ? `${params.kw} kW` : "Site Limit";
  }
  return action;
}

function normalizeParams(action: string, raw: Record<string, unknown> = {}): Record<string, unknown> {
  // Strip runtime-only fields that must not pollute builder state
   
  const { session_duration_ms: _sdms, ...rawStripped } = raw;
  raw = rawStripped;
  // Normalize setpoint_kw → kw for builder consistency
  if (action === "control.setpoint" && raw.setpoint_kw != null && raw.kw == null) {
    const { setpoint_kw, ...rest } = raw;
    return { ...rest, kw: setpoint_kw };
  }
  return raw;
}

export function yamlToBuilderState(yamlText: string): BuilderState {
  const parsed: unknown = yamlParse(yamlText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid scenario: expected a YAML object with scenario fields, not plain text or a list.");
  }
  const raw = parsed as Record<string, unknown>;

  // Note: generator expansion requires Node fs (ev_models.js) and cannot run
  // in the browser. Templates with generators are expanded server-side before
  // reaching the builder. Client-side import uses the raw timeline directly.
  const expanded = raw;

  const timeline = Array.isArray(expanded.timeline) ? expanded.timeline : [];
  const vcnCohort = (expanded.vcn_cohort as Record<string, unknown> | undefined) ?? {};
  const vcnCount = typeof vcnCohort.count === "number" ? vcnCohort.count : 1;

  // D-08: parse new properties panel fields (T-29-02-01 — typed guards)
  const adapterRaw = expanded.adapter;
  const adapterOptions =
    adapterRaw != null && typeof adapterRaw === "object" && !Array.isArray(adapterRaw)
      ? ((adapterRaw as Record<string, unknown>).options as Record<string, unknown> | undefined) ?? {}
      : {};
  const csmsUrl =
    typeof adapterOptions.csms_url === "string"
      ? adapterOptions.csms_url
      : (() => {
          if (adapterOptions.csms_url !== undefined) {
            console.warn("[yamlToBuilderState] csms_url is not a string — using default");
          }
          return "ws://localhost:9000";
        })();
  const skipScpWait = adapterOptions.skipScpWait === true;
  const perVcnIdTag = adapterOptions.perVcnIdTag === true;
  const authBasic = adapterOptions.auth === "basic";
  // v1.6: previously not read at all, so builderStateToYaml's hardcoded
  // "VCN-BENCH" clobbered whatever the scenario declared on every round-trip.
  const cbidPrefix =
    typeof adapterOptions.cbid_prefix === "string" && adapterOptions.cbid_prefix.length > 0
      ? adapterOptions.cbid_prefix
      : DEFAULT_CBID_PREFIX;
  // Until this was plumbed into BuilderState, per-VCN identity overrides only
  // survived a save for generator scenarios (synced into raw YAML); a
  // hand-built scenario's overrides were parsed here and then silently
  // dropped because there was no BuilderState field for builderStateToYaml
  // to re-emit them from.
  const cbidOverrides = normalizeCbidOverrides(adapterOptions.cbid_overrides);

  const timeBlock = (expanded.time as Record<string, unknown>) ?? {};
  // Pitfall 6: duration_ms=0 is invalid/not-set — store as null, not 0
  const durationMs =
    typeof timeBlock.duration_ms === "number" && timeBlock.duration_ms > 0
      ? timeBlock.duration_ms
      : null;

  const modelBlock = (expanded.model as Record<string, unknown>) ?? {};
  const seed = typeof modelBlock.seed === "number" ? modelBlock.seed : null;
  const sampleIntervalMs =
    typeof modelBlock.sample_interval_ms === "number" && modelBlock.sample_interval_ms > 0
      ? modelBlock.sample_interval_ms
      : 1000;
  const physicsSampleIntervalMs =
    typeof modelBlock.physics_sample_interval_ms === "number" && modelBlock.physics_sample_interval_ms >= 50
      ? modelBlock.physics_sample_interval_ms
      : 50;
  const siteCapKw =
    typeof modelBlock.site_cap_kw === "number" && modelBlock.site_cap_kw > 0
      ? modelBlock.site_cap_kw
      : null;

  const nominalVoltageV = isValidNominalVoltage(modelBlock.nominal_voltage_v)
    ? modelBlock.nominal_voltage_v
    : null;

  const blocks: ScenarioBlock[] = timeline.map((event: Record<string, unknown>) => {
    // Accept both formats: action/offset_ms (builder) and type/at_ms (scenario YAML)
    const rawAction = String(event.action ?? event.type ?? "");
    // Normalize "session.start" → "control.session.start", "session.stop" → "control.session.stop"
    // Keep "control.setpoint" as-is; prefix bare "session.*" with "control."
    const action = rawAction.startsWith("session.")
      ? `control.${rawAction}`
      : rawAction.startsWith("control.") ? rawAction : rawAction;
    const target = String(event.target ?? "all");
    const offsetMs = typeof event.offset_ms === "number"
      ? event.offset_ms
      : typeof event.at_ms === "number" ? event.at_ms : 0;
    const rawParams = (event.params as Record<string, unknown>) ?? {};
    const params = normalizeParams(action, rawParams);



    // Preserve user-edited duration on round-trip. If the YAML carries an
    // explicit duration_ms (written by builderStateToYaml), honor it; the
    // computeSmartSpans fallback below only runs for blocks that lack one.
    const explicitDuration =
      typeof event.duration_ms === "number" && event.duration_ms > 0
        ? event.duration_ms
        : null;

    // D-05: if block_kind was written by builderStateToYaml, restore it directly
    // so computeSmartSpans honors the YAML-sourced value without re-deriving from
    // _hasExplicitDuration. Narrows to the string literal 'duration' — any other
    // value (T-26-02-01 tamper mitigation) is silently dropped.
    // D-06: missing block_kind falls back to _hasExplicitDuration derivation
    // in computeSmartSpans — backward-compatible with YAML authored before Phase 26.
    const persistedBlockKind: 'duration' | undefined =
      event.block_kind === 'duration' ? 'duration' : undefined;

    return {
      id: globalThis.crypto.randomUUID(),
      action,
      target,
      rowId: deriveRowId(target),
      span: {
        start: offsetMs,
        end: offsetMs + (explicitDuration ?? defaultDuration(action)),
      },
      params,
      label: deriveLabel(action, params, target),
      ...(persistedBlockKind ? { blockKind: persistedBlockKind } : {}),
      _hasExplicitDuration: explicitDuration != null,
    } as ScenarioBlock & { _hasExplicitDuration: boolean };
  });

  // Compute smart spans for every block. computeSmartSpans now tags each
  // block with a blockKind discriminator and preserves spans for blocks that
  // carry an explicit duration_ms (including fleet-mode session.start blocks
  // with arrival → departure durations) — see FLEET-03.
  const smartBlocks = computeSmartSpans(
    blocks as Array<ScenarioBlock & { _hasExplicitDuration?: boolean; blockKind?: 'marker' | 'duration' }>,
  ).map((b) => {
    const { _hasExplicitDuration, ...rest } = b as ScenarioBlock & {
      _hasExplicitDuration?: boolean;
    };
    void _hasExplicitDuration;
    // `rest` already contains blockKind from computeSmartSpans — keep it on the public block
    return rest as ScenarioBlock;
  });

  // Restore site_limit_schedule as duration blocks on the SITE_LIMIT_ROW_ID row.
  // REVIEWS MED #6: use SITE_LIMIT_ACTION / SITE_LIMIT_ROW_ID constants (no magic strings)
  // D-05 CONTEXT rule: these blocks carry blockKind='duration' always.
  const siteLimitScheduleRaw = Array.isArray(expanded.site_limit_schedule)
    ? (expanded.site_limit_schedule as Array<{ offset_s: number; kw: number }>)
    : [];

  for (let i = 0; i < siteLimitScheduleRaw.length; i++) {
    const step = siteLimitScheduleRaw[i];
    const nextStep = siteLimitScheduleRaw[i + 1];
    const startMs = step.offset_s * 1000;
    const endMs = nextStep
      ? nextStep.offset_s * 1000
      : durationMs != null
        ? durationMs
        : startMs + 300_000; // fallback: +5min when no run duration known
    smartBlocks.push({
      id: globalThis.crypto.randomUUID(),
      action: SITE_LIMIT_ACTION,
      target: SITE_LIMIT_ROW_ID,
      rowId: SITE_LIMIT_ROW_ID,
      span: { start: startMs, end: endMs },
      params: { kw: step.kw },
      label: `${step.kw} kW`,
      blockKind: "duration",
    });
  }

  // Plan 15-07 / T-15-07-01: builder_mode comes from untrusted YAML, so we
  // enum-check it against the BuilderMode union and fall back to
  // detectBuilderMode(blocks) for anything else (missing key, wrong type,
  // unrecognized string). This also implements the FLEET-08 contract:
  // v1.1-era scenarios (no builder_mode key) auto-detect from their
  // timeline shape so they open in the right authoring surface.
  const rawMode = expanded.builder_mode;
  const mode: BuilderMode =
    typeof rawMode === "string" && (rawMode === "fleet" || rawMode === "csms-injection")
      ? rawMode
      : detectBuilderMode(smartBlocks);

  return {
    name: typeof expanded.name === "string" ? expanded.name : "Untitled Scenario",
    description: typeof expanded.description === "string" ? expanded.description : "",
    vcnCount,
    startTime: 0,
    mode,
    blocks: smartBlocks,
    csmsUrl,
    durationMs,
    seed,
    sampleIntervalMs,
    physicsSampleIntervalMs,
    siteCapKw,
    skipScpWait,
    perVcnIdTag,
    authBasic,
    nominalVoltageV,
    cbidPrefix,
    cbidOverrides,
  };
}
