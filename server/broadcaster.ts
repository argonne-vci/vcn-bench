// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { Server as SocketIoServer, Namespace } from "socket.io";
import type { Server as HttpServer } from "http";
import { verifyToken } from "./auth.js";
import { storage } from "./storage.js";

// ---- Socket.IO typed events ----
// Source: https://socket.io/docs/v4/typescript/

interface VcnStateSlice {
  vcnId: string;
  // The VCN's position in the scenario's cohort (vcn.config.index, from
  // createVcnCohort) — the same number the Scenario Builder uses for
  // `vcn_<index>` (cbid_overrides keys, timeline targets). vcnId itself is
  // the runtime-generated id (vcn_<hash>) and must stay that way: it is what
  // telemetry/OCPP messages/the audit trail key on. cohortIndex exists only
  // so the client can show a label that matches the Scenario Builder instead
  // of the hash, without renaming the real id anywhere.
  cohortIndex: number | null;
  state: string;
  powerKw: number;
  meterPowerKw: number | null; // Last MeterValues reported power (null before first MeterValues)
  energyKwh: number | null; // VCN has no energy tracking — null for Phase 4
  setpointKw: number;
  envelope: { minKw: number; maxKw: number } | null;
  trackingError: number;
  lastOcppMessageType: string | null;
  lastOcppMessageTimestamp: string | null;
  errorCount: number;
  errorReason: string | null;
}

interface FleetSnapshot {
  runId: string;
  status: string;
  elapsedSeconds: number;
  currentPhase: string; // 'enrolling' | 'executing' | 'completing'
  vcns: VcnStateSlice[];
  aggregates: {
    totalPowerKw: number;
    totalMeterPowerKw: number | null; // Fleet aggregate of MeterValues power (null before first MeterValues)
    totalSetpointKw: number;
    avgTrackingError: number;
    stateCounts: Record<string, number>;
    enrolledCount: number;
    totalCount: number;
    backpressureEventCount: number; // Cumulative adapter.backpressure events since run started
  };
  timestamp: string;
}

interface OcppMessage {
  vcnId: string;
  direction: string; // 'sent' | 'received'
  messageType: string;
  timestamp: string;
  payload: unknown;
}

interface ServerToClientEvents {
  fleet_snapshot: (snapshot: FleetSnapshot) => void;
  ocpp_messages: (messages: OcppMessage[]) => void;
  run_started: (data: { runId: string; scenario: string; vcnCount: number }) => void;
  run_ended: (data: { runId: string; status: string; score?: number }) => void;
}

interface ClientToServerEvents {
  request_replay: () => void;
}

interface SocketData {
  user: { id: string; username: string; orgId: string };
}

// ---- Module State ----

let io: SocketIoServer | null = null;
// Third generic slot is Socket.IO's InterServerEvents. `{}` is required here:
// io.of() returns Namespace<DefaultEventsMap, ...>, and Record<string, never>
// does not unify with it (tried — breaks the assignment at :257). The lint rule
// is right in general and wrong for this library's generic defaults.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
let dashboard: Namespace<ClientToServerEvents, ServerToClientEvents, {}, SocketData> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let activeRunId: string | null = null;
let vcnCohort: any[] = []; // VCN instances from bridge
let lastSnapshot: FleetSnapshot | null = null;
let runStartTime: number = 0;

// OCPP message ring buffer
const OCPP_BUFFER_SIZE = 200;
let ocppMessageBuffer: OcppMessage[] = [];

/**
 * F099 — last OCPP message per VCN, for the two display-only fields on each row
 * of the fleet snapshot. Maintained by the telemetry tap so `buildFleetSnapshot`
 * reads it in O(1) instead of scanning the ring buffer backwards per VCN.
 *
 * NOTE this is deliberately NOT bounded by OCPP_BUFFER_SIZE, and that changes
 * behaviour for the better: the old scan could only see the last 200 messages
 * fleet-wide, so at 1000 VCNs roughly 800 rows always showed "no messages" even
 * though every one of them had been talking. The map keeps one entry per VCN —
 * bounded by fleet size, a few hundred KB at 1000 VCNs — so a row now reports
 * the VCN's real last message. Cleared with the buffer on every run start.
 */
