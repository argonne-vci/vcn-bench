// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { useSocket } from "@/hooks/use-socket";
import { useRunStatus } from "@/context/run-status-context";
import { IdleState } from "@/components/dashboard/idle-state";
import { RunHeader, DoneBanner } from "@/components/dashboard/run-header";
import { RunTimeline } from "@/components/dashboard/run-timeline";
import { PowerChart, type PowerChartPoint } from "@/components/dashboard/power-chart";
import { AllVcnsPowerChart } from "@/components/dashboard/all-vcns-power-chart";
import { PowerReadoutPanel, SmallPowerPanel } from "@/components/dashboard/live-panels";
import {
  FleetGroupsChart,
  VcnStateGrid,
  StateLegend,
  FleetSummaryPanel,
  SelectionChip,
  SingleVcnView,
  VehicleProfilePanel,
  SingleVcnTile,
  SelectedVcnStrip,
  type FleetSelection,
  type SelectedVcnSegment,
} from "@/components/dashboard/fleet-view";
import { OcppLog } from "@/components/dashboard/ocpp-log";
import { AnomaliesPanel } from "@/components/dashboard/anomalies-panel";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartSkeleton } from "@/components/ui/chart-skeleton";
import { RunFromBuilderModal } from "@/components/scenarios/RunFromBuilderModal";
import { apiJson, apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Info } from "lucide-react";
import { deriveDashboardMode, doneVariant, scenarioDurationS, deriveRunProps } from "@/lib/live-dashboard-model";
import {
  useRunHistory,
  buildPhaseSegments,
  displayBuckets,
  vcnSeries,
  buildAllVcnsSeries,
} from "@/hooks/use-run-history";
import { messagePayload, buildAnomalies, type Anomaly } from "@/lib/anomalies";
import { yamlToBuilderState } from "@/lib/scenarioBuilder";
import {
  STATE_VISUALS,
  buildVcnModelMap,
  modelDisplayName,
  groupActiveVcnsByModel,
  perVcnLimitSummary,
  orderedStateCounts,
  displayVcnId,
  type EvModelConfigLike,
} from "@/lib/fleet-view-model";
import type { ModelEntry } from "@/lib/evModels";
import type { FleetSnapshot, OcppMessage, RunStartedEvent } from "@/types/dashboard";
import type { Run, RunDefaults } from "@shared/schema";

const CLIENT_BUFFER_LIMIT = 500;

/**
 * Mirrors the numeric ring codes `use-run-history.ts`'s private
 * `VCN_STATE_CODES` assigns to `VcnStateSlice.state` (idle:0, enrolled:1,
 * active:2, finishing:3, offline:4, error:5) — not exported there, so
 * duplicated here only to decode `vcnSeries().stateCode` back into the keys
 * `STATE_VISUALS` (fleet-view-model.ts) understands for the selected-VCN
 * strip (Plan 49-10 Task 2).
 */
const RING_STATE_LABELS = ["idle", "enrolled", "active", "finishing", "offline", "error"];

interface EndedState {
  runId: string;
  status: string;
  snapshot: FleetSnapshot | null;
  messages: OcppMessage[];
  endedAt: Date;
}

interface ScenarioForRunAgain {
  id: string;
  name: string;
  yamlContent: string;
  runDefaults?: RunDefaults | null;
}

