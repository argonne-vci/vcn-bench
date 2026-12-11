// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ScenarioBuilder — full visual scenario editor.
 * Integrates: timeline editor, toolbar, physics preview, YAML import/export,
 * disaggregation panel, save-to-DB, and run-from-builder modal.
 */
import React, { useMemo, useState } from "react";
import { useParams, Link, useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { MissingValue } from "@/components/missing-value";
import { formatDuration } from "@/lib/format";
import { splitDurationParts } from "@/lib/run-verdict";
import { summarizeBuilderKpis } from "@/lib/builder-summary";
import { formatScenarioClock } from "@/lib/builder-time";
import { cn } from "@/lib/utils";

// Builder state + helpers
import {
  yamlToBuilderState,
  builderStateToYaml,
  addBlock,
  updateBlock,
  resizeBlock,
  removeBlock,
  DEFAULT_CBID_PREFIX,
  type BuilderState,
  type ScenarioBlock,
} from "@/lib/scenarioBuilder";

// Validation
import { validateBuilderState } from "@/lib/scenarioValidation";

// Hooks
import { useBuilderHistory, type SetStateOptions } from "@/hooks/useBuilderHistory";
import { usePhysicsPreview } from "@/components/scenarios/preview/usePhysicsPreview";
import { useViewportWidth, PHONE_BELOW } from "@/hooks/useViewportWidth";

// Timeline components
import { ScenarioTimeline } from "@/components/scenarios/timeline/ScenarioTimeline";
import { TimelineToolbar, BuilderHeaderActions } from "@/components/scenarios/timeline/TimelineToolbar";
// Plan 51-08 / D-03: selection-driven Inspector panel (replaces the
// anchored BlockPopover/duration-editor popovers for the edit flow).
import { Inspector } from "@/components/scenarios/timeline/Inspector";

// Preview chart
import { PhysicsPreviewChart } from "@/components/scenarios/preview/PhysicsPreviewChart";
// Plan 15-09 / ENV-04: Fleet-mode preview replaces PhysicsPreviewChart.
import { DemandEnvelopeChart, buildPreviewSeries } from "@/components/scenarios/preview/DemandEnvelopeChart";
import { useDemandEnvelope } from "@/components/scenarios/preview/useDemandEnvelope";
// Plan 51-08 / D-02: toggleable, read-only Script panel — shares the hover/
// pin/focus state with ScenarioTimeline and DemandEnvelopeChart.
import { ScriptPanel } from "@/components/scenarios/timeline/ScriptPanel";

// Dialogs
import {
  YamlImportDialog,
  YamlExportDialog,
} from "@/components/scenarios/YamlImportExportDialog";
import { RunFromBuilderModal, type RunDefaults } from "@/components/scenarios/RunFromBuilderModal";

// Disaggregation
import { DisaggregationPanel } from "@/components/scenarios/disaggregation/DisaggregationPanel";

// Template start screen
import TemplateStartScreen from "@/components/scenarios/TemplateStartScreen";

// Per-VCN max-power derivation (Plan 15-04 — HARD-06 / HARD-07)
import { computeMaxPowerKwPerVcn } from "@/lib/maxPower";
import { makeDefaultEvModelConfig, type EvModelConfig, type ModelEntry } from "@/lib/evModels";

// Fleet EV model picker (Plan 15-08 / FLEET-05)
import { FleetEvModelPicker } from "@/components/scenarios/timeline/FleetEvModelPicker";
import { FleetCbidPicker } from "@/components/scenarios/timeline/FleetCbidPicker";
import {
  readCohortIdentityFromYaml,
  syncCbidConfigToYaml,
} from "@/lib/cbidYamlSync";

// Plan 22-01 / D-01 / D-05: one-way YAML sync helper
import { syncEvModelConfigToYaml } from "@/lib/evModelYamlSync";

// Plan 29-03 / SCN-03: Properties panel
import { PropertiesPanel, PROPERTIES_FIELDS } from "@/components/scenarios/PropertiesPanel";
import type { ValidationError } from "@/lib/scenarioValidation";

// Plan 29-03 / SCN-04: YAML viewer panel (lazy CodeMirror 6)
import { YamlViewerPanel } from "@/components/scenarios/YamlViewerPanel";

// Plan 51-06 / D-03: persistent bottom-tab container (Fleet / EV models /
// Identities / YAML) replacing the separately-toggled panel layout.
import { BuilderTabs, type BuilderTabDef } from "@/components/scenarios/BuilderTabs";

// ─── Types ────────────────────────────────────────────────────────────────────

// Plan 51-08 Task 3: the grid's side columns (Script / Inspector) stack below
// the timeline+chart column instead of sitting beside it below this width
// (UI-SPEC Responsive Breakpoint Contract). Named so the 1100 literal isn't
// duplicated/drifted between the two grid-column branches.
const SIDE_PANELS_STACK_BELOW = 1100;

interface ScenarioResponse {
  id: string;
  name: string;
  description: string | null;
  yamlContent: string;
  tags: string[] | null;
  isTemplate: boolean;
  orgId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  runDefaults?: RunDefaults | null;
}

// ─── Mode-gated physics preview subcomponent (Plan 15-09) ───────────────────
// Extracted into its own component so React unmounts it (and therefore tears
// down the usePhysicsPreview useQuery) whenever the user switches into Fleet
// mode. Inlining the hook in the parent would keep it active across both
// modes and silently fire /api/preview for large fleets.

interface PhysicsPreviewSectionProps {
  state: BuilderState;
  evModelConfig: EvModelConfig | null;
  timeRangeMs: { start: number; end: number };
  /** Plan 51-08 Task 3: forwarded to PhysicsPreviewChart so its Y-axis label
   * column tracks the same 190/112px responsive width as the timeline and
   * DemandEnvelopeChart. */
  labelWidth: number;
}

function PhysicsPreviewSection({
  state,
  evModelConfig,
  timeRangeMs,
  labelWidth,
}: PhysicsPreviewSectionProps) {
  const { points, isLoading, error } = usePhysicsPreview(state, evModelConfig);
  const previewErrorObj =
    error instanceof Error ? error : error ? new Error(String(error)) : null;
  return (
    <PhysicsPreviewChart
      points={points}
      isLoading={isLoading}
      error={previewErrorObj}
      timeRangeMs={timeRangeMs}
      labelWidth={labelWidth}
    />
  );
}

// ─── KPI strip tile (Plan 51-09 Task 2) ─────────────────────────────────────
// Same markup precedent as Scenario Detail's KpiTile (detail.tsx) — a local,
// non-exported component since no other screen shares this exact shape yet.

interface KpiTileProps {
  label: string;
  value?: string | null;
  unit?: string;
  valueNode?: React.ReactNode;
  /** Peak-demand freshness (review finding 51-09 MEDIUM): renders aria-busy
   * and a dimmed value with an sr-only screen-reader suffix while a stale
   * value is shown during the ~200ms envelope recompute. */
  busy?: boolean;
  /** SB92: on the 2-column phone grid, an odd fifth cell (Envelope, Plan
   * 51-09 follow-up) spans both columns instead of leaving a gap. */
  className?: string;
}

function KpiTile({ label, value, unit, valueNode, busy, className }: KpiTileProps) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1 bg-bg-page px-5 py-4", className)} aria-busy={!!busy}>
      <span className="text-fs-label text-text-4">{label}</span>
      <span className={cn("text-fs-value whitespace-nowrap tabular-nums", busy && "text-text-3")}>
        {valueNode != null ? (
          valueNode
        ) : value != null ? (
          <>
            {value}
            {unit && <span className="text-fs-label text-text-4"> {unit}</span>}
            {busy && <span className="sr-only"> (updating)</span>}
          </>
        ) : (
          <MissingValue className="text-text-4" />
        )}
      </span>
    </div>
  );
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("404:");
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function ScenarioBuilder() {
  const params = useParams<{ id?: string }>();
  const { toast } = useToast();
  const qc = useQueryClient();
  // Plan 51-08: responsive grid (Inspector / Script panel side columns stack
  // below 1100px — see SIDE_PANELS_STACK_BELOW, Task 3).
  const vw = useViewportWidth();
  // Plan 51-08 Task 3 (UI-SPEC Responsive Breakpoint Contract labN): the
  // timeline and both charts share one label-column width, narrower on
  // phone-width viewports so the track itself keeps enough room.
  const labelWidth = vw < PHONE_BELOW ? 112 : 190;

  const editingId = params.id; // present when /scenarios/:id/edit, absent for /scenarios/new

  // ── Builder history (undo/redo) ────────────────────────────────────────────

  const BLANK_STATE: BuilderState = {
    name: "Untitled Scenario",
    description: "",
    vcnCount: 1,
    startTime: 0,
    // Plan 15-07: new scenarios open in Fleet mode (the v1.2 default).
    // Imported scenarios override this via yamlToBuilderState.
    mode: "fleet",
    blocks: [],
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
    physicsSampleIntervalMs: 50,
    siteCapKw: null,
    skipScpWait: false,
    perVcnIdTag: false,
    authBasic: false,
    nominalVoltageV: null,
    cbidPrefix: DEFAULT_CBID_PREFIX,
    cbidOverrides: {},
  };

  const { state, setState, endCoalesce, undo, canUndo, redo, canRedo } = useBuilderHistory(BLANK_STATE);

  // ── DB-level state ─────────────────────────────────────────────────────────

  const [scenarioId, setScenarioId] = React.useState<string | null>(editingId ?? null);

  // ── Initialization tracking ────────────────────────────────────────────────

  const [initialized, setInitialized] = React.useState(false);

  // ── Generator-based scenario protection ───────────────────────────────────
  // Scenarios using `generators` (e.g. staggered_enroll_then_session) cannot
  // be round-tripped through yamlToBuilderState — the browser has no access to
  // ev_models.js for expansion. We preserve the original YAML and use it
  // verbatim in the save mutation so the generators are never stripped.
  const rawYamlRef = React.useRef<string | null>(null);
  // Editable mirror of rawYamlRef — shown in the generator scenario banner.
  const [rawYamlEdit, setRawYamlEdit] = React.useState<string | null>(null);

  // ── EV model config ────────────────────────────────────────────────────────
  // Plan 15-08 / FLEET-05: the EV model picker moved out of the Run modal and
  // into the builder. The builder owns the config now and writes it into the
  // /api/runs request via RunFromBuilderModal's `evModelConfig` prop.
  const [evModelConfig, setEvModelConfig] = React.useState<EvModelConfig>(() =>
    makeDefaultEvModelConfig(),
  );

  // Plan 22-01 / D-01 / D-05: one-way sync — writes evModelConfig into the
  // generator YAML's ev_model + ev_model_overrides fields so the picker is
  // the single source of truth for EV model selection.
  // Fires when evModelConfig or vcnCount changes. rawYamlRef is read inside
  // the effect (not listed as a dependency) because it is either set once on
  // load or null for visual scenarios — listing it would create unnecessary
  // re-runs. No infinite loop: effect only sets rawYamlEdit / rawYamlRef and
  // never touches evModelConfig (T-22-04 mitigation).
  React.useEffect(() => {
    if (rawYamlRef.current === null) {
      // Visual-builder scenario — YAML is regenerated fresh at save time via
      // builderStateToYaml(state). No sync needed here.
      return;
    }
    const nextYaml = syncEvModelConfigToYaml(rawYamlRef.current, evModelConfig, state.vcnCount);
    if (nextYaml !== rawYamlRef.current) {
      rawYamlRef.current = nextYaml;
      setRawYamlEdit(nextYaml);
    }
   
  }, [evModelConfig, state.vcnCount]);

  // ── Charge box identity (CBID) config ──────────────────────────────────────
  // CBID-04/05. cbidPrefix and cbidOverrides are first-class BuilderState
  // fields (see scenarioBuilder.ts) — builderStateToYaml/yamlToBuilderState
  // round-trip them directly, so no separate React state is needed here.
  //
  // adapter.options.charge_box_identity applies to the whole cohort and beats
  // the prefix, so the picker needs to know about it to avoid displaying values
  // the run will not use.
  const cohortIdentity = React.useMemo(
    () => (rawYamlEdit ? readCohortIdentityFromYaml(rawYamlEdit) : null),
    [rawYamlEdit],
  );

  // Generator scenarios save via rawYamlRef/rawYamlEdit, which bypasses
  // builderStateToYaml entirely, so their CBID fields still need this
  // one-way sync into the raw YAML text (same reasoning as the evModelConfig
  // effect above).
  React.useEffect(() => {
    if (rawYamlRef.current === null) return;
    const nextYaml = syncCbidConfigToYaml(
      rawYamlRef.current,
      { prefix: state.cbidPrefix, overrides: state.cbidOverrides },
      state.vcnCount,
    );
    if (nextYaml !== rawYamlRef.current) {
      rawYamlRef.current = nextYaml;
      setRawYamlEdit(nextYaml);
    }
  }, [state.cbidPrefix, state.cbidOverrides, state.vcnCount]);

  // ── Unsaved-changes guard (X6) ──────────────────────────────────────────────
  // `savedSnapshot` is a JSON string of the last known-saved {state,
  // evModelConfig}, set once by the scenario-load/draft-restore/
  // template-select effects below and refreshed on every successful save.
  // `isDirty` is true whenever the live values have drifted from it. Null
  // means "no baseline yet" (still on the template-start screen), which must
  // never read as dirty.
  const [savedSnapshot, setSavedSnapshot] = React.useState<string | null>(null);
  const markClean = React.useCallback(
    (s: BuilderState, evCfg: EvModelConfig) => {
      setSavedSnapshot(JSON.stringify({ state: s, evModelConfig: evCfg }));
    },
    [],
  );
  const isDirty = React.useMemo(
    () =>
      savedSnapshot != null &&
      JSON.stringify({ state, evModelConfig }) !== savedSnapshot,
    [state, evModelConfig, savedSnapshot],
  );

  // Tab close / refresh / typed-URL navigation. Browsers ignore custom text
  // in modern beforeunload dialogs, but setting returnValue is what makes the
  // native "Leave site? Changes you made may not be saved" prompt appear at
  // all (MDN-documented requirement, not optional).
  React.useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isDirty]);

  // In-app navigation via an <a>/Link click (nav bar, breadcrumb, etc.).
  // Wouter v3 has no router-level navigation blocker, so this intercepts at
  // the document capture phase — before the clicked Link's own handler runs
  // — and asks a plain window.confirm before letting the click proceed.
  // Deliberately does NOT cover the browser back/forward buttons (popstate
  // fires after the navigation already happened; blocking it needs history
  // manipulation that's out of scope for this fix).
  const [, setLocation] = useLocation();
  React.useEffect(() => {
    if (!isDirty) return;
    const handler = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as HTMLElement).closest("a[href]") as HTMLAnchorElement | null;
      if (!anchor || anchor.target === "_blank") return;
      const href = anchor.getAttribute("href") ?? "";
      if (!href.startsWith("/") || href === window.location.pathname) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (window.confirm("You have unsaved changes. Leave without saving?")) {
        setLocation(href);
      }
    };
    document.addEventListener("click", handler, true);
    return () => document.removeEventListener("click", handler, true);
  }, [isDirty, setLocation]);

  // ── UI state ───────────────────────────────────────────────────────────────

  const [selectedBlockId, setSelectedBlockId] = React.useState<string | null>(null);
  const [showImportDialog, setShowImportDialog] = React.useState(false);
  const [showExportDialog, setShowExportDialog] = React.useState(false);
  const [showRunModal, setShowRunModal] = React.useState(false);
  const [showDisaggregationPanel, setShowDisaggregationPanel] = React.useState(false);

  // Inline name/description editing
  const [editingName, setEditingName] = React.useState(false);
  const [editingDesc, setEditingDesc] = React.useState(false);
  // Captured on entry so Escape can revert instead of committing the typed value.
  const nameBeforeEditRef = React.useRef("");
  const descBeforeEditRef = React.useRef("");

  // ── Fetch /api/models for per-VCN max-power lookup ────────────────────────
  // Cached for 5 minutes — model definitions are server-static. Failure here
  // is non-fatal: the panel falls back to DEFAULT_MAX_POWER_KW and disaggregation
  // still renders (safe-default behavior — Plan 15-04 HARD-06).
  const { data: modelsData } = useQuery<{ models: ModelEntry[] }>({
    queryKey: ["/api/models"],
    queryFn: () =>
      fetch("/api/models", { credentials: "include" })
        .then((r) => {
          if (!r.ok) throw new Error(r.statusText);
          return r.json();
        }),
    staleTime: 5 * 60_000,
  });

  const modelsMap = useMemo(
    () => new Map<string, ModelEntry>(modelsData?.models.map((m) => [m.name, m]) ?? []),
    [modelsData],
  );

  // Plan 51-01 / PD-51-03 refinement: the fleet demand envelope is lifted
  // here (computed once, shared by the Power preview, KPI strip and overview
  // strip) and gated to Fleet mode only — CSMS Injection mode computes
  // nothing and surfaces no stale Fleet-mode data.
  const envelope = useDemandEnvelope(state, evModelConfig, modelsMap, state.mode === "fleet");

  // Plan 51-09 Task 2: the header KPI strip's four derived values. Pure
  // projection of state + the lifted envelope's buckets — freshness (busy/
  // error) is decided where this is rendered, not inside the pure helper.
  const kpis = useMemo(() => summarizeBuilderKpis(state, envelope.buckets), [state, envelope.buckets]);

  // ── Fetch existing scenario (edit mode) ───────────────────────────────────

  const {
    data: existingScenario,
    isLoading: loadingScenario,
    error: scenarioError,
  } = useQuery<ScenarioResponse>({
    queryKey: ["/api/scenarios/db", editingId],
    queryFn: () =>
      apiRequest("GET", `/api/scenarios/db/${editingId}`).then((r) => r.json()),
    enabled: !!editingId,
    retry: false,
    // The global staleTime is Infinity, which means navigating back to a
    // scenario after editing would show the pre-edit cached copy. Always
    // refetch on mount so re-opening a card after Save shows the saved row.
    staleTime: 0,
    refetchOnMount: "always",
  });

  const scenarioNotFound = !!editingId && isNotFoundError(scenarioError);

  // Initialize builder from fetched scenario (one-shot — do not clobber
  // user edits if the query refetches mid-session).
  React.useEffect(() => {
    if (existingScenario && !initialized) {
      // Detect generator-based scenarios before calling yamlToBuilderState.
      // If generators are present, stash the original YAML so the save
      // mutation can preserve it verbatim.
      const hasGenerators = existingScenario.yamlContent.includes("\ngenerators:");

      const loaded = yamlToBuilderState(existingScenario.yamlContent);
      setState(loaded);
      // Plan 15-08 / FLEET-05: hydrate evModelConfig from the scenario's
      // saved runDefaults (legacy v1.1 scenarios saved the picker config here).
      const savedCfg = existingScenario.runDefaults?.evModelConfig;
      const effectiveCfg = savedCfg ?? makeDefaultEvModelConfig();
      if (savedCfg) {
        setEvModelConfig(savedCfg);
      }

      // CBID-04: cbidPrefix/cbidOverrides come straight from `loaded` —
      // yamlToBuilderState already parsed adapter.options.cbid_prefix and
      // cbid_overrides, the only source of truth (no runDefaults copy, unlike
      // evModelConfig).
      markClean(loaded, effectiveCfg);

      if (hasGenerators) {
        // Plan 22-01 / D-02: reconcile YAML with evModelConfig at load time so
        // a Save immediately after load writes coherent ev_model fields. Use the
        // loaded vcnCount (from yamlToBuilderState) for correct override sizing.
        const reconciledYaml = syncEvModelConfigToYaml(
          existingScenario.yamlContent,
          effectiveCfg,
          loaded.vcnCount,
        );
        rawYamlRef.current = reconciledYaml;
        setRawYamlEdit(reconciledYaml);
      } else {
        rawYamlRef.current = null;
        setRawYamlEdit(null);
      }

      setInitialized(true);
    }
  }, [existingScenario, initialized, markClean]);

  // ── Plan 15-10 / GEN-04: hydrate from vcn-bench.scenarioDraft if present ────
  // The /scenarios/fleet-from-profile page writes a draft and navigates to
  // /scenarios/new; we consume the draft once on mount, validate its shape
  // (T-15-10-04 mitigation), then remove the key so refreshing the page does
  // not re-hydrate a stale draft.
  React.useEffect(() => {
    if (editingId || initialized) return;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem("vcn-bench.scenarioDraft");
    } catch {
      return; // localStorage blocked (private browsing) — fall through to template screen
    }
    if (!raw) return;
    // Consume immediately so a parse failure doesn't leave a poison draft.
    try {
      localStorage.removeItem("vcn-bench.scenarioDraft");
    } catch {
      /* noop */
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const draft = parsed as Partial<BuilderState> & {
      evModelConfig?: EvModelConfig;
    };
    // Shape validation — T-15-10-04
    if (
      typeof draft.name !== "string" ||
      typeof draft.vcnCount !== "number" ||
      draft.vcnCount <= 0 ||
      draft.vcnCount > 2000 ||
      !Array.isArray(draft.blocks) ||
      draft.blocks.length > 50_000 ||
      (draft.mode !== "fleet" && draft.mode !== "csms-injection")
    ) {
      return;
    }
    // Ensure every block has an id (the generator pre-assigns gen-N ids; if
    // any are missing or duplicate, generate a fresh uuid).
    const seenIds = new Set<string>();
    const blocks = (draft.blocks as ScenarioBlock[]).map((b) => {
      const id =
        typeof b.id === "string" && b.id.length > 0 && !seenIds.has(b.id)
          ? b.id
          : globalThis.crypto.randomUUID();
      seenIds.add(id);
      return { ...b, id };
    });
    const hydrated: BuilderState = {
      name: draft.name,
      description: typeof draft.description === "string" ? draft.description : "",
      vcnCount: draft.vcnCount,
      startTime: typeof draft.startTime === "number" ? draft.startTime : 0,
      mode: draft.mode,
      blocks,
      csmsUrl: typeof draft.csmsUrl === "string" ? draft.csmsUrl : "ws://localhost:9000",
      durationMs: typeof draft.durationMs === "number" && draft.durationMs > 0 ? draft.durationMs : null,
      seed: typeof draft.seed === "number" ? draft.seed : null,
      sampleIntervalMs: typeof draft.sampleIntervalMs === "number" && draft.sampleIntervalMs > 0 ? draft.sampleIntervalMs : 1000,
      physicsSampleIntervalMs: typeof draft.physicsSampleIntervalMs === "number" && draft.physicsSampleIntervalMs >= 50 ? draft.physicsSampleIntervalMs : 50,
      siteCapKw: typeof draft.siteCapKw === "number" && draft.siteCapKw > 0 ? draft.siteCapKw : null,
      skipScpWait: draft.skipScpWait === true,
      perVcnIdTag: draft.perVcnIdTag === true,
      authBasic: draft.authBasic === true,
      nominalVoltageV: draft.nominalVoltageV ?? null,
      cbidPrefix:
        typeof draft.cbidPrefix === "string" && draft.cbidPrefix.length > 0
          ? draft.cbidPrefix
          : DEFAULT_CBID_PREFIX,
      cbidOverrides:
        draft.cbidOverrides && typeof draft.cbidOverrides === "object"
          ? (draft.cbidOverrides as Record<string, string>)
          : {},
    };
    setState(hydrated);
    const effectiveCfg =
      draft.evModelConfig && typeof draft.evModelConfig === "object"
        ? draft.evModelConfig
        : evModelConfig;
    if (draft.evModelConfig && typeof draft.evModelConfig === "object") {
      setEvModelConfig(draft.evModelConfig);
    }
    // The fleet-from-profile hand-off is a starting point the user picked,
    // not an edit they made in this screen — same treatment as a template
    // selection below, so landing here doesn't immediately warn on leaving.
    markClean(hydrated, effectiveCfg);
    setInitialized(true);
  }, [editingId, initialized, evModelConfig, markClean]);

  // ── Validation ──────────────────────────────────────────────────────────────

  const validationErrors = useMemo(() => validateBuilderState(state), [state]);
  const validationErrorCount = useMemo(
    () => validationErrors.filter((e) => e.severity === "error").length,
    [validationErrors]
  );
  const validationWarnings = useMemo(
    () => validationErrors.filter((e) => e.severity === "warning").map((e) => e.message),
    [validationErrors]
  );

  // ── Timeline range for preview chart ──────────────────────────────────────

  const naturalRangeMs = useMemo(() => {
    const maxEnd = state.blocks.reduce((m, b) => Math.max(m, b.span.end), 0);
    return { start: 0, end: Math.max(maxEnd + 30_000, 60_000) };
  }, [state.blocks]);

  // Timeline view range — updated by ScenarioTimeline on zoom/pan so the
  // physics preview chart's x-axis stays in sync with the timeline.
  const [viewRangeMs, setViewRangeMs] = useState<{ start: number; end: number }>(
    naturalRangeMs,
  );
  const timeRangeMs = viewRangeMs;

  // ── Save mutation ──────────────────────────────────────────────────────────

  const saveMutation = useMutation({
    mutationFn: async (): Promise<ScenarioResponse> => {
      // Generator-based scenarios: use the editable raw YAML (may have been
      // modified in the inline editor) rather than round-tripping through
      // builderStateToYaml, which strips generators the browser can't expand.
      const yamlContent = rawYamlEdit ?? rawYamlRef.current ?? builderStateToYaml(state);
      const payload = {
        name: state.name,
        description: state.description,
        yamlContent,
        tags: [] as string[],
        isTemplate: false,
      };

      if (scenarioId) {
        const res = await apiRequest("PUT", `/api/scenarios/db/${scenarioId}`, payload);
        if (!res.ok) throw new Error(`Save failed (${res.status})`);
        return (await res.json()) as ScenarioResponse;
      } else {
        const res = await apiRequest("POST", "/api/scenarios/db", payload);
        if (!res.ok) throw new Error(`Save failed (${res.status})`);
        return (await res.json()) as ScenarioResponse;
      }
    },
    onSuccess: (saved) => {
      if (!scenarioId) {
        setScenarioId(saved.id);
        window.history.replaceState({}, "", `/scenarios/${saved.id}/edit`);
      }
      // The detail-row query uses refetchOnMount:"always" so a fresh GET
      // runs whenever the builder remounts. We still bust the list query
      // so the cards section reflects the new name/updatedAt.
      qc.invalidateQueries({ queryKey: ["scenarios"] });
      qc.invalidateQueries({ queryKey: ["/api/scenarios/db", saved.id] });
      toast({ title: "Scenario saved", description: state.name });
      markClean(state, evModelConfig);
    },
    onError: (err: Error) => {
      toast({ title: "Save failed", description: err.message, variant: "destructive" });
    },
  });

  // ── Save handler (also used by RunFromBuilderModal.onSaveFirst) ────────────

  const handleSave = async (): Promise<string> => {
    const saved = await saveMutation.mutateAsync();
    return saved.id;
  };

  // ── Block manipulation callbacks ──────────────────────────────────────────

  const handleAddBlock = (template: Omit<ScenarioBlock, "id">) => {
    // SB26/SB27: "+ Charging session"/"+ Site limit" must select the new
    // block in the Inspector, not just add it. Pre-generate the id so the
    // selection and the state update use the same block, not one each.
    const id = globalThis.crypto.randomUUID();
    setState((prev) => addBlock(prev, template, id));
    setSelectedBlockId(id);
  };

  // Plan 51-08 Task 1 (D-03 coupling, per Plan 51-04's Next Phase Readiness
  // note): both callbacks gain an optional `opts` third argument so Inspector
  // keystrokes carry their `coalesceKey` into useBuilderHistory — a run of
  // live-field keystrokes collapses into one undo entry (F024) instead of one
  // per keystroke.
  const handleUpdateBlock = (
    blockId: string,
    partialParams: Record<string, unknown>,
    opts?: SetStateOptions,
  ) => {
    setState((prev) => updateBlock(prev, blockId, partialParams), opts);
  };

  const handleResizeBlock = (
    blockId: string,
    newSpan: { start: number; end: number },
    opts?: SetStateOptions,
  ) => {
    setState((prev) => resizeBlock(prev, blockId, newSpan), opts);
  };

  const handleDeleteBlock = (blockId: string) => {
    setState((prev) => removeBlock(prev, blockId));
    setSelectedBlockId(null);
  };

  const handleReplaceBlock = (blockId: string, template: Omit<ScenarioBlock, "id">) => {
    setState((prev) => ({
      ...prev,
      blocks: prev.blocks.map((b) =>
        b.id === blockId ? { ...template, id: b.id } : b
      ),
    }));
  };

  const handleBlockClose = () => setSelectedBlockId(null);

  // ── Disaggregation apply ──────────────────────────────────────────────────

  const handleDisaggregationApply = (newBlocks: Omit<ScenarioBlock, "id">[]) => {
    setState((prev) => {
      let nextState = prev;
      for (const block of newBlocks) {
        nextState = addBlock(nextState, block);
      }
      return nextState;
    });
    setShowDisaggregationPanel(false);
    toast({
      title: "Load profile applied",
      description: `${newBlocks.length} setpoint block${newBlocks.length !== 1 ? "s" : ""} added to timeline`,
    });
  };

  // ── maxPowerKwPerVcn for disaggregation ───────────────────────────────────
  // Derived from evModelConfig + the live /api/models map by the pure helper
  // in client/src/lib/maxPower.ts. While /api/models is loading the map is
  // empty, so the helper falls back to DEFAULT_MAX_POWER_KW per VCN (safe).
  // Closes WARNING-2 / HARD-06 / HARD-07.

  const maxPowerKwPerVcn = useMemo(
    () => computeMaxPowerKwPerVcn(evModelConfig, state.vcnCount, modelsMap),
    [evModelConfig, state.vcnCount, modelsMap],
  );

  // ── Per-VCN model map for FleetSessionBlockEditor SOC constraints ──────────
  // Keyed by "vcn_N" so ScenarioTimeline can do a direct O(1) lookup per block.
  const vcnModelsMap = useMemo(() => {
    const m = new Map<string, { capacityKwh: number; maxPowerKw: number }>();
    for (let i = 0; i < state.vcnCount; i++) {
      const modelName = evModelConfig?.overrides?.[String(i)] ?? evModelConfig?.default;
      if (!modelName) continue;
      const entry = modelsMap.get(modelName);
      if (entry) m.set(`vcn_${i}`, { capacityKwh: entry.capacityKwh, maxPowerKw: entry.maxPowerKw });
    }
    return m;
  }, [evModelConfig, state.vcnCount, modelsMap]);

  // ── Inspector selection (Plan 51-08 / D-03) ───────────────────────────────
  const selectedBlock = useMemo(
    () => state.blocks.find((b) => b.id === selectedBlockId) ?? null,
    [state.blocks, selectedBlockId],
  );

  // ── Script panel + shared hover/pin/focus state (Plan 51-08 / D-02) ───────
  // hoverTimeMs/hoverPinned/focusTimeMs are shared by the Script panel, the
  // timeline's vertical hover line and the Power preview's crosshair box.
  // Neither handleHoverTime nor handlePin ever calls setState/endCoalesce —
  // hover/pin is read-only view state (T-51-17).
  const [scriptOpen, setScriptOpen] = useState(false);
  const [hoverTimeMs, setHoverTimeMs] = useState<number | null>(null);
  const [focusTimeMs, setFocusTimeMs] = useState<number | null>(null);
  // Pinned state and the latest hover time are mirrored in refs — not just
  // state — so handleHoverTime's boundary dedupe (review finding 51-08 LOW)
  // can read the current pinned/time values synchronously inside the same
  // callback that may also update them, without depending on React's batched
  // state updates having landed yet.
  const hoverTimeRef = React.useRef<number | null>(null);
  const hoverPinnedRef = React.useRef(false);

  const handleHoverTime = React.useCallback((t: number | null) => {
    // Boundary dedupe: the same time (or a repeated null) from any of the
    // three sources — timeline, Script panel, Power preview — is a no-op.
    // A non-null time while pinned still unpins, per the reference semantics.
    if (t === hoverTimeRef.current && !hoverPinnedRef.current) return;
    hoverTimeRef.current = t;
    if (t !== null) {
      hoverPinnedRef.current = false;
      setHoverTimeMs(t);
      setFocusTimeMs(null);
    } else if (!hoverPinnedRef.current) {
      setHoverTimeMs(null);
    }
  }, []);

  const handlePin = React.useCallback((t: number, blockId: string | null) => {
    hoverTimeRef.current = t;
    hoverPinnedRef.current = true;
    setHoverTimeMs(t);
    setFocusTimeMs(t);
    setSelectedBlockId(blockId);
  }, []);

  // ── Header error panel: "Show on timeline" (Plan 51-09 / PD-51-08) ────────
  // The first error-severity message whose blockId resolves to a real
  // timeline block (not the "properties" sentinel used by scenario-level
  // field errors, which already surface under their own Fleet-tab field).
  const showTargetBlockId = useMemo(
    () =>
      validationErrors.find(
        (e) => e.severity === "error" && state.blocks.some((b) => b.id === e.blockId),
      )?.blockId ?? null,
    [validationErrors, state.blocks],
  );

  const handleShowOnTimeline = (blockId: string) => {
    // UI-SPEC backstop: end any coalesced drag/edit run first so the jump
    // never lands mid-gesture.
    endCoalesce();
    const block = state.blocks.find((b) => b.id === blockId);
    if (!block) return;
    // Reuse the 51-08 pin setter — pins the hover time at the block's start
    // and selects it, which is exactly what the Inspector/Power-preview/
    // Script panel need to "show" it.
    handlePin(block.span.start, blockId);
  };

  // D-04 / PD-51-03: the overview strip's polyline preview shares the same
  // lifted envelope the Power preview chart renders — no second envelope
  // computation.
  const previewSeries = useMemo(
    () => buildPreviewSeries(envelope.buckets, state.blocks, state.vcnCount),
    [envelope.buckets, state.blocks, state.vcnCount],
  );

  const naturalEndMs = useMemo(
    () => state.blocks.reduce((m, b) => Math.max(m, b.span.end), 0),
    [state.blocks],
  );

  // ── YAML import handler ────────────────────────────────────────────────────

  const handleImport = (imported: BuilderState) => {
    setState(imported);
    setInitialized(true);
    setShowImportDialog(false);
    toast({ title: "Scenario imported", description: imported.name });
  };

  // ── Loading state ──────────────────────────────────────────────────────────

  if (editingId && loadingScenario) {
    return (
      <div className="flex h-64 items-center justify-center text-fs-label text-text-3">
        Loading scenario...
      </div>
    );
  }

  // ── Not-found state (G28: unknown scenario id, not a blank builder) ───────

  if (scenarioNotFound) {
    return (
      <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
        <h1 className="m-0 text-fs-title font-normal">Scenario not found</h1>
        <Link href="/scenarios" className="text-text-3 hover:text-text-1">
          Back to scenarios
        </Link>
      </div>
    );
  }

  // ── Template start screen (new scenario, no template selected yet) ────────

  if (!initialized && !editingId) {
    return (
      <TemplateStartScreen
        onSelect={(selected) => {
          setState(selected);
          markClean(selected, evModelConfig);
          setInitialized(true);
        }}
      />
    );
  }

  // ── Full builder UI ────────────────────────────────────────────────────────

  return (
    <div className="mx-auto flex w-full min-h-0 max-w-[var(--content-max)] flex-col pb-20 text-fs-body text-text-1">

      {/* ── Header (reference lines 25-37) ── */}
      <div className="flex flex-wrap items-end gap-x-6 gap-y-4 pt-8">
        <div className="flex min-w-0 max-w-[900px] flex-col gap-2">
          <Link
            href="/scenarios"
            className="self-start text-fs-label text-text-4 hover:text-text-1"
          >
            Scenarios /
          </Link>

          {/* Scenario name — inline edit */}
          {editingName ? (
            <Input
              autoFocus
              className="h-10 max-w-[560px] border-line-2 bg-surface-1 text-fs-section"
              value={state.name}
              // F024: coalesce, or a 20-char rename fills all 20 history slots
              // and evicts every timeline edit.
              onChange={(e) => setState({ ...state, name: e.target.value }, { coalesceKey: "name" })}
              onBlur={() => { endCoalesce(); setEditingName(false); }}
              onKeyDown={(e) => {
                if (e.key === "Enter") { endCoalesce(); setEditingName(false); }
                if (e.key === "Escape") {
                  setState({ ...state, name: nameBeforeEditRef.current }, { coalesceKey: "name" });
                  endCoalesce();
                  setEditingName(false);
                }
              }}
            />
          ) : (
            <h1 className="m-0 truncate text-fs-title font-normal">
              <button
                type="button"
                onClick={() => { nameBeforeEditRef.current = state.name; setEditingName(true); }}
                title="Rename scenario"
                className="max-w-full truncate text-left decoration-line-4 decoration-dotted underline-offset-4 hover:underline rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk"
              >
                {state.name || "Untitled Scenario"}
              </button>
            </h1>
          )}

          {/* Description — inline edit */}
          {editingDesc ? (
            <Input
              autoFocus
              className="h-10 max-w-[640px]"
              value={state.description}
              onChange={(e) => setState({ ...state, description: e.target.value }, { coalesceKey: "description" })}
              onBlur={() => { endCoalesce(); setEditingDesc(false); }}
              onKeyDown={(e) => {
                if (e.key === "Enter") { endCoalesce(); setEditingDesc(false); }
                if (e.key === "Escape") {
                  setState({ ...state, description: descBeforeEditRef.current }, { coalesceKey: "description" });
                  endCoalesce();
                  setEditingDesc(false);
                }
              }}
              placeholder="Add a description..."
            />
          ) : (
            <p className="m-0 truncate text-fs-label text-text-3">
              <button
                type="button"
                onClick={() => { descBeforeEditRef.current = state.description; setEditingDesc(true); }}
                title="Edit description"
                className="max-w-full truncate text-left decoration-line-4 decoration-dotted underline-offset-4 hover:underline rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk"
              >
                {state.description || "Add a description"}
              </button>
            </p>
          )}
        </div>

        <BuilderHeaderActions
          errorCount={validationErrorCount}
          errors={validationErrors.filter((e) => e.severity === "error")}
          warnings={validationWarnings}
          showTargetBlockId={showTargetBlockId}
          onShowOnTimeline={handleShowOnTimeline}
          onSave={() => { void handleSave(); }}
          onRun={() => setShowRunModal(true)}
          isSaving={saveMutation.isPending}
        />
      </div>

      {/* ── KPI strip (reference line 39) ── */}
      <div
        data-testid="builder-kpi-strip"
        className="mt-6 grid gap-px overflow-hidden rounded-panel border border-line-2 bg-line-2"
        style={{ gridTemplateColumns: vw < PHONE_BELOW ? "repeat(2,minmax(0,1fr))" : "repeat(5,minmax(0,1fr))" }}
      >
        <KpiTile label="VCNs" value={String(kpis.vcnCount)} />
        {(() => {
          const lengthParts = kpis.lengthS != null ? splitDurationParts(formatDuration(kpis.lengthS)) : null;
          return (
            <KpiTile
              label="Scenario length"
              value={lengthParts?.value ?? null}
              unit={lengthParts?.unit}
            />
          );
        })()}
        <KpiTile
          label="Peak demand"
          value={envelope.error ? null : kpis.peakKw != null ? String(Math.round(kpis.peakKw)) : null}
          unit="kW"
          busy={envelope.isLoading && envelope.buckets.length > 0 && !envelope.error}
        />
        {kpis.envelope == null ? (
          <KpiTile label="Envelope" valueNode={<span className="text-text-3">None</span>} />
        ) : (
          <KpiTile
            label="Envelope"
            value={String(Math.round(kpis.envelope.limitKw))}
            unit={`kW, ${formatScenarioClock(kpis.envelope.startMs)}–${formatScenarioClock(kpis.envelope.endMs)}`}
          />
        )}
        {kpis.siteLimit.kind === "none" ? (
          <KpiTile
            label="Site limit"
            valueNode={<span className="text-text-3">None</span>}
            className={vw < PHONE_BELOW ? "col-span-2" : undefined}
          />
        ) : kpis.siteLimit.kind === "fixed" ? (
          <KpiTile
            label="Site limit"
            value={String(Math.round(kpis.siteLimit.kw))}
            unit="kW"
            className={vw < PHONE_BELOW ? "col-span-2" : undefined}
          />
        ) : (
          <KpiTile
            label="Site limit"
            value={String(Math.round(kpis.siteLimit.minKw))}
            unit={
              kpis.siteLimit.steps > 1
                ? `kW, lowest of ${kpis.siteLimit.steps} steps`
                : "kW"
            }
            className={vw < PHONE_BELOW ? "col-span-2" : undefined}
          />
        )}
      </div>

      {/* ── Toolbar ── */}
      <TimelineToolbar
        onAddBlock={handleAddBlock}
        onUndo={undo}
        onRedo={redo}
        canUndo={canUndo}
        canRedo={canRedo}
        onImportYaml={() => setShowImportDialog(true)}
        onExportYaml={() => setShowExportDialog(true)}
        onImportLoadProfile={() => setShowDisaggregationPanel(true)}
        blocks={state.blocks}
        // Plan 15-07 (FLEET-01 / FLEET-02): wire the mode toggle through
        // useBuilderHistory so every flip is undoable (T-15-07-02).
        mode={state.mode}
        onModeChange={(m) => setState((prev) => ({ ...prev, mode: m }))}
        hasInjectionBlocks={state.blocks.some(
          (b) => b.action === "control.setpoint" || b.action === "control.envelope",
        )}
        // Plan 15-08 / FLEET-04: pass VCN count so the FleetSessionBlockEditor
        // popover can seed sensible defaults (currently used for vcn_id hint).
        vcnCount={state.vcnCount}
        seed={state.seed}
        vcnModelsMap={vcnModelsMap}
        globalSampleIntervalMs={state.sampleIntervalMs}
        scriptOpen={scriptOpen}
        onToggleScript={() => setScriptOpen((o) => !o)}
      />

      {/* Generator-based scenario: raw YAML editor.
          These scenarios use server-side generator expansion that the browser
          cannot round-trip through the visual builder. Expose a textarea so
          the user can edit adapter options (e.g. perVcnIdTag, csms_url) and
          save directly. The edited YAML is used verbatim on save. */}
      {rawYamlRef.current !== null && rawYamlEdit !== null && (
        <div className="mt-4 overflow-hidden rounded-panel border border-line-2 bg-surface-1">
          <div className="flex items-center justify-between px-4 py-2.5 text-fs-label text-text-2">
            <span>
              Generator scenario - edit YAML directly, then <strong>Save</strong>.
            </span>
            <button
              type="button"
              className="h-8 rounded-control bg-surface-3 px-3 text-fs-label text-text-1 hover:bg-line-2 disabled:opacity-50"
              onClick={() => { void handleSave(); }}
              disabled={saveMutation.isPending}
            >
              {saveMutation.isPending ? "Saving…" : "Save YAML"}
            </button>
          </div>
          <Textarea
            className="min-h-64 resize-y rounded-none border-0 border-t border-line-2 bg-chart-well font-mono text-fs-label"
            value={rawYamlEdit}
            onChange={(e) => {
              rawYamlRef.current = e.target.value;
              setRawYamlEdit(e.target.value);
            }}
            spellCheck={false}
          />
        </div>
      )}

      {/* Plan 15-08 / FLEET-07: surface the physics-preview cap explicitly
          when authoring in CSMS Injection mode with > 20 VCNs. The cap is
          a known limitation of the disaggregation/preview path; the banner
          tells the user to author the surplus VCNs in Fleet mode where the
          physics simulator scales further. */}
      {state.mode === "csms-injection" && state.vcnCount > 20 && (
        <div
          role="alert"
          className="mt-4 rounded-control border border-line-3 bg-surface-2 px-3 py-2 text-fs-label text-status-warn"
        >
          CSMS Injection mode physics preview is limited to 20 VCNs - increase
          Fleet mode coverage for larger fleets.
        </div>
      )}

      {/* ── Body: timeline+chart / Inspector grid, then bottom tabs ──
          Plan 51-08 / D-03: the Inspector renders as a 340px grid column
          beside the timeline+chart column whenever a block is selected, and
          is absent from both the DOM and the grid when nothing is selected.
          Below SIDE_PANELS_STACK_BELOW the side columns stack instead of
          sitting beside the timeline (Task 3). */}
      <div className="flex flex-col min-h-0 gap-3">
        <div
          className="grid items-start gap-5 pt-4"
          style={{
            gridTemplateColumns:
              vw < SIDE_PANELS_STACK_BELOW
                ? "minmax(0,1fr)"
                : `${scriptOpen ? "300px " : ""}minmax(0,1fr)${selectedBlockId ? " 340px" : ""}`,
          }}
        >
          {scriptOpen && (
            <ScriptPanel
              blocks={state.blocks}
              vcnCount={state.vcnCount}
              scenarioEndMs={state.durationMs ?? naturalEndMs}
              validationErrors={validationErrors}
              selectedBlockId={selectedBlockId}
              onHoverTime={handleHoverTime}
              onPin={handlePin}
            />
          )}

          <div className="flex min-w-0 flex-col gap-3">
            <ScenarioTimeline
              state={state}
              onStateChange={setState}
              onEndCoalesce={endCoalesce}
              validationErrors={validationErrors}
              selectedBlockId={selectedBlockId}
              onBlockClick={(id) => setSelectedBlockId((prev) => (prev === id ? null : id))}
              onViewRangeChange={setViewRangeMs}
              overviewSeries={previewSeries}
              hoverTimeMs={hoverTimeMs}
              onHoverTimeChange={handleHoverTime}
              focusTimeMs={focusTimeMs}
              labelWidth={labelWidth}
            />

            {/* ── Preview chart — Plan 15-09 / ENV-04 ──
                Mode-gated swap: Fleet → DemandEnvelopeChart (pure stepped sum,
                scales to 1000+ VCNs); CSMS Injection → PhysicsPreviewChart
                (per-VCN physics simulator, capped at ~20 VCNs).
                The mode === 'fleet' branch fully unmounts the physics preview
                so its /api/preview useQuery is never fired for large fleets. */}
            {state.mode === "fleet" ? (
              <DemandEnvelopeChart
                state={state}
                envelope={envelope}
                timeRangeMs={timeRangeMs}
                hoverTimeMs={hoverTimeMs}
                onHoverTimeChange={handleHoverTime}
                labelWidth={labelWidth}
              />
            ) : (
              <PhysicsPreviewSection
                state={state}
                evModelConfig={evModelConfig}
                timeRangeMs={timeRangeMs}
                labelWidth={labelWidth}
              />
            )}
          </div>

          {selectedBlockId !== null && (
            <Inspector
              block={selectedBlock}
              validationErrors={validationErrors}
              onBlockUpdate={handleUpdateBlock}
              onBlockResize={handleResizeBlock}
              onEndCoalesce={endCoalesce}
              onDurationBlockEdit={handleReplaceBlock}
              onBlockDelete={handleDeleteBlock}
              onClose={handleBlockClose}
              vcnCount={state.vcnCount}
              seed={state.seed}
              vcnModel={selectedBlock ? vcnModelsMap.get(selectedBlock.target) ?? null : null}
              globalSampleIntervalMs={state.sampleIntervalMs}
            />
          )}
        </div>

        {/* ── Persistent bottom tabs (Plan 51-06 / D-03, PD-51-20) ──
            Consolidates PropertiesPanel (Fleet), FleetEvModelPicker (EV
            models), FleetCbidPicker (Identities) and YamlViewerPanel (YAML)
            into the reference's four persistent bottom tabs. Every tab body
            except YAML stays mounted (hidden) across switches so local UI
            state (search text, random-pool selection, paste buffer) survives
            a tab switch; the read-only YAML body mounts only while active. */}
        <BuilderTabs
          storageKey="vcn-bench.builder.activeTab"
          defaultTab="fleet"
          tabs={[
            // D-08 generator-isolation guard: Fleet tab only for
            // visual-builder scenarios.
            ...(rawYamlRef.current === null
              ? [
                  {
                    id: "fleet" as const,
                    label: "Fleet",
                    count: `${PROPERTIES_FIELDS.length} settings`,
                    render: () => (
                      <PropertiesPanel
                        state={state}
                        onStateChange={setState}
                        onEndCoalesce={endCoalesce}
                        errors={(validationErrors as ValidationError[]).filter(
                          (e) => e.blockId === "properties",
                        )}
                      />
                    ),
                  } satisfies BuilderTabDef,
                ]
              : []),
            // EV models tab only in Fleet mode — CSMS Injection mode has no
            // per-VCN model concept.
            ...(state.mode === "fleet"
              ? [
                  {
                    id: "ev" as const,
                    label: "EV models",
                    count: String(modelsData?.models.length ?? 0),
                    render: () => (
                      <FleetEvModelPicker
                        vcnCount={state.vcnCount}
                        evModelConfig={evModelConfig}
                        onChange={setEvModelConfig}
                        models={modelsData?.models ?? []}
                        modelsLoading={!modelsData}
                      />
                    ),
                  } satisfies BuilderTabDef,
                ]
              : []),
            // CBID-04/05: rendered in BOTH modes — every scenario that talks
            // OCPP has an identity per VCN.
            {
              id: "id",
              label: "Identities",
              count: String(state.vcnCount),
              render: () => (
                <FleetCbidPicker
                  vcnCount={state.vcnCount}
                  cbidConfig={{ prefix: state.cbidPrefix, overrides: state.cbidOverrides }}
                  onChange={(next) =>
                    setState((prev) => ({
                      ...prev,
                      cbidPrefix: next.prefix,
                      cbidOverrides: next.overrides,
                    }))
                  }
                  cohortIdentity={cohortIdentity}
                  authBasic={state.authBasic}
                  onAuthBasicChange={(checked) =>
                    setState((prev) => ({ ...prev, authBasic: checked }))
                  }
                />
              ),
            },
            // Read-only YAML viewer — keepMounted:false so the lazy
            // single-mount CodeMirror effect (keyed on `open`) only runs
            // once the tab is actually shown; `open` is therefore always
            // true while this body is mounted at all.
            {
              id: "yaml",
              label: "YAML",
              keepMounted: false,
              render: () => (
                <YamlViewerPanel
                  content={rawYamlRef.current !== null ? (rawYamlEdit ?? "") : builderStateToYaml(state)}
                  open={true}
                  fileName={state.name || "scenario"}
                />
              ),
            },
          ]}
        />
      </div>

      {/* ── YAML import/export dialogs ── */}
      <YamlImportDialog
        open={showImportDialog}
        onClose={() => setShowImportDialog(false)}
        onImport={handleImport}
      />

      <YamlExportDialog
        open={showExportDialog}
        onClose={() => setShowExportDialog(false)}
        state={state}
        validationErrors={validationErrors}
      />

      {/* ── Run-from-builder modal ── */}
      <RunFromBuilderModal
        open={showRunModal}
        onClose={() => setShowRunModal(false)}
        scenarioId={scenarioId}
        scenarioName={state.name}
        vcnCount={state.vcnCount}
        csmsUrl={state.csmsUrl}
        seed={state.seed}
        sampleIntervalMs={state.sampleIntervalMs}
        siteCapKw={state.siteCapKw}
        onSaveFirst={handleSave}
        initialRunDefaults={existingScenario?.runDefaults ?? null}
        evModelConfig={evModelConfig}
      />

      {/* ── Disaggregation panel ── */}
      <DisaggregationPanel
        open={showDisaggregationPanel}
        onClose={() => setShowDisaggregationPanel(false)}
        vcnCount={state.vcnCount}
        maxPowerKwPerVcn={maxPowerKwPerVcn}
        onApply={handleDisaggregationApply}
        onVcnCountChange={(n) => setState((prev) => ({ ...prev, vcnCount: n }))}
      />
    </div>
  );
}