let lastOcppByVcn = new Map<string, { messageType: string; timestamp: string }>();
// Latest `vcn.state_transition` reason per VCN, e.g. "Unexpected server response: 401" —
// the only place the real cause of an error state is recorded. Cleared with the
// buffer on every run start, same lifecycle as lastOcppByVcn.
let lastErrorReasonByVcn = new Map<string, string>();
// One-way ratchet, reset per run: has any VCN reached "active" yet. Distinguishes
// "all enrolled, 0 active" meaning "still authorizing/starting transactions"
// (before this ever flips true) from the same state count meaning "sessions just
// stopped and cleanup finished, waiting for unenroll" (after it flips true) — see
// the currentPhase derivation in buildFleetSnapshot below.
let everHadActiveVcn = false;
let ocppMessageFlushIndex = 0; // track what's been sent

// Backpressure event counter — incremented by telemetry tap, reset on run start
let backpressureEventCount = 0;

// Run-level metric accumulators (reset on startBroadcasting, read by getRunMetrics)
let runPeakPowerKw = 0;
let runTotalEnergyKwh = 0;
let runTrackingErrorSum = 0;
let runTrackingErrorTicks = 0;
let runLastTickMs = 0;

// ---- Internal functions ----

function buildFleetSnapshot(vcns: any[], runId: string): FleetSnapshot {
  let totalPower = 0;
  let totalMeterPower = 0;
  let hasMeterData = false;
  let totalSetpoint = 0;
  let totalTrackingError = 0;
  const stateCounts: Record<string, number> = {
    idle: 0,
    enrolled: 0,
    active: 0,
    finishing: 0,
    offline: 0,
    error: 0,
  };
  const vcnStates: VcnStateSlice[] = [];

  for (const vcn of vcns) {
    const power = vcn.currentPowerKw ?? 0;
    const meterPower: number | null = vcn.lastMeterPowerKw ?? null;
    const state = vcn.state ?? "idle";
    const isActive = state === "active";
    // Setpoint = commanded effective target — when an explicit setpoint has been
    // assigned (incl. DR setpoint=0) the line follows the commanded value,
    // clamped to the envelope. Otherwise falls back to the envelope max
    // (composite charging-profile limit).
    const effectiveTarget = typeof vcn.getEffectiveTarget === "function" ? vcn.getEffectiveTarget() : 0;
    const vcnSetpoint = isActive ? effectiveTarget : 0;
    const trackingError = isActive ? Math.abs((meterPower ?? power) - effectiveTarget) : 0;

    // Only active VCNs contribute to fleet aggregates
    if (isActive) {
      totalPower += power;
      totalSetpoint += effectiveTarget;
      if (meterPower !== null) {
        totalMeterPower += meterPower;
        hasMeterData = true;
      }
    }
    totalTrackingError += trackingError;
    if (state in stateCounts) stateCounts[state]++;

    // F099: O(1) lookup. This used to scan the 200-entry ring buffer backwards
    // per VCN — up to 200,000 comparisons every 2 s tick at 1000 VCNs, for two
    // display-only fields.
    const lastMsg = lastOcppByVcn.get(vcn.id);
    const lastMsgType = lastMsg?.messageType ?? null;
    const lastMsgTimestamp = lastMsg?.timestamp ?? null;

    vcnStates.push({
      vcnId: vcn.id,
      cohortIndex: typeof vcn.config?.index === "number" ? vcn.config.index : null,
      state,
      powerKw: power,
      meterPowerKw: meterPower,
      energyKwh: vcn.lastMeterEnergyKwh ?? null,
      setpointKw: vcnSetpoint,
      envelope: vcn.currentEnvelope
        ? { minKw: vcn.currentEnvelope.min_kw, maxKw: vcn.currentEnvelope.max_kw }
        : null,
      trackingError,
      lastOcppMessageType: lastMsgType,
      lastOcppMessageTimestamp: lastMsgTimestamp,
      errorCount: 0, // VCN has no error counter — future enhancement
      errorReason: state === "error" ? (lastErrorReasonByVcn.get(vcn.id) ?? null) : null,
    });
  }

  // Determine current phase from state counts
  const enrolledOrActive = (stateCounts.enrolled ?? 0) + (stateCounts.active ?? 0);
  const allIdle = vcns.length > 0 && (stateCounts.idle ?? 0) === vcns.length;
  const tearingDown = (stateCounts.finishing ?? 0) > 0 || (stateCounts.offline ?? 0) > 0;
  if ((stateCounts.active ?? 0) > 0) everHadActiveVcn = true;
  let currentPhase: string;
  if (tearingDown) {
    currentPhase = "completing";
  } else if (allIdle || enrolledOrActive < vcns.length) {
    currentPhase = "enrolling";
  } else if ((stateCounts.active ?? 0) > 0) {
    currentPhase = "executing";
  } else if (everHadActiveVcn) {
    // Every VCN is enrolled-or-active, none are active, and sessions already
    // ran at least once this run — this is "stopped, waiting for unenroll."
    currentPhase = "completing";
  } else {
    // Every VCN enrolled, none have gone active YET, and no session has ever
    // started this run — still authorizing/starting transactions (F155: this
    // used to fall through to "completing", which is wrong before anyone has
    // even charged once — e.g. the gap between enroll and a scenario's first
    // staggered session.start).
    currentPhase = "enrolling";
  }

  return {
    runId,
    status: "running",
    elapsedSeconds: Math.floor((Date.now() - runStartTime) / 1000),
    currentPhase,
    vcns: vcnStates,
    aggregates: {
      totalPowerKw: totalPower,
      totalMeterPowerKw: hasMeterData ? totalMeterPower : null,
      totalSetpointKw: totalSetpoint,
      avgTrackingError: vcns.length > 0 ? totalTrackingError / vcns.length : 0,
      stateCounts,
      enrolledCount: enrolledOrActive,
      totalCount: vcns.length,
      backpressureEventCount,
    },
    timestamp: new Date().toISOString(),
  };
}

