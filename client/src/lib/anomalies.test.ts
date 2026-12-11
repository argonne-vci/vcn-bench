// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * anomalies.test.ts — Phase 49 Plan 06 Task 1 (DASH-01).
 *
 * Pins buildAnomalies/anomalyCountText/classifyMessage/messagePayload to the
 * behavior in 49-06-PLAN.md's Task 1 <behavior> block.
 */
import { describe, it, expect } from "vitest";
import {
  buildAnomalies,
  anomalyCountText,
  classifyMessage,
  messagePayload,
  messageValue,
  messageCategory,
  type BuildAnomaliesInput,
} from "./anomalies";
import type { FleetSnapshot, OcppMessage, VcnStateSlice } from "@/types/dashboard";

function makeVcn(overrides: Partial<VcnStateSlice> = {}): VcnStateSlice {
  return {
    vcnId: "vcn_001",
    state: "active",
    powerKw: 1,
    meterPowerKw: 1,
    energyKwh: 0.1,
    setpointKw: 1,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
    errorReason: null,
    cohortIndex: null,
    ...overrides,
  };
}

function makeSnapshot(vcns: VcnStateSlice[], overrides: Partial<FleetSnapshot["aggregates"]> = {}): FleetSnapshot {
  return {
    runId: "run_001",
    status: "running",
    elapsedSeconds: 42,
    currentPhase: "executing",
    vcns,
    aggregates: {
      totalPowerKw: 0,
      totalMeterPowerKw: 0,
      totalSetpointKw: 0,
      avgTrackingError: 0,
      stateCounts: {},
      enrolledCount: vcns.length,
      totalCount: vcns.length,
      backpressureEventCount: 0,
      ...overrides,
    },
    timestamp: new Date(0).toISOString(),
  };
}

function makeMessage(overrides: Partial<OcppMessage> = {}): OcppMessage {
  return {
    vcnId: "vcn_001",
    direction: "sent",
    messageType: "Heartbeat.req",
    timestamp: new Date(0).toISOString(),
    payload: {},
    ...overrides,
  };
}

function build(input: Partial<BuildAnomaliesInput> & { snapshot: FleetSnapshot }) {
  return buildAnomalies({ messages: [], runStartMs: null, ...input });
}

describe("messagePayload", () => {
  it("unwraps payload_full first", () => {
    const msg = makeMessage({ payload: { payload_full: { status: "Accepted" }, payload_redacted: { status: "X" } } });
    expect(messagePayload(msg)).toEqual({ status: "Accepted" });
  });

  it("falls back to payload_redacted, then the payload itself", () => {
    const msg = makeMessage({ payload: { payload_redacted: { status: "Redacted" } } });
    expect(messagePayload(msg)).toEqual({ status: "Redacted" });

    const plain = makeMessage({ payload: { status: "Plain" } });
    expect(messagePayload(plain)).toEqual({ status: "Plain" });
  });
});

describe("classifyMessage", () => {
  it("classifies SetChargingProfile.conf Rejected as error", () => {
    const msg = makeMessage({
      messageType: "SetChargingProfile.conf",
      payload: { payload_full: { status: "Rejected" } },
    });
    expect(classifyMessage(msg)).toBe("error");
  });

  it("classifies Authorize.conf with idTagInfo.status Invalid as error", () => {
    const msg = makeMessage({
      messageType: "Authorize.conf",
      payload: { payload_full: { idTagInfo: { status: "Invalid" } } },
    });
    expect(classifyMessage(msg)).toBe("error");
  });

  it("classifies StatusNotification.req Unavailable as warning", () => {
    const msg = makeMessage({
      messageType: "StatusNotification.req",
      payload: { payload_full: { status: "Unavailable" } },
    });
    expect(classifyMessage(msg)).toBe("warning");
  });

  it("classifies MeterValues.req as null", () => {
    const msg = makeMessage({
      messageType: "MeterValues.req",
      payload: { payload_full: { meterValue: [] } },
    });
    expect(classifyMessage(msg)).toBeNull();
  });
});

describe("anomalyCountText", () => {
  it("renders none / open / recorded", () => {
    expect(anomalyCountText(0, false)).toBe("none");
    expect(anomalyCountText(3, false)).toBe("3 open");
    expect(anomalyCountText(3, true)).toBe("3 recorded");
  });
});

