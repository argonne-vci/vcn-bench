// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * anomalies.ts — Phase 49 Plan 06 (DASH-01).
 *
 * Pure derivation of the Live Dashboard's Anomalies list and Protocol-log
 * message classification/values, from the existing `FleetSnapshot` and
 * `OcppMessage[]` stream — no new data source. See
 * `Live Dashboard v5.dc.html` lines 187-204 (markup) and the embedded
 * `Component` JS around lines 347-353/383-386/410-411 for the reference
 * behavior this file transcribes.
 *
 * No ampere-to-kilowatt conversion happens anywhere in this file (project
 * policy) — amp-denominated values are shown as-is.
 */
import type { FleetSnapshot, OcppMessage } from "@/types/dashboard";

/** Where clicking an anomaly row should direct the parent's selection. */
export type AnomalyTarget =
  | { kind: "vcn"; vcnId: string }
  | { kind: "group"; model: string }
  | { kind: "power" };

export interface Anomaly {
  key: string;
  label: string;
  tone: "fail" | "warn";
  what: string;
  detail: string;
  atS: number | null;
  target: AnomalyTarget;
}

export interface BuildAnomaliesInput {
  snapshot: FleetSnapshot;
  messages: OcppMessage[];
  runStartMs: number | null;
  vcnModel?: Map<string, string>;
  /**
   * Resolves a real `vcnId` (`vcn_<hash>`) to the Scenario Builder's
   * `vcn_<index>` label for display only — defaults to identity so existing
   * callers/tests that don't pass it keep seeing the raw id. Never applied to
   * `target.vcnId`, which stays the real id for selection/correlation.
   */
  getDisplayId?: (vcnId: string) => string;
}

const ERROR_STATUSES = new Set([
  "Rejected",
  "Faulted",
  "Invalid",
  "Blocked",
  "Expired",
  "NotSupported",
]);

const WARNING_STATUSES = new Set(["Unavailable", "SuspendedEVSE", "ConcurrentTx"]);

/**
 * Unwrap an OCPP message's body: `payload_full` (unredacted) takes priority,
 * then `payload_redacted`, falling back to the payload itself when neither
 * wrapper field is present. Mirrors `ocpp-log.tsx`'s existing expand logic.
 */
export function messagePayload(msg: OcppMessage): Record<string, unknown> {
  const raw = msg.payload;
  if (!raw || typeof raw !== "object") return {};
  const container = raw as Record<string, unknown>;
  const unwrapped = container.payload_full ?? container.payload_redacted ?? container;
  return unwrapped && typeof unwrapped === "object" ? (unwrapped as Record<string, unknown>) : {};
}

function extractStatus(body: Record<string, unknown>): string | null {
  if (typeof body.status === "string") return body.status;
  const idTagInfo = body.idTagInfo;
  if (idTagInfo && typeof idTagInfo === "object") {
    const status = (idTagInfo as Record<string, unknown>).status;
    if (typeof status === "string") return status;
  }
  return null;
}

/**
 * Classify a single OCPP message as an "error", a "warning", or neither
 * (`null`) — used both for the protocol-log row tag and the per-tab "Issues"
 * count.
 */
export function classifyMessage(msg: OcppMessage): "error" | "warning" | null {
  const raw = msg.payload;
  if (raw && typeof raw === "object" && (raw as Record<string, unknown>).message_type === "CALLERROR") {
    return "error";
  }
  const status = extractStatus(messagePayload(msg));
  if (status && ERROR_STATUSES.has(status)) return "error";
  if (status && WARNING_STATUSES.has(status)) return "warning";
  return null;
}

/** "none" | "{n} open" (live) | "{n} recorded" (run done). */
export function anomalyCountText(count: number, isDone: boolean): string {
  if (count === 0) return "none";
  return `${count} ${isDone ? "recorded" : "open"}`;
}

/** kW delta formatted with 1 decimal, trailing ".0" trimmed (e.g. "5", "4.7"). */
function formatKw(value: number): string {
  const fixed = value.toFixed(1);
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}