export default function LiveDashboard() {
  const { auth } = useAuth();
  const { toast } = useToast();
  const socket = useSocket(auth.token);
  const { isRunActive, setIsRunActive } = useRunStatus();
  const [snapshot, setSnapshot] = React.useState<FleetSnapshot | null>(null);
  const [messages, setMessages] = React.useState<OcppMessage[]>([]);
  const [runStarted, setRunStarted] = React.useState<RunStartedEvent | null>(null);
  const [ended, setEnded] = React.useState<EndedState | null>(null);
  const [runAgainOpen, setRunAgainOpen] = React.useState(false);
  const [selection, setSelection] = React.useState<FleetSelection>(null);
  const [hoveredVcnId, setHoveredVcnId] = React.useState<string | null>(null);
  const [selectedAnomalyKey, setSelectedAnomalyKey] = React.useState<string | null>(null);
  const { state: historyState, ingestSnapshot, ingestMessages, reset: resetHistory } = useRunHistory();

  // Read through refs inside the socket effect (keyed only on [socket]) so
  // onRunEnded can capture the LATEST snapshot/messages without making the
  // effect itself depend on state that changes every 2 seconds.
  const snapshotRef = React.useRef<FleetSnapshot | null>(null);
  const messagesRef = React.useRef<OcppMessage[]>([]);
  // request_replay (below) can race the live broadcast tick: a message already
  // pushed live can also come back inside the replayed buffer, handing the
  // same (vcnId, timestamp, messageType) to onOcppMessages twice. Dedupe at
  // the point messages enter the client so neither the Protocol Log (which
  // keys rows on that triple) nor the SCP histogram double-counts it.
  const seenMessageKeysRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);
  React.useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Same pattern for the run-history ingestion functions: useRunHistory's
  // identities are stable (useCallback with []), but routing them through
  // refs keeps the socket effect's intent explicit and matches the
  // snapshot/messages refs above.
  const ingestSnapshotRef = React.useRef(ingestSnapshot);
  const ingestMessagesRef = React.useRef(ingestMessages);
  const resetHistoryRef = React.useRef(resetHistory);
  React.useEffect(() => {
    ingestSnapshotRef.current = ingestSnapshot;
    ingestMessagesRef.current = ingestMessages;
    resetHistoryRef.current = resetHistory;
  }, [ingestSnapshot, ingestMessages, resetHistory]);

  // Poll once on mount for an active run — catches the case where the socket
  // connects before notifyRunStarted fires (setup takes ~1-2s for 1000 VCNs).
  //
  // This used to call apiRequest and treat its `Response` as the body, so
  // `runId` was always undefined and the success path did the same thing as the
  // error path: setIsRunActive(false). The fallback the comment describes never
  // once worked (F021). apiJson parses the body.
  React.useEffect(() => {
    let cancelled = false;
    apiJson<{ runId?: string }>("GET", "/api/runs/active")
      .then((data) => {
        if (!cancelled) setIsRunActive(!!data?.runId);
      })
      .catch(() => {
        // 404 = no active run — clear any stale active state
        if (!cancelled) setIsRunActive(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    if (!socket) return;

    function onFleetSnapshot(data: FleetSnapshot) {
      setSnapshot(data);
      setIsRunActive(data.status === "running");
      ingestSnapshotRef.current(data);
    }

    function onOcppMessages(newMsgs: OcppMessage[]) {
      const seen = seenMessageKeysRef.current;
      const deduped: OcppMessage[] = [];
      for (const msg of newMsgs) {
        const key = `${msg.vcnId}:${msg.timestamp}:${msg.messageType}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // Bounded the same way the visible `messages` buffer is — without this
        // the dedup set grows for the life of a run, unlike every sibling
        // buffer on this page (WR-02).
        if (seen.size > CLIENT_BUFFER_LIMIT) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        deduped.push(msg);
      }
      if (deduped.length === 0) return;
      setMessages(prev => {
        const combined = [...prev, ...deduped];
        return combined.length > CLIENT_BUFFER_LIMIT
          ? combined.slice(combined.length - CLIENT_BUFFER_LIMIT)
          : combined;
      });
      ingestMessagesRef.current(deduped);
    }

    function onRunStarted(data: RunStartedEvent) {
      setSnapshot(null);
      setMessages([]);
      setEnded(null);
      setRunStarted(data);
      setIsRunActive(true);
      setSelection(null);
      setSelectedAnomalyKey(null);
      setHoveredVcnId(null);
      seenMessageKeysRef.current = new Set();
      resetHistoryRef.current();
    }

    function onRunEnded(data: { runId: string; status: string }) {
      setIsRunActive(false);
      setEnded({
        runId: data.runId,
        status: data.status,
        snapshot: snapshotRef.current,
        messages: messagesRef.current,
        endedAt: new Date(),
      });
      // IdleState's "Last run" panel caches with staleTime: Infinity (global
      // default) and is never otherwise told this run just finished — without
      // this, dismissing the done-banner (or navigating away and back) shows
      // whatever run was most-recent at the last IdleState mount, not this one.
      //
      // bridge.ts broadcasts this event BEFORE its scorecard computation and
      // the final storage.updateRun(status: "completed") write (15a vs 16 in
      // bridge.ts's post-run sequence) — an immediate refetch can beat that
      // write and come back still showing "running". A second invalidation
      // after the DB write has had time to land self-heals that race without
      // reordering the server's own event sequence (which drives other UI).
      void queryClient.invalidateQueries({ queryKey: ["live-dashboard", "most-recent-run"] });
      // Same race, same self-heal: run-detail.tsx reads this exact run under
      // the same ["/api/runs", id] key, and with staleTime: Infinity it
      // would otherwise keep serving this page's own now-stale "running"
      // snapshot forever once the user navigates to "Open run detail".
      void queryClient.invalidateQueries({ queryKey: ["/api/runs", data.runId] });
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ["live-dashboard", "most-recent-run"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/runs", data.runId] });
      }, 2000);
    }

    // On (re)connect, request the server to replay buffered state. This handles
    // the case where the socket connected before listeners were registered (the
    // server sends buffer at connection time, but useEffect runs after setState).
    function onConnect() {
      socket?.emit("request_replay");
    }

    socket.on("connect", onConnect);
    socket.on("fleet_snapshot", onFleetSnapshot);
    socket.on("ocpp_messages", onOcppMessages);
    socket.on("run_started", onRunStarted);
    socket.on("run_ended", onRunEnded);

    // If already connected when this effect fires, trigger replay immediately.
    if (socket.connected) onConnect();

    return () => {
      socket.off("connect", onConnect);
      socket.off("fleet_snapshot", onFleetSnapshot);
      socket.off("ocpp_messages", onOcppMessages);
      socket.off("run_started", onRunStarted);
      socket.off("run_ended", onRunEnded);
    };
  }, [socket]);

  const mode = deriveDashboardMode({ isRunActive, snapshot, ended });
  const isIdle = mode === "idle";
  const [cancelling, setCancelling] = React.useState(false);
  // "power" is the default main view. "Make main view" flips it. Not reset
  // on run_started — mirroring the default read on each fresh run is
  // covered by the initial state value.
  const [focus, setFocus] = React.useState<"fleet" | "power" | "all-vcns">("power");

  // The run row backing the header/meta line — the live run while live, the
  // just-ended run while done (ended wins: deriveDashboardMode already
  // treats `ended` as authoritative over a stale `snapshot`).
  const activeRunId = ended?.runId ?? snapshot?.runId;
  const runQuery = useQuery<Run>({
    queryKey: ["/api/runs", activeRunId ?? ""],
    queryFn: () =>
      fetch(`/api/runs/${activeRunId}`, { credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      }),
    enabled: !!activeRunId,
  });
  const run = runQuery.data;

  // Scenario YAML backing the "Elapsed X of Y" duration and "Run again".
  const scenarioQuery = useQuery<ScenarioForRunAgain>({
    queryKey: ["/api/scenarios/db", run?.scenarioId ?? ""],
    queryFn: () =>
      fetch(`/api/scenarios/db/${run?.scenarioId}`, { credentials: "include" }).then((r) => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      }),
    enabled: !!run?.scenarioId,
  });
  const scenario = scenarioQuery.data;
  const durationS = React.useMemo(
    () => (scenario ? scenarioDurationS(scenario.yamlContent) : null),
    [scenario],
  );

  // nominalVoltageV / perVcnIdTag for the single-VCN Vehicle profile panel
  // (Plan 49-10 Task 2) — same scenario YAML already fetched above.
  const builderState = React.useMemo(() => {
    if (!scenario) return null;
    try {
      return yamlToBuilderState(scenario.yamlContent);
    } catch {
      return null;
    }
  }, [scenario]);

  const displaySnapshot = mode === "done" ? (ended?.snapshot ?? null) : snapshot;
  const displayMessages = mode === "done" ? (ended?.messages ?? []) : messages;

  // Maps a real vcnId (vcn_<hash>) to the Scenario Builder's vcn_<index>
  // label for display only — never use this for data correlation.
  const cohortIndexById = React.useMemo(() => {
    const m = new Map<string, number | null>();
    for (const v of displaySnapshot?.vcns ?? []) m.set(v.vcnId, v.cohortIndex);
    return m;
  }, [displaySnapshot]);
  const vcnLabel = React.useCallback(
    (id: string) => displayVcnId(id, cohortIndexById.get(id)),
    [cohortIndexById],
  );

  // A single-VCN run gets its own fleet-focus view (SingleVcnView +
  // VehicleProfilePanel) instead of the grouped fleet chart.
  const single = (displaySnapshot?.vcns.length ?? 0) === 1;
  const singleVcn = single ? (displaySnapshot?.vcns[0] ?? null) : null;

  // EV model display names, for the fleet chart's group labels and the
  // state-grid hover caption. Gated on !isIdle so the idle-state render
  // (which shows none of this) doesn't fire an extra fetch.
  //
  // GET /api/models responds `{ models: ModelEntry[] }`, not a bare array
  // (server/routes.ts:1424-1460) — every other consumer (builder.tsx,
  // fleet-from-profile.tsx) already types this as `{ models: ModelEntry[] }`
  // and reads `.models`. This one didn't, so `models` held the whole response
  // object and `modelDisplayName`'s `models?.find(...)` threw
  // "models?.find is not a function" the instant any live fleet view tried to
  // resolve a model name — crashing the entire Live Dashboard for any
  // multi-VCN run (discovered via the real-browser live-flow proof, 49-11
  // Task 1; the jsdom mocks in live-dashboard.test.tsx/.states.test.tsx
  // returned a bare array too, so no existing test caught this).
  const modelsQuery = useQuery<{ models: ModelEntry[] }>({
    queryKey: ["/api/models"],
    queryFn: () =>
      fetch("/api/models", { credentials: "include" }).then((r) =>
        r.ok ? r.json() : { models: [] },
      ),
    enabled: !isIdle,
  });
  const models = React.useMemo(() => modelsQuery.data?.models ?? [], [modelsQuery.data]);

  const modelMap = React.useMemo(
    () => buildVcnModelMap(run?.evModelConfig as EvModelConfigLike | null | undefined, null),
    [run?.evModelConfig],
  );

  // VCNs with a Rejected SetChargingProfile.conf seen in the current message
  // stream — feeds the fleet chart's fail-toned bar segments.
  const rejectedVcnIds = React.useMemo(() => {
    const set = new Set<string>();
    for (const msg of displayMessages) {
      if (msg.messageType !== "SetChargingProfile.conf") continue;
      if (messagePayload(msg).status === "Rejected") set.add(msg.vcnId);
    }
    return set;
  }, [displayMessages]);

  const activeVcns = React.useMemo(
    () => (displaySnapshot?.vcns ?? []).filter((v) => v.state === "active"),
    [displaySnapshot],
  );
  const fleetGroups = React.useMemo(
    () => groupActiveVcnsByModel(displaySnapshot?.vcns ?? [], modelMap),
    [displaySnapshot, modelMap],
  );
  const perVcnLimit = React.useMemo(
    () => perVcnLimitSummary(activeVcns, displaySnapshot?.aggregates.totalSetpointKw ?? 0),
    [activeVcns, displaySnapshot],
  );
  const stateCounts = React.useMemo(
    () => orderedStateCounts(displaySnapshot?.aggregates.stateCounts ?? {}),
    [displaySnapshot],
  );

  // Vehicle profile's "Max charge rate" — the single VCN's own model's
  // maxPowerKw from /api/models, via the same modelMap every other model
  // lookup on this page already uses.
  const vehicleProfileMaxPowerKw = React.useMemo(() => {
    if (!singleVcn) return null;
    const modelName = modelMap.get(singleVcn.vcnId);
    if (!modelName) return null;
    return models.find((m) => m.name === modelName)?.maxPowerKw ?? null;
  }, [singleVcn, modelMap, models]);

  // Up to 7 of the single VCN's own messages, newest first (SingleVcnView).
  const singleVcnMessages = React.useMemo(() => {
    if (!single || !singleVcn) return [];
    return displayMessages
      .filter((m) => m.vcnId === singleVcn.vcnId)
      .slice()
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 7);
  }, [single, singleVcn, displayMessages]);

  const handleSelectVcn = React.useCallback((vcnId: string) => {
    setSelectedAnomalyKey(null);
    setSelection((s) => (s?.kind === "vcn" && s.vcnId === vcnId ? null : { kind: "vcn", vcnId }));
  }, []);
  const handleSelectGroup = React.useCallback((model: string) => {
    setSelectedAnomalyKey(null);
    setSelection((s) => (s?.kind === "group" && s.model === model ? null : { kind: "group", model }));
  }, []);

  // Clears the shared selection AND the anomaly-row highlight together — the
  // single exit used by the selection chip's "x" and the protocol log's
  // "Clear filter" chip (Task 1).
  const clearSelection = React.useCallback(() => {
    setSelection(null);
    setSelectedAnomalyKey(null);
  }, []);

  // Anomalies list derived from the same displayed snapshot/messages the rest
  // of the dashboard already reads — fleet-scoped rows first, then per-VCN
  // failures, then warnings (anomalies.ts owns the ordering).
  const anomalies = React.useMemo<Anomaly[]>(() => {
    if (!displaySnapshot) return [];
    return buildAnomalies({
      snapshot: displaySnapshot,
      messages: displayMessages,
      runStartMs: historyState.startMs,
      vcnModel: modelMap,
      getDisplayId: vcnLabel,
    });
  }, [displaySnapshot, displayMessages, historyState.startMs, modelMap, vcnLabel]);

  // Picking an anomaly row routes to the same selection state the fleet
  // chart/state-grid already drive — a "power" target switches focus instead
  // (fleet-wide anomalies have no single VCN/group to select).
  const handlePickAnomaly = React.useCallback((anomaly: Anomaly) => {
    setSelectedAnomalyKey(anomaly.key);
    if (anomaly.target.kind === "vcn") {
      setSelection({ kind: "vcn", vcnId: anomaly.target.vcnId });
    } else if (anomaly.target.kind === "group") {
      setSelection({ kind: "group", model: anomaly.target.model });
    } else {
      setFocus("power");
      setSelection(null);
    }
  }, []);

  // Protocol-log filter derived from the same selection: a VCN selection
  // filters to that one id; a group selection filters to every vcnId the
  // model map resolves to that model.
  const logFilter = React.useMemo<{ ids: Set<string> | null; label: string | null }>(() => {
    if (!selection) return { ids: null, label: null };
    if (selection.kind === "vcn") {
      return { ids: new Set([selection.vcnId]), label: vcnLabel(selection.vcnId) };
    }
    const ids = new Set<string>();
    for (const [vcnId, model] of modelMap) {
      if (model === selection.model) ids.add(vcnId);
    }
    return { ids, label: modelDisplayName(selection.model, models) };
  }, [selection, modelMap, models, vcnLabel]);

  // Hover caption: "{id}, {model}, {State}, {kW} kW (+{err} vs limit)" —
  // only shown when nothing is selected (the chip takes that slot instead).
  const hoverCaption = React.useMemo(() => {
    if (selection || !hoveredVcnId || !displaySnapshot) return null;
    const vcn = displaySnapshot.vcns.find((v) => v.vcnId === hoveredVcnId);
    if (!vcn) return null;
    const model = modelDisplayName(modelMap.get(vcn.vcnId) ?? "", models);
    const stateLabel = STATE_VISUALS[vcn.state]?.label ?? vcn.state;
    const metered = vcn.meterPowerKw ?? vcn.powerKw;
    const err = metered - vcn.setpointKw;
    const parts = [displayVcnId(vcn.vcnId, vcn.cohortIndex), model, stateLabel, `${metered.toFixed(2)} kW`];
    return `${parts.join(", ")} (${err >= 0 ? "+" : ""}${err.toFixed(2)} vs limit)`;
  }, [selection, hoveredVcnId, displaySnapshot, modelMap, models]);

  const selectionChipLabel = React.useMemo(() => {
    if (!selection) return null;
    if (selection.kind === "group") return modelDisplayName(selection.model, models);
    const vcn = displaySnapshot?.vcns.find((v) => v.vcnId === selection.vcnId);
    const stateLabel = vcn ? (STATE_VISUALS[vcn.state]?.label ?? vcn.state) : "";
    return `${vcnLabel(selection.vcnId)}, ${stateLabel}`;
  }, [selection, displaySnapshot, models, vcnLabel]);

  // Timeline strip derivation — recomputed only when the bounded history
  // actually changes (historyState.version), not on every render.
  const lastPointS =
    historyState.points.length > 0 ? historyState.points[historyState.points.length - 1].tS : 0;
  const nowS = displaySnapshot?.elapsedSeconds ?? lastPointS;
  const spanS = durationS ?? Math.max(nowS, lastPointS);
  const timelinePhases = React.useMemo(
    () => buildPhaseSegments(historyState.points, durationS),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the recompute signal, see use-run-history.ts
    [historyState.version, durationS],
  );
  const timelineBuckets = React.useMemo(
    () => displayBuckets(historyState.base, historyState.limitChanges, spanS, nowS),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the recompute signal, see use-run-history.ts
    [historyState.version, spanS, nowS],
  );
  const remainingS =
    mode === "live" && durationS !== null ? Math.max(0, durationS - nowS) : null;
  const timelineVariant = mode === "done" && ended ? doneVariant(ended.status) : "live";

  // Fed from the bounded run-history buffer, which stops growing once
  // run_ended lands — so "done" mode reads the same (now frozen) series as
  // "live" mode with no separate snapshot needed.
  const powerPoints: PowerChartPoint[] = React.useMemo(
    () => historyState.points.map((p) => ({ tS: p.tS, limitKw: p.limitKw, meteredKw: p.meteredKw })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the recompute signal, see use-run-history.ts
    [historyState.version],
  );

  // "All VCNs" overlay data — every VCN's own line plus the fleet total.
  // Gated on `focus === "all-vcns"` so a per-tick merge/downsample over
  // possibly hundreds of VCNs is never paid for a tab nobody's looking at.
  const allVcnIds = React.useMemo(
    () => (displaySnapshot?.vcns ?? []).map((v) => v.vcnId),
    [displaySnapshot],
  );
  const allVcnsChartData = React.useMemo(() => {
    if (focus !== "all-vcns") return null;
    return buildAllVcnsSeries(historyState, allVcnIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the recompute signal, see use-run-history.ts
  }, [historyState.version, allVcnIds, focus]);

  // The VCN whose own series should drive the power chart/readouts/strip
  // instead of the fleet aggregate: the run's only VCN, or an explicitly
  // selected one (Plan 49-10 Task 2).
  const focusVcnId =
    single && singleVcn ? singleVcn.vcnId : selection?.kind === "vcn" ? selection.vcnId : null;
  const focusVcnLabel = focusVcnId ? vcnLabel(focusVcnId) : null;

  const focusVcnSeries = React.useMemo(() => {
    if (!focusVcnId) return null;
    return vcnSeries(historyState, focusVcnId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version is the recompute signal, see use-run-history.ts
  }, [historyState.version, focusVcnId]);

  const focusPowerPoints: PowerChartPoint[] | null = React.useMemo(() => {
    if (!focusVcnSeries) return null;
    return focusVcnSeries.tS.map((tS, i) => ({
      tS,
      limitKw: focusVcnSeries.limitKw[i],
      meteredKw: focusVcnSeries.meteredKw[i],
    }));
  }, [focusVcnSeries]);

  // Whenever a VCN is focused (single-VCN run, or an explicit selection),
  // every power display reads that VCN's own series instead of the fleet
  // aggregate — the big chart, the readout panel, AND the small compact
  // chart (they all render from the same series in the design reference).
  const effectivePowerPoints = focusPowerPoints ?? powerPoints;

  // "{State} since {m:ss}" for SingleVcnView — the start of the focused
  // VCN's current contiguous state run in its ring.
  const focusStateSinceS = React.useMemo(() => {
    if (!focusVcnSeries || focusVcnSeries.tS.length === 0) return 0;
    const codes = focusVcnSeries.stateCode;
    const lastCode = codes[codes.length - 1];
    let i = codes.length - 1;
    while (i > 0 && codes[i - 1] === lastCode) i--;
    return focusVcnSeries.tS[i];
  }, [focusVcnSeries]);

  // Contiguous state-run segments for the focused VCN's timeline strip.
  const focusStripSegments: SelectedVcnSegment[] = React.useMemo(() => {
    if (!focusVcnSeries || focusVcnSeries.tS.length === 0) return [];
    const codes = focusVcnSeries.stateCode;
    const times = focusVcnSeries.tS;
    const segments: SelectedVcnSegment[] = [];
    let startIdx = 0;
    for (let i = 1; i <= codes.length; i++) {
      if (i === codes.length || codes[i] !== codes[startIdx]) {
        segments.push({
          startS: times[startIdx],
          endS: i < codes.length ? times[i] : nowS,
          state: RING_STATE_LABELS[codes[startIdx]] ?? "idle",
        });
        startIdx = i;
      }
    }
    return segments;
  }, [focusVcnSeries, nowS]);

  async function handleCancel() {
    if (!snapshot?.runId || cancelling) return;
    setCancelling(true);
    try {
      await apiRequest("POST", `/api/runs/${snapshot.runId}/cancel`);
    } catch (err: unknown) {
      // 409 = already cancelled/completed — treat as success
      if (!(err instanceof Error && err.message.startsWith("409"))) {
        // The run keeps going. Saying so on screen matters more than a console
        // line the operator will never see (F086).
        console.error("Cancel failed:", err);
        toast({
          title: "Cancel failed",
          description: err instanceof Error ? err.message : "The run is still going.",
          variant: "destructive",
        });
      }
    } finally {
      setCancelling(false);
    }
  }

  function handleDismiss() {
    setEnded(null);
    setSnapshot(null);
    setMessages([]);
    resetHistory();
  }

  function openRunAgain() {
    if (!scenario) return;
    setRunAgainOpen(true);
  }

  const modalProps = scenario ? deriveRunProps(scenario.yamlContent) : null;

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] pb-[72px] text-text-1">
      {/* A11Y-01 / copy-rules.shell.test.ts: the app shell renders no heading
          of its own, so this page needs its own real (sr-only) h1 — covers
          both the idle and active-run render branches below. */}
      <h1 className="sr-only">Live Dashboard</h1>
      {isIdle ? (
        <IdleState />
      ) : (
        <>
          {mode === "done" && ended ? (
            <>
              <DoneBanner
                variant={doneVariant(ended.status)}
                runId={ended.runId}
                elapsedS={ended.snapshot?.elapsedSeconds ?? 0}
                endedAt={ended.endedAt}
                onDismiss={handleDismiss}
              />
              <RunHeader
                variant={doneVariant(ended.status)}
                runName={run?.scenarioName ?? runStarted?.scenario ?? `Run ${ended.runId.slice(0, 8)}`}
                runId={ended.runId}
                vcnCount={ended.snapshot?.aggregates.totalCount ?? run?.vcnCount ?? 0}
                csmsUrl={run?.csmsUrl ?? null}
                elapsedS={ended.snapshot?.elapsedSeconds ?? 0}
                durationS={durationS}
                cancelling={false}
                onConfirmCancel={() => {}}
                onRunAgain={run?.scenarioId ? openRunAgain : undefined}
              />
            </>
          ) : snapshot ? (
            <RunHeader
              variant="live"
              runName={run?.scenarioName ?? runStarted?.scenario ?? `Run ${snapshot.runId.slice(0, 8)}`}
              runId={snapshot.runId}
              vcnCount={snapshot.aggregates.totalCount}
              csmsUrl={run?.csmsUrl ?? null}
              elapsedS={snapshot.elapsedSeconds}
              durationS={durationS}
              cancelling={cancelling}
              onConfirmCancel={handleCancel}
            />
          ) : (
            <div className="pb-6 pt-8">
              <h2 className="text-lg font-semibold tracking-normal">Live Dashboard</h2>
              <p className="text-sm text-muted-foreground">{"Waiting for first snapshot\u2026"}</p>
            </div>
          )}
          {mode === "live" || mode === "done" ? (
            <div className="flex flex-col gap-px overflow-hidden rounded-panel border border-line-2 bg-line-2">
              <RunTimeline
                points={historyState.points}
                phases={timelinePhases}
                buckets={timelineBuckets}
                limitChanges={historyState.limitChanges}
                spanS={spanS}
                nowS={nowS}
                variant={timelineVariant}
                remaining={remainingS}
                selectedRow={
                  focusVcnId ? (
                    <SelectedVcnStrip vcnId={focusVcnLabel ?? focusVcnId} segments={focusStripSegments} spanS={spanS} />
                  ) : undefined
                }
              />
              <div className="grid gap-px bg-line-2 lg:grid-cols-[minmax(0,1fr)_300px]">
                <div className="flex min-w-0 flex-col gap-3.5 bg-bg-page px-5 pb-7 pt-4">
                  <div className="flex min-h-[54px] flex-wrap items-center gap-x-5 gap-y-1 text-fs-caption text-text-3">
                    <div role="tablist" aria-label="Main chart view" className="flex gap-0.5">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={focus === "fleet"}
                        onClick={() => setFocus("fleet")}
                        className={`flex h-8 items-center rounded-control px-2.5 text-fs-label font-medium ${
                          focus === "fleet" ? "bg-surface-3 text-text-1" : "text-text-4 hover:text-text-1"
                        }`}
                      >
                        Fleet
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={focus === "power"}
                        onClick={() => setFocus("power")}
                        className={`flex h-8 items-center rounded-control px-2.5 text-fs-label font-medium ${
                          focus === "power" ? "bg-surface-3 text-text-1" : "text-text-4 hover:text-text-1"
                        }`}
                      >
                        Power
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={focus === "all-vcns"}
                        onClick={() => setFocus("all-vcns")}
                        className={`flex h-8 items-center rounded-control px-2.5 text-fs-label font-medium ${
                          focus === "all-vcns" ? "bg-surface-3 text-text-1" : "text-text-4 hover:text-text-1"
                        }`}
                      >
                        All VCNs
                      </button>
                    </div>
                    {focus === "power" && focusVcnId && (
                      <span className="text-fs-label font-medium text-text-1">{focusVcnLabel}</span>
                    )}
                    {focus === "power" ? (
                      <>
                        <span className="flex items-center gap-1.5">
                          <span className="h-px w-4 bg-text-1" aria-hidden="true" />
                          {focusVcnId ? `Limit (${focusVcnLabel})` : "Limit"}
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="h-px w-4 bg-data-primary" aria-hidden="true" />
                          {focusVcnId ? `Metered (${focusVcnLabel})` : "Metered"}
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="h-[7px] w-[7px] rotate-45 bg-chalk" aria-hidden="true" />
                          Limit change
                        </span>
                      </>
                    ) : focus === "all-vcns" ? (
                      <span>Every VCN's own power, plus the fleet total</span>
                    ) : (
                      <span>{single ? "Single VCN run" : "Grouped by vehicle, worst first"}</span>
                    )}
                    <div className="ml-auto flex items-center gap-2.5">
                      {hoverCaption && <span className="text-fs-caption text-text-1">{hoverCaption}</span>}
                      {selectionChipLabel && (
                        <SelectionChip label={selectionChipLabel} onClear={clearSelection} />
                      )}
                    </div>
                  </div>
                  {focus === "power" ? (
                    <PowerChart
                      points={effectivePowerPoints}
                      limitChanges={historyState.limitChanges}
                      spanS={spanS}
                      nowS={nowS}
                      live={mode === "live"}
                    />
                  ) : focus === "all-vcns" ? (
                    <AllVcnsPowerChart
                      points={allVcnsChartData?.points ?? []}
                      vcnIds={allVcnsChartData?.vcnIds ?? []}
                      vcnLabel={vcnLabel}
                      spanS={spanS}
                      nowS={nowS}
                      live={mode === "live"}
                    />
                  ) : single && singleVcn ? (
                    <SingleVcnView
                      vcn={singleVcn}
                      modelLabel={modelDisplayName(modelMap.get(singleVcn.vcnId) ?? "", models)}
                      stateSinceS={focusStateSinceS}
                      messages={singleVcnMessages}
                    />
                  ) : (
                    <FleetGroupsChart
                      groups={fleetGroups}
                      perVcnLimit={perVcnLimit}
                      rejected={rejectedVcnIds}
                      selection={selection}
                      onSelectVcn={handleSelectVcn}
                      onSelectGroup={handleSelectGroup}
                      onHoverVcn={setHoveredVcnId}
                      modelLabel={(model) => modelDisplayName(model, models)}
                    />
                  )}
                </div>
                <div className="flex flex-col bg-bg-page">
                  {focus === "power" ? (
                    <PowerReadoutPanel
                      mode={mode === "done" ? "done" : "live"}
                      points={effectivePowerPoints}
                      limitChanges={historyState.limitChanges}
                      nowS={nowS}
                      label={focusVcnId ? `Metered, ${focusVcnLabel}` : undefined}
                    />
                  ) : single && singleVcn ? (
                    <VehicleProfilePanel
                      maxPowerKw={vehicleProfileMaxPowerKw}
                      nominalVoltageV={builderState?.nominalVoltageV ?? null}
                      sampleIntervalMs={run?.sampleIntervalMs ?? null}
                      idTag={builderState?.perVcnIdTag ? singleVcn.vcnId : null}
                    />
                  ) : (
                    <FleetSummaryPanel
                      meteredKw={displaySnapshot?.aggregates.totalMeterPowerKw ?? displaySnapshot?.aggregates.totalPowerKw ?? 0}
                      limitKw={displaySnapshot?.aggregates.totalSetpointKw ?? 0}
                      counts={stateCounts}
                    />
                  )}
                </div>
              </div>
              <div className="grid gap-px bg-line-2 sm:grid-cols-2">
                <div className="flex min-h-0 flex-col gap-3 bg-bg-page px-5 py-4">
                  <div className="flex items-baseline justify-between">
                    <span className="text-fs-label font-medium">
                      {focus === "power" ? "Fleet" : "Power vs limit"}
                    </span>
                    <button
                      type="button"
                      onClick={() => setFocus((f) => (f === "power" ? "fleet" : "power"))}
                      className="text-fs-caption text-text-3 underline underline-offset-[3px] hover:text-text-1"
                    >
                      Make main view
                    </button>
                  </div>
                  {focus === "fleet" ? (
                    <SmallPowerPanel
                      points={effectivePowerPoints}
                      limitChanges={historyState.limitChanges}
                      spanS={spanS}
                      nowS={nowS}
                      live={mode === "live"}
                    />
                  ) : single && singleVcn ? (
                    <SingleVcnTile vcn={singleVcn} />
                  ) : (
                    <div className="flex flex-col gap-3">
                      <VcnStateGrid
                        vcns={displaySnapshot?.vcns ?? []}
                        selection={selection}
                        onSelectVcn={handleSelectVcn}
                        onHoverVcn={setHoveredVcnId}
                      />
                      <StateLegend counts={stateCounts} />
                    </div>
                  )}
                </div>
                <AnomaliesPanel
                  anomalies={anomalies}
                  isDone={mode === "done"}
                  selectedKey={selectedAnomalyKey}
                  onPick={handlePickAnomaly}
                />
                <div className="sm:col-span-2 min-w-0 overflow-hidden bg-bg-page px-5 py-4">
                  <OcppLog
                    messages={displayMessages}
                    isDone={mode === "done"}
                    filterVcnIds={logFilter.ids}
                    filterLabel={logFilter.label}
                    onClearFilter={clearSelection}
                    vcnLabel={vcnLabel}
                  />
                </div>
              </div>
            </div>
          ) : (
            <>
              <ConnectingCardsSkeleton />
              <div className="surface-panel p-4">
                <div className="flex items-center gap-2 mb-3">
                  <h3 className="text-sm font-medium">Power Curve (5-minute window)</h3>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground/50 hover:text-muted-foreground cursor-help shrink-0" />
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-72 text-xs leading-relaxed">
                      Fleet aggregate sampled every 2 seconds. Limit is the composite charging-profile limit; Metered is OCPP MeterValues reported power.
                    </TooltipContent>
                  </Tooltip>
                </div>
                <ChartSkeleton height={240} />
              </div>
              <div className="surface-panel p-4">
                <TableSkeleton rows={5} />
              </div>
              <div className="surface-panel p-4">
                <LogSkeleton rows={5} />
              </div>
            </>
          )}
        </>
      )}
      <RunFromBuilderModal
        open={runAgainOpen}
        onClose={() => setRunAgainOpen(false)}
        scenarioId={run?.scenarioId ?? null}
        scenarioName={scenario?.name ?? run?.scenarioName ?? ""}
        vcnCount={modalProps?.vcnCount ?? 1}
        csmsUrl={modalProps?.csmsUrl ?? "ws://localhost:9000"}
        seed={modalProps?.seed ?? null}
        sampleIntervalMs={modalProps?.sampleIntervalMs ?? 1000}
        siteCapKw={modalProps?.siteCapKw ?? null}
        onSaveFirst={async () => run?.scenarioId ?? ""}
        initialRunDefaults={scenario?.runDefaults ?? null}
        evModelConfig={scenario?.runDefaults?.evModelConfig ?? null}
      />
    </div>
  );
}

function ConnectingCardsSkeleton() {
  return (
    <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
      {Array.from({ length: 4 }).map((_, i) => (
        <Card key={i}>
          <CardHeader className="pb-1">
            <Skeleton className="h-3 w-24" />
          </CardHeader>
          <CardContent className="space-y-2">
            <Skeleton className="h-7 w-20" />
            <Skeleton className="h-3 w-32" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function TableSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-2">
      <Skeleton className="h-4 w-32" />
      <div className="space-y-1.5">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-3 w-16" />
            <Skeleton className="ml-auto h-3 w-12" />
          </div>
        ))}
      </div>
    </div>
  );
}

function LogSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-2">
      <Skeleton className="h-4 w-28" />
      <div className="space-y-1">
        {Array.from({ length: rows }).map((_, i) => (
          <Skeleton key={i} className="h-3 w-full" />
        ))}
      </div>
    </div>
  );
}