function broadcastTick(): void {
  if (!dashboard || !activeRunId) return;

  // Build fleet snapshot by reading VCN properties directly (snapshot-on-demand)
  const snapshot = buildFleetSnapshot(vcnCohort, activeRunId);
  lastSnapshot = snapshot;

  // Accumulate run-level metrics from this tick
  const nowMs = Date.now();
  const totalPower = snapshot.aggregates.totalPowerKw;
  const avgTracking = snapshot.aggregates.avgTrackingError;
  if (totalPower > runPeakPowerKw) runPeakPowerKw = totalPower;
  if (runLastTickMs > 0) {
    // Energy is a pure wall-clock integral now. The old `* runClockSpeed` multiplier was
    // ALSO A BUG: bridge.ts passed the scenario's `speed` regardless of `mode`, so any
    // scenario with `mode: real_time, speed: N` inflated this total N-fold. 24 of 79
    // archived manifests carry exactly that combination.
    runTotalEnergyKwh += totalPower * ((nowMs - runLastTickMs) / 3_600_000);
  }
  runLastTickMs = nowMs;
  runTrackingErrorSum += avgTracking;
  runTrackingErrorTicks++;

  // Emit fleet_snapshot to run room (one message regardless of VCN count — SCALE-04)
  dashboard.to(`run:${activeRunId}`).emit("fleet_snapshot", snapshot);

  // Flush new OCPP messages since last tick
  if (ocppMessageBuffer.length > ocppMessageFlushIndex) {
    const newMessages = ocppMessageBuffer.slice(ocppMessageFlushIndex);
    dashboard.to(`run:${activeRunId}`).emit("ocpp_messages", newMessages);
    ocppMessageFlushIndex = ocppMessageBuffer.length;
  }
}

// ---- Exported functions ----

/**
 * Initialize the Socket.IO server on the given HTTP server.
 * Creates the /dashboard namespace with JWT authentication middleware.
 * Must be called once at server startup before any runs begin.
 */