describe("buildAnomalies — fleet Above limit", () => {
  it("yields a warn row when fleet metered is more than 0.5% over the limit", () => {
    const vcns = [makeVcn({ vcnId: "a" }), makeVcn({ vcnId: "b" }), makeVcn({ vcnId: "c" }), makeVcn({ vcnId: "d" })];
    const snapshot = makeSnapshot(vcns, { totalMeterPowerKw: 105, totalSetpointKw: 100 });
    const anomalies = build({ snapshot });
    expect(anomalies).toContainEqual(
      expect.objectContaining({ label: "fleet", what: "Above limit", detail: "+5 kW", tone: "warn" }),
    );
  });

  it("yields no row within 0.5% tolerance", () => {
    const vcns = [makeVcn({ vcnId: "a" }), makeVcn({ vcnId: "b" })];
    const snapshot = makeSnapshot(vcns, { totalMeterPowerKw: 100.4, totalSetpointKw: 100 });
    const anomalies = build({ snapshot });
    expect(anomalies.some((a) => a.what === "Above limit")).toBe(false);
  });

  it("never fires the fleet row for a single-VCN snapshot", () => {
    const vcns = [makeVcn({ vcnId: "a" })];
    const snapshot = makeSnapshot(vcns, { totalMeterPowerKw: 105, totalSetpointKw: 100 });
    const anomalies = build({ snapshot });
    expect(anomalies.some((a) => a.what === "Above limit")).toBe(false);
  });
});

describe("buildAnomalies — CSMS backpressure", () => {
  it("yields a fleet warn row with an events detail", () => {
    const vcns = [makeVcn()];
    const snapshot = makeSnapshot(vcns, { backpressureEventCount: 3 });
    const anomalies = build({ snapshot });
    expect(anomalies).toContainEqual(
      expect.objectContaining({
        label: "fleet",
        what: "CSMS backpressure",
        detail: "3 events, the CSMS may not be keeping up",
        tone: "warn",
      }),
    );
  });
});

describe("buildAnomalies — Faulted / Error", () => {
  it("yields a Faulted row when the error-state VCN has a matching StatusNotification.req", () => {
    const vcns = [makeVcn({ vcnId: "vcn_err", state: "error", errorCount: 2 })];
    const snapshot = makeSnapshot(vcns);
    const messages = [
      makeMessage({
        vcnId: "vcn_err",
        messageType: "StatusNotification.req",
        payload: { payload_full: { status: "Faulted", errorCode: "GroundFailure" } },
      }),
    ];
    const anomalies = build({ snapshot, messages });
    expect(anomalies).toContainEqual(
      expect.objectContaining({ label: "vcn_err", what: "Faulted", detail: "GroundFailure", tone: "fail" }),
    );
  });

  it("yields an Error row with the error count when no Faulted message exists and no errorReason is set", () => {
    const vcns = [makeVcn({ vcnId: "vcn_err", state: "error", errorCount: 2 })];
    const snapshot = makeSnapshot(vcns);
    const anomalies = build({ snapshot });
    expect(anomalies).toContainEqual(
      expect.objectContaining({ label: "vcn_err", what: "Error", detail: "2 errors", tone: "fail" }),
    );
  });

  it("yields an Error row with the real errorReason (e.g. a WebSocket-level rejection) instead of the error count when present", () => {
    const vcns = [
      makeVcn({
        vcnId: "vcn_err",
        state: "error",
        errorCount: 0,
        errorReason: "Unexpected server response: 401",
      }),
    ];
    const snapshot = makeSnapshot(vcns);
    const anomalies = build({ snapshot });
    expect(anomalies).toContainEqual(
      expect.objectContaining({
        label: "vcn_err",
        what: "Error",
        detail: "Unexpected server response: 401",
        tone: "fail",
      }),
    );
  });

  it("uses getDisplayId for the label but keeps the real vcnId as the selection target", () => {
    const vcns = [makeVcn({ vcnId: "vcn_de07e691", state: "error", errorCount: 1 })];
    const snapshot = makeSnapshot(vcns);
    const anomalies = build({
      snapshot,
      getDisplayId: (id) => (id === "vcn_de07e691" ? "vcn_4" : id),
    });
    expect(anomalies).toContainEqual(
      expect.objectContaining({
        label: "vcn_4",
        target: { kind: "vcn", vcnId: "vcn_de07e691" },
      }),
    );
  });
});