/**
 * `atS` = the message's timestamp minus `runStartMs`, in whole seconds, when
 * both are known; otherwise the snapshot's own `elapsedSeconds` (used for
 * anomalies that aren't backed by a single timestamped message).
 */
function resolveAtS(
  timestamp: string | undefined,
  runStartMs: number | null,
  fallback: number,
): number {
  if (timestamp && runStartMs !== null) {
    const t = new Date(timestamp).getTime();
    if (!Number.isNaN(t)) return Math.max(0, Math.round((t - runStartMs) / 1000));
  }
  return fallback;
}

interface LatestMessage {
  timestamp: string;
  detail: string;
}

/**
 * Build the Anomalies list from the current snapshot and message stream.
 * Ordering is fixed: fleet-scoped rows first, then per-VCN failures, then
 * warnings — never resorted by tone or timestamp.
 *
 * Makes one pass over `messages` to build the per-VCN latest-Faulted and
 * latest-Rejected maps — no nested scans per VCN.
 */
export function buildAnomalies({
  snapshot,
  messages,
  runStartMs,
  vcnModel,
  getDisplayId,
}: BuildAnomaliesInput): Anomaly[] {
  const { aggregates, vcns, elapsedSeconds } = snapshot;
  const toLabel = getDisplayId ?? ((id: string) => id);

  // ---- One pass over messages: latest Faulted / Rejected / protocol-error per VCN ----
  const latestFaulted = new Map<string, LatestMessage>();
  const latestRejected = new Map<string, LatestMessage>();
  // Catches CALLERROR frames and other CSMS-level rejections (e.g. a BootNotification
  // or StatusNotification a vendor CSMS refuses with "Unknown charge box") that never
  // move vcn.state to "error" — the VCN's own lifecycle is untouched when the CSMS,
  // not the simulated vehicle, is what rejected the message.
  const latestProtocolError = new Map<string, LatestMessage>();

  for (const msg of messages) {
    if (msg.messageType === "StatusNotification.req") {
      const body = messagePayload(msg);
      if (body.status === "Faulted") {
        const errorCode = typeof body.errorCode === "string" ? body.errorCode : "";
        const prev = latestFaulted.get(msg.vcnId);
        if (!prev || new Date(msg.timestamp).getTime() >= new Date(prev.timestamp).getTime()) {
          latestFaulted.set(msg.vcnId, { timestamp: msg.timestamp, detail: errorCode });
        }
        continue;
      }
    } else if (msg.messageType === "SetChargingProfile.conf") {
      const body = messagePayload(msg);
      if (body.status === "Rejected") {
        const prev = latestRejected.get(msg.vcnId);
        if (!prev || new Date(msg.timestamp).getTime() >= new Date(prev.timestamp).getTime()) {
          latestRejected.set(msg.vcnId, { timestamp: msg.timestamp, detail: "SetChargingProfile" });
        }
        continue;
      }
    }

    if (classifyMessage(msg) === "error") {
      const body = messagePayload(msg);
      const code =
        typeof body.errorCode === "string"
          ? body.errorCode
          : extractStatus(body) ?? "Error";
      const action = msg.messageType.replace(/\.(req|conf)$/, "");
      const prev = latestProtocolError.get(msg.vcnId);
      if (!prev || new Date(msg.timestamp).getTime() >= new Date(prev.timestamp).getTime()) {
        latestProtocolError.set(msg.vcnId, { timestamp: msg.timestamp, detail: `${action}: ${code}` });
      }
    }
  }

  // ---- Fleet-scoped rows ----
  const fleetRows: Anomaly[] = [];

  const metered = aggregates.totalMeterPowerKw;
  if (metered !== null && vcns.length >= 2) {
    const limit = aggregates.totalSetpointKw;
    const over = metered - limit;
    const threshold = limit * 0.005;
    if (over > threshold) {
      fleetRows.push({
        key: "fleet:above-limit",
        label: "fleet",
        tone: "warn",
        what: "Above limit",
        detail: `+${formatKw(over)} kW`,
        atS: elapsedSeconds,
        target: { kind: "power" },
      });
    }
  }

  if (aggregates.backpressureEventCount > 0) {
    fleetRows.push({
      key: "fleet:backpressure",
      label: "fleet",
      tone: "warn",
      what: "CSMS backpressure",
      detail: `${aggregates.backpressureEventCount} events, the CSMS may not be keeping up`,
      atS: elapsedSeconds,
      target: { kind: "power" },
    });
  }

  // ---- Fail rows: Faulted/Error, Profile rejected ----
  const failRows: Anomaly[] = [];

  // VCNs already covered by the state==="error" loop below must not also get a
  // second, duplicate row out of the standalone latestProtocolError loop further
  // down — a boot-time CALLERROR now both flips vcn.state to "error" AND is
  // recorded in latestProtocolError.
  const coveredByStateError = new Set<string>();

  for (const vcn of vcns) {
    if (vcn.state !== "error") continue;
    coveredByStateError.add(vcn.vcnId);
    const faulted = latestFaulted.get(vcn.vcnId);
    const protocolError = latestProtocolError.get(vcn.vcnId);
    if (faulted) {
      failRows.push({
        key: `vcn:${vcn.vcnId}:faulted`,
        label: toLabel(vcn.vcnId),
        tone: "fail",
        what: "Faulted",
        detail: faulted.detail,
        atS: resolveAtS(faulted.timestamp, runStartMs, elapsedSeconds),
        target: { kind: "vcn", vcnId: vcn.vcnId },
      });
    } else if (protocolError) {
      failRows.push({
        key: `vcn:${vcn.vcnId}:protocol-error`,
        label: toLabel(vcn.vcnId),
        tone: "fail",
        what: "Rejected",
        detail: protocolError.detail,
        atS: resolveAtS(protocolError.timestamp, runStartMs, elapsedSeconds),
        target: { kind: "vcn", vcnId: vcn.vcnId },
      });
    } else {
      failRows.push({
        key: `vcn:${vcn.vcnId}:error`,
        label: toLabel(vcn.vcnId),
        tone: "fail",
        what: "Error",
        detail: vcn.errorReason ?? `${vcn.errorCount} errors`,
        atS: elapsedSeconds,
        target: { kind: "vcn", vcnId: vcn.vcnId },
      });
    }
  }

  for (const [vcnId, rejected] of latestRejected) {
    failRows.push({
      key: `vcn:${vcnId}:profile-rejected`,
      label: toLabel(vcnId),
      tone: "fail",
      what: "Profile rejected",
      detail: rejected.detail,
      atS: resolveAtS(rejected.timestamp, runStartMs, elapsedSeconds),
      target: { kind: "vcn", vcnId },
    });
  }

  // CALLERROR / CSMS-level rejections (e.g. "Unknown charge box") for VCNs whose
  // own lifecycle state never reflected the rejection (mid-session SetChargingProfile
  // or similar cases that don't flip vcn.state to "error"). Boot-time rejections are
  // already covered above via coveredByStateError.
  for (const [vcnId, rejected] of latestProtocolError) {
    if (coveredByStateError.has(vcnId)) continue;
    failRows.push({
      key: `vcn:${vcnId}:protocol-error`,
      label: toLabel(vcnId),
      tone: "fail",
      what: "Rejected",
      detail: rejected.detail,
      atS: resolveAtS(rejected.timestamp, runStartMs, elapsedSeconds),
      target: { kind: "vcn", vcnId },
    });
  }

  // ---- Warn rows: Offline, Over their limit (grouped) ----
  const warnRows: Anomaly[] = [];

  for (const vcn of vcns) {
    if (vcn.state !== "offline") continue;
    warnRows.push({
      key: `vcn:${vcn.vcnId}:offline`,
      label: toLabel(vcn.vcnId),
      tone: "warn",
      what: "Offline",
      detail: "no heartbeat 30 s",
      atS: elapsedSeconds,
      target: { kind: "vcn", vcnId: vcn.vcnId },
    });
  }

  const overLimitVcns = vcns.filter((vcn) => {
    if (vcn.state !== "active") return false;
    const limit = vcn.setpointKw;
    if (!(limit > 0)) return false;
    const metered = vcn.meterPowerKw ?? vcn.powerKw;
    const over = metered - limit;
    const threshold = Math.max(0.1, limit * 0.05);
    return over > threshold;
  });

  if (overLimitVcns.length > 0) {
    let detail = "over their own limit";
    let target: AnomalyTarget = { kind: "power" };

    if (vcnModel) {
      const counts = new Map<string, number>();
      for (const vcn of overLimitVcns) {
        const model = vcnModel.get(vcn.vcnId);
        if (!model) continue;
        counts.set(model, (counts.get(model) ?? 0) + 1);
      }
      let topModel: string | null = null;
      let topCount = 0;
      for (const [model, count] of counts) {
        if (count > topCount) {
          topModel = model;
          topCount = count;
        }
      }
      if (topModel) {
        detail = `${topCount} are ${topModel}`;
        target = { kind: "group", model: topModel };
      }
    }

    warnRows.push({
      key: "group:over-limit",
      label: `${overLimitVcns.length} VCNs`,
      tone: "warn",
      what: "Over their limit",
      detail,
      atS: elapsedSeconds,
      target,
    });
  }

  return [...fleetRows, ...failRows, ...warnRows];
}