export function initBroadcaster(httpServer: HttpServer): void {
  // Production warning — CORS_ORIGIN not set means Socket.IO will only accept
  // http://localhost:5000 origin (likely wrong for production deployment).
  // This is a WARN, not FATAL — server still runs; JWT middleware is the primary auth gate.
  if (process.env.NODE_ENV === "production" && !process.env.CORS_ORIGIN) {
    console.warn(
      "[SECURITY] CORS_ORIGIN not set in production — Socket.IO will accept only http://localhost:5000 origin (likely wrong for production deployment)",
    );
  }

  io = new SocketIoServer(httpServer, {
    cors: {
      // FINDING F-1 remediation (REVIEWS HIGH #2): replace wildcard fallback with specific-origin default.
      // VCN-BENCH co-hosts API + dashboard on port 5000 in dev — same-origin connections work without CORS.
      // For Vite standalone dev on 5173, set CORS_ORIGIN=http://localhost:5173 in .env.
      origin: process.env.CORS_ORIGIN || "http://localhost:5000",
      methods: ["GET", "POST"],
      credentials: false, // JWT is passed via Socket.IO auth handshake, not cookies
    },
    transports: ["websocket", "polling"],
  });

  dashboard = io.of("/dashboard");

  // JWT middleware on /dashboard namespace — LIVE-06: reject unauthenticated connections
  // CRITICAL: Must use namespace middleware (dashboard.use), NOT io.use() which only guards default namespace
  dashboard.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) return next(new Error("UNAUTHORIZED"));
      const payload = await verifyToken(token);
      // F076: same rule as `requireAuth` — a valid signature is not proof the
      // subject still exists or is still in that org. A socket lives longer
      // than a request, so accepting a stale token here is worse, not better.
      const user = await storage.getUser(payload.sub as string);
      if (!user || user.orgId !== (payload.orgId as string)) {
        return next(new Error("UNAUTHORIZED"));
      }
      socket.data.user = {
        id: user.id,
        username: user.username,
        orgId: user.orgId,
      };
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  // Connection handler: auto-join active run room and send cached snapshot
  dashboard.on("connection", (socket) => {
    if (activeRunId) {
      socket.join(`run:${activeRunId}`);
      if (lastSnapshot) {
        socket.emit("fleet_snapshot", lastSnapshot);
      }
      // Don't replay ocpp buffer here — client listeners aren't registered yet
      // (React useEffect runs after setState, after the WS handshake completes).
      // The client emits request_replay once listeners are ready.
    }

    socket.on("request_replay", () => {
      if (activeRunId && ocppMessageBuffer.length > 0) {
        socket.emit("ocpp_messages", ocppMessageBuffer);
      }
    });

    socket.on("disconnect", () => {
      // Socket.IO auto-removes from rooms — no manual cleanup needed
    });
  });
}

/**
 * Start broadcasting for a run.
 * Sets up the VCN cohort, run ID, and starts the 2-second tick timer.
 * SCALE-03: single timer drives all broadcasting, not per-VCN timers.
 *
 * Took a third `clockSpeed` argument until 2026-09-10, when accelerated time mode was removed.
 */
export function startBroadcasting(vcns: any[], runId: string): void {
  vcnCohort = vcns;
  activeRunId = runId;
  runStartTime = Date.now();

  // Reset state for fresh run
  ocppMessageBuffer = [];
  lastOcppByVcn = new Map(); // F099 — must be cleared alongside the buffer
  lastErrorReasonByVcn = new Map();
  ocppMessageFlushIndex = 0;
  lastSnapshot = null;
  backpressureEventCount = 0;
  runPeakPowerKw = 0;
  runTotalEnergyKwh = 0;
  runTrackingErrorSum = 0;
  runTrackingErrorTicks = 0;
  runLastTickMs = 0;
  everHadActiveVcn = false;

  // Single 2-second wall-clock interval (SCALE-03).
  // Clear any existing timer first: runGuard serialises runs today, but it keeps
  // its own activeRunId separate from this module's, so a second startBroadcasting
  // would otherwise orphan the first interval permanently (F107).
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(broadcastTick, 2000);

  // Emit an immediate snapshot so any socket that joined before the first
  // 2-second tick sees data right away (prevents "No active run" flash).
  broadcastTick();
}

/**
 * Stop broadcasting for the current run.
 * Clears the tick timer and resets run state.
 */
export function stop(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  activeRunId = null;
  vcnCohort = [];
  lastSnapshot = null;
  backpressureEventCount = 0;
  runPeakPowerKw = 0;
  runTotalEnergyKwh = 0;
  runTrackingErrorSum = 0;
  runTrackingErrorTicks = 0;
  runLastTickMs = 0;
}

/**
 * Return accumulated run-level metrics computed during broadcasting.
 * Must be called BEFORE stop() — bridge calls this at step 16 before the finally block.
 */