describe("buildAnomalies — Profile rejected", () => {
  it("dedupes two Rejected messages from one VCN into a single row", () => {
    const vcns = [makeVcn({ vcnId: "vcn_rej" })];
    const snapshot = makeSnapshot(vcns);
    const messages = [
      makeMessage({
        vcnId: "vcn_rej",
        messageType: "SetChargingProfile.conf",
        timestamp: new Date(1000).toISOString(),
        payload: { payload_full: { status: "Rejected" } },
      }),
      makeMessage({
        vcnId: "vcn_rej",
        messageType: "SetChargingProfile.conf",
        timestamp: new Date(2000).toISOString(),
        payload: { payload_full: { status: "Rejected" } },
      }),
    ];
    const anomalies = build({ snapshot, messages });
    const rejectedRows = anomalies.filter((a) => a.what === "Profile rejected");
    expect(rejectedRows).toHaveLength(1);
    expect(rejectedRows[0].label).toBe("vcn_rej");
  });
});

describe("buildAnomalies — Protocol error (CALLERROR)", () => {
  it("yields a Rejected row for a CALLERROR even when vcn.state never left idle", () => {
    // A CSMS-level rejection (e.g. an "Unknown charge box" SecurityError) never
    // touches the simulated vehicle's own lifecycle state — it stays idle/enrolled.
    const vcns = [makeVcn({ vcnId: "vcn_unknown", state: "idle" })];
    const snapshot = makeSnapshot(vcns);
    const messages = [
      makeMessage({
        vcnId: "vcn_unknown",
        messageType: "StatusNotification.conf",
        payload: {
          message_type: "CALLERROR",
          payload_full: { errorCode: "SecurityError", errorDescription: "Unknown charge box." },
        },
      }),
    ];
    const anomalies = build({ snapshot, messages });
    expect(anomalies).toContainEqual(
      expect.objectContaining({
        label: "vcn_unknown",
        what: "Rejected",
        detail: "StatusNotification: SecurityError",
        tone: "fail",
      }),
    );
  });

  it("dedupes repeated CALLERROR frames from one VCN into a single row", () => {
    const vcns = [makeVcn({ vcnId: "vcn_unknown", state: "idle" })];
    const snapshot = makeSnapshot(vcns);
    const makeCallError = (timestamp: string) =>
      makeMessage({
        vcnId: "vcn_unknown",
        messageType: "StatusNotification.conf",
        timestamp,
        payload: {
          message_type: "CALLERROR",
          payload_full: { errorCode: "SecurityError", errorDescription: "Unknown charge box." },
        },
      });
    const messages = [makeCallError(new Date(1000).toISOString()), makeCallError(new Date(2000).toISOString())];
    const anomalies = build({ snapshot, messages });
    expect(anomalies.filter((a) => a.what === "Rejected")).toHaveLength(1);
  });
});

describe("buildAnomalies — Offline", () => {
  it("yields a warn Offline row", () => {
    const vcns = [makeVcn({ vcnId: "vcn_off", state: "offline" })];
    const snapshot = makeSnapshot(vcns);
    const anomalies = build({ snapshot });
    expect(anomalies).toContainEqual(
      expect.objectContaining({ label: "vcn_off", what: "Offline", tone: "warn" }),
    );
  });
});

describe("buildAnomalies — Over their limit (grouped)", () => {
  it("groups three active VCNs each over their own limit into one row", () => {
    const vcns = [
      makeVcn({ vcnId: "a", setpointKw: 7, meterPowerKw: 8 }),
      makeVcn({ vcnId: "b", setpointKw: 7, meterPowerKw: 8 }),
      makeVcn({ vcnId: "c", setpointKw: 7, meterPowerKw: 8 }),
    ];
    const snapshot = makeSnapshot(vcns);
    const anomalies = build({ snapshot });
    const grouped = anomalies.filter((a) => a.what === "Over their limit");
    expect(grouped).toHaveLength(1);
    expect(grouped[0].label).toBe("3 VCNs");
  });

  it("reports the majority model in detail and targets the group when a model map is given", () => {
    const vcns = [
      makeVcn({ vcnId: "a", setpointKw: 7, meterPowerKw: 8 }),
      makeVcn({ vcnId: "b", setpointKw: 7, meterPowerKw: 8 }),
      makeVcn({ vcnId: "c", setpointKw: 7, meterPowerKw: 8 }),
    ];
    const snapshot = makeSnapshot(vcns);
    const vcnModel = new Map([
      ["a", "Model X"],
      ["b", "Model X"],
      ["c", "Model Y"],
    ]);
    const anomalies = build({ snapshot, vcnModel });
    const grouped = anomalies.find((a) => a.what === "Over their limit");
    expect(grouped).toBeDefined();
    expect(grouped?.label).toBe("3 VCNs");
    expect(grouped?.detail).toBe("2 are Model X");
    expect(grouped?.target).toEqual({ kind: "group", model: "Model X" });
  });
});