/**
 * Protocol-log tab category for a message: "profiles" (SetChargingProfile /
 * ClearChargingProfile), "meter" (MeterValues), or `null` for everything
 * else (counted only under "All"/"Issues").
 */
export function messageCategory(msg: OcppMessage): "profiles" | "meter" | null {
  const type = msg.messageType;
  if (type.startsWith("SetChargingProfile") || type.startsWith("ClearChargingProfile")) return "profiles";
  if (type.startsWith("MeterValues")) return "meter";
  return null;
}

/**
 * The protocol-log row's "Value" column text. Never converts amperes to
 * kilowatts — an ampere-denominated SetChargingProfile limit shows "x A",
 * a watt-denominated one "x.xx kW" (project policy).
 */
export function messageValue(msg: OcppMessage): string {
  const body = messagePayload(msg);
  const type = msg.messageType;

  if (type.startsWith("MeterValues")) {
    const meterValues = Array.isArray(body.meterValue) ? (body.meterValue as unknown[]) : [];
    for (const mv of meterValues) {
      if (!mv || typeof mv !== "object") continue;
      const sampled = (mv as Record<string, unknown>).sampledValue;
      if (!Array.isArray(sampled)) continue;
      for (const sv of sampled) {
        if (!sv || typeof sv !== "object") continue;
        const entry = sv as Record<string, unknown>;
        if (entry.measurand === "Power.Active.Import") {
          const raw = Number(entry.value);
          if (!Number.isNaN(raw)) return `${(raw / 1000).toFixed(2)} kW`;
        }
      }
    }
    return "";
  }

  if (type.startsWith("SetChargingProfile.req")) {
    const profile = body.csChargingProfiles;
    const schedule =
      profile && typeof profile === "object"
        ? (profile as Record<string, unknown>).chargingSchedule
        : null;
    if (schedule && typeof schedule === "object") {
      const scheduleRec = schedule as Record<string, unknown>;
      const unit = scheduleRec.chargingRateUnit;
      const periods = scheduleRec.chargingSchedulePeriod;
      const firstPeriod =
        Array.isArray(periods) && periods.length > 0 && typeof periods[0] === "object"
          ? (periods[0] as Record<string, unknown>)
          : null;
      const limit = firstPeriod ? firstPeriod.limit : null;
      if (typeof limit === "number") {
        if (unit === "A") return `${limit} A`;
        if (unit === "W") return `${(limit / 1000).toFixed(2)} kW`;
      }
    }
    return "";
  }

  if (type.startsWith("StatusNotification")) {
    const status = typeof body.status === "string" ? body.status : "";
    const errorCode = typeof body.errorCode === "string" ? body.errorCode : "";
    if (!status) return "";
    return errorCode && errorCode !== "NoError" ? `${status}, ${errorCode}` : status;
  }

  const status = extractStatus(body);
  return status ?? "";
}