export function getRunMetrics(): { peakPowerKw: number; avgTrackingError: number; totalEnergyKwh: number } {
  return {
    peakPowerKw: runPeakPowerKw,
    avgTrackingError: runTrackingErrorTicks > 0 ? runTrackingErrorSum / runTrackingErrorTicks : 0,
    totalEnergyKwh: runTotalEnergyKwh,
  };
}

/**
 * Notify all dashboard clients that a run has started.
 * Joins all currently connected clients to the run room.
 * LIVE-05: run lifecycle events emitted to all dashboard clients.
 */
export function notifyRunStarted(runId: string, scenario: string, vcnCount: number): void {
  if (!dashboard) return;
  // Emit to ALL sockets in /dashboard namespace (not just run room)
  dashboard.emit("run_started", { runId, scenario, vcnCount });
  // Join all currently connected clients to the run room
  dashboard.socketsJoin(`run:${runId}`);
}

/**
 * Notify run room clients that a run has ended.
 * LIVE-05: run lifecycle events emitted to all dashboard clients.
 */
export function notifyRunEnded(runId: string, status: string, score?: number): void {
  if (!dashboard) return;
  // Stop the tick timer immediately so no further fleet_snapshot(status:"running")
  // events fire after run_ended — the scorecard/DB work in bridge.ts between
  // notifyRunEnded and stop() could span multiple 2s ticks, each overwriting the
  // terminal state on the client and re-showing the Cancel button.
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  dashboard.to(`run:${runId}`).emit("run_ended", { runId, status, score });
}

/**
 * Register a TelemetryWriter tap to capture OCPP messages into the ring buffer.
 * The broadcaster sets writer.onMessage to receive adapter.sent and adapter.received events.
 * Buffer is bounded to OCPP_BUFFER_SIZE (200) — oldest entries shifted when exceeded.
 */
export function registerTelemetryTap(writer: any): void {
  writer.onMessage = (event: any) => {
    const eventType = event?.event_type ?? event?.type ?? "";

    // Count backpressure events
    if (eventType === "adapter.backpressure") {
      backpressureEventCount++;
      return;
    }

    // Capture the reason for a VCN's error state — the one place it's recorded.
    if (eventType === "vcn.state_transition") {
      const vcnId = event?.vcn_id ?? event?.vcnId ?? "";
      const toState = event?.payload?.to_state ?? event?.payload?.toState;
      const reason = event?.payload?.reason;
      if (vcnId && toState === "error" && reason) {
        lastErrorReasonByVcn.set(vcnId, reason);
      }
      return;
    }

    // Only capture OCPP protocol messages (adapter.msg_sent and adapter.msg_received)
    if (eventType !== "adapter.msg_sent" && eventType !== "adapter.msg_received") {
      return;
    }

    const vcnId = event?.vcn_id ?? event?.vcnId ?? "";
    const rawAction = event?.payload?.action ?? event?.payload?.message_type ?? event?.payload?.messageType ?? eventType;
    const actionName = rawAction.replace(/_response$/, "");
    const timestamp = event?.timestamp ?? new Date().toISOString();
    const payload = event?.payload ?? null;

    // Arrow direction: purely network direction (sent = →, received = ←)
    const direction = eventType === "adapter.msg_sent" ? "sent" : "received";
    // .req/.conf: based on OCPP message type, not network direction
    // CALL is always .req (a request), CALLRESULT/CALLERROR is always .conf (a response)
    const ocppMsgType = event?.payload?.message_type ?? "";
    const suffix = ocppMsgType === "CALL" ? "req" : "conf";
    const messageType = actionName ? `${actionName}.${suffix}` : eventType;

    const ocppMessage: OcppMessage = {
      vcnId,
      direction,
      messageType,
      timestamp,
      payload,
    };

    ocppMessageBuffer.push(ocppMessage);
    // F099: keep the per-VCN index in step with the buffer. Skipped for an empty
    // vcnId — some adapter events carry none, and "" is not a VCN.
    if (vcnId) lastOcppByVcn.set(vcnId, { messageType, timestamp });

    // Bound the ring buffer to OCPP_BUFFER_SIZE
    if (ocppMessageBuffer.length > OCPP_BUFFER_SIZE) {
      ocppMessageBuffer.shift();
      // Adjust flush index since we shifted
      if (ocppMessageFlushIndex > 0) {
        ocppMessageFlushIndex--;
      }
    }
  };
}