describe("messageValue", () => {
  it("renders a MeterValues Power.Active.Import sample in kW", () => {
    const msg = makeMessage({
      messageType: "MeterValues.req",
      payload: {
        payload_full: {
          meterValue: [{ sampledValue: [{ measurand: "Power.Active.Import", value: "7380" }] }],
        },
      },
    });
    expect(messageValue(msg)).toBe("7.38 kW");
  });

  it("renders an ampere-denominated SetChargingProfile limit as A, never converted", () => {
    const msg = makeMessage({
      messageType: "SetChargingProfile.req",
      payload: {
        payload_full: {
          csChargingProfiles: {
            chargingSchedule: { chargingRateUnit: "A", chargingSchedulePeriod: [{ limit: 16 }] },
          },
        },
      },
    });
    expect(messageValue(msg)).toBe("16 A");
  });

  it("renders a watt-denominated SetChargingProfile limit in kW", () => {
    const msg = makeMessage({
      messageType: "SetChargingProfile.req",
      payload: {
        payload_full: {
          csChargingProfiles: {
            chargingSchedule: { chargingRateUnit: "W", chargingSchedulePeriod: [{ limit: 7400 }] },
          },
        },
      },
    });
    expect(messageValue(msg)).toBe("7.40 kW");
  });

  it("renders a StatusNotification Faulted status with its error code", () => {
    const msg = makeMessage({
      messageType: "StatusNotification.req",
      payload: { payload_full: { status: "Faulted", errorCode: "GroundFailure" } },
    });
    expect(messageValue(msg)).toBe("Faulted, GroundFailure");
  });

  it("renders a SetChargingProfile.conf Accepted status", () => {
    const msg = makeMessage({
      messageType: "SetChargingProfile.conf",
      payload: { payload_full: { status: "Accepted" } },
    });
    expect(messageValue(msg)).toBe("Accepted");
  });

  it("renders an empty string for Heartbeat.req", () => {
    const msg = makeMessage({ messageType: "Heartbeat.req", payload: { payload_full: {} } });
    expect(messageValue(msg)).toBe("");
  });
});

describe("messageCategory", () => {
  it("categorizes SetChargingProfile/ClearChargingProfile as profiles", () => {
    expect(messageCategory(makeMessage({ messageType: "SetChargingProfile.req" }))).toBe("profiles");
    expect(messageCategory(makeMessage({ messageType: "SetChargingProfile.conf" }))).toBe("profiles");
    expect(messageCategory(makeMessage({ messageType: "ClearChargingProfile.conf" }))).toBe("profiles");
  });

  it("categorizes MeterValues as meter", () => {
    expect(messageCategory(makeMessage({ messageType: "MeterValues.req" }))).toBe("meter");
  });

  it("categorizes everything else as null", () => {
    expect(messageCategory(makeMessage({ messageType: "Heartbeat.req" }))).toBeNull();
    expect(messageCategory(makeMessage({ messageType: "StatusNotification.req" }))).toBeNull();
  });
});

describe("buildAnomalies — ordering", () => {
  it("orders fleet rows, then fail rows, then warn rows", () => {
    const vcns = [
      makeVcn({ vcnId: "a" }),
      makeVcn({ vcnId: "b" }),
      makeVcn({ vcnId: "err", state: "error", errorCount: 1 }),
      makeVcn({ vcnId: "off", state: "offline" }),
    ];
    const snapshot = makeSnapshot(vcns, { totalMeterPowerKw: 105, totalSetpointKw: 100, backpressureEventCount: 1 });
    const anomalies = build({ snapshot });
    const kinds = anomalies.map((a) => (a.label === "fleet" ? "fleet" : a.tone));
    const firstNonFleet = kinds.findIndex((k) => k !== "fleet");
    expect(kinds.slice(0, firstNonFleet).every((k) => k === "fleet")).toBe(true);
    const failIdx = anomalies.findIndex((a) => a.tone === "fail");
    const warnIdx = anomalies.findIndex((a) => a.tone === "warn" && a.label !== "fleet");
    expect(failIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeGreaterThan(failIdx);
  });
});
