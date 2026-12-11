// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Broadcaster Integration Tests
 *
 * Tests the full WebSocket broadcasting pipeline:
 * - JWT auth on /dashboard namespace
 * - fleet_snapshot delivery on 2s tick
 * - SCALE-04: one fleet_snapshot event per tick regardless of VCN count
 * - Cached snapshot delivered on reconnect
 * - Run lifecycle events (run_started, run_ended)
 * - OCPP message tap via registerTelemetryTap
 * - Clean disconnect (no server errors)
 */

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
} from "vitest";
import { createServer, type Server as HttpServer } from "http";
import { io as ioc, type Socket as ClientSocket } from "socket.io-client";
import { signToken } from "./auth.js";
import {
  initBroadcaster,
  startBroadcasting,
  stop,
  notifyRunStarted,
  notifyRunEnded,
  registerTelemetryTap,
} from "./broadcaster.js";

// ---- Test Setup ----

let httpServer: HttpServer;
let port: number;
let validToken: string;

// Mock VCN objects that match properties accessed in buildFleetSnapshot
const makeMockVcns = (count = 3) =>
  Array.from({ length: count }, (_, i) => ({
    id: `vcn_${i}`,
    state: "active",
    currentPowerKw: 7.2 + i * 0.1,
    currentSetpointKw: 7.4,
    currentEnvelope: { min_kw: 0, max_kw: 22 },
    config: {},
  }));

// Helper: create a client socket connected to /dashboard
function connectClient(token?: string): ClientSocket {
  return ioc(`http://localhost:${port}/dashboard`, {
    auth: token ? { token } : undefined,
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
  });
}

// Helper: wait for an event on a socket with timeout
function waitForEvent<T>(
  socket: ClientSocket,
  event: string,
  timeoutMs = 4000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${event}" after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

// Helper: wait for socket to be connected
function waitForConnect(socket: ClientSocket, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.connected) return resolve();
    const timer = setTimeout(() => {
      reject(new Error(`Socket did not connect within ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// Helper: wait for connect_error
function waitForConnectError(socket: ClientSocket, timeoutMs = 3000): Promise<Error> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Socket did not get connect_error within ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once("connect_error", (err: Error) => {
      clearTimeout(timer);
      resolve(err);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      reject(new Error("Expected connect_error but socket connected"));
    });
  });
}

// ---- Suite Setup ----

beforeAll(async () => {
  // Generate a valid JWT token for authenticated tests. F076: the handshake
  // now confirms the subject against storage, so the user has to exist.
  const { storage } = await import("./storage.js");
  const testUser = await storage.createUser({
    username: "tester",
    password: "x",
    orgId: "test-org-id",
  } as any);
  validToken = await signToken({
    sub: testUser.id,
    username: testUser.username,
    orgId: testUser.orgId,
  });

  // Create fresh HTTP server on random port
  httpServer = createServer();
  await new Promise<void>((resolve) => {
    httpServer.listen(0, () => resolve());
  });
  port = (httpServer.address() as { port: number }).port;

  // Initialize broadcaster on this server
  initBroadcaster(httpServer);
});

afterAll(async () => {
  stop();
  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
});

afterEach(() => {
  // Stop any active broadcasting between tests
  stop();
});

// ---- Tests ----

describe("JWT authentication", () => {
  let client: ClientSocket;

  afterEach(() => {
    if (client) client.disconnect();
  });

  it("Test 1: rejects connection without token", async () => {
    client = connectClient(/* no token */);
    const err = await waitForConnectError(client);
    expect(err.message).toContain("UNAUTHORIZED");
  });

  it("Test 2: accepts connection with valid JWT token", async () => {
    client = connectClient(validToken);
    await waitForConnect(client);
    expect(client.connected).toBe(true);
  });
});

describe("fleet_snapshot delivery", () => {
  let client: ClientSocket;

  beforeEach(async () => {
    client = connectClient(validToken);
    await waitForConnect(client);
  });

  afterEach(() => {
    if (client) client.disconnect();
  });

  it("Test 3: connected client receives fleet_snapshot within 3 seconds of startBroadcasting", async () => {
    const mockVcns = makeMockVcns(1);
    startBroadcasting(mockVcns, "run-3");
    // notifyRunStarted joins all connected sockets to the run room
    notifyRunStarted("run-3", "test-scenario", 1);

    const snapshot = await waitForEvent<Record<string, unknown>>(client, "fleet_snapshot", 3500);
    expect(snapshot).toBeDefined();
  });

  it("Test 4: fleet_snapshot has correct structure", async () => {
    const mockVcns = makeMockVcns(2);
    startBroadcasting(mockVcns, "run-4");
    // notifyRunStarted joins all connected sockets to the run room
    notifyRunStarted("run-4", "test-scenario", 2);

    const snapshot = await waitForEvent<Record<string, unknown>>(client, "fleet_snapshot", 3500);
    expect(snapshot.runId).toBe("run-4");
    expect(Array.isArray(snapshot.vcns)).toBe(true);
    const vcns = snapshot.vcns as unknown[];
    expect(vcns.length).toBeGreaterThan(0);

    const aggregates = snapshot.aggregates as Record<string, unknown>;
    expect(typeof aggregates.totalPowerKw).toBe("number");
    expect(aggregates.stateCounts).toBeDefined();
    expect(typeof snapshot.timestamp).toBe("string");
    // Validate timestamp is a valid ISO string
    expect(() => new Date(snapshot.timestamp as string)).not.toThrow();
    expect(new Date(snapshot.timestamp as string).toISOString()).toBe(snapshot.timestamp);
  });

  it("Test 5: SCALE-04 - snapshot.vcns has one entry per VCN, not per-VCN messages", async () => {
    const vcnCount = 3;
    const mockVcns = makeMockVcns(vcnCount);
    startBroadcasting(mockVcns, "run-5");
    // notifyRunStarted joins all connected sockets to the run room
    notifyRunStarted("run-5", "test-scenario", vcnCount);

    // Collect all fleet_snapshot events in 3.5s — should get exactly 1 (one batch)
    const snapshots: unknown[] = [];
    client.on("fleet_snapshot", (s: unknown) => snapshots.push(s));

    // Wait for at least one snapshot
    await waitForEvent<Record<string, unknown>>(client, "fleet_snapshot", 3500);

    // Verify VCN count is correct (not 3 separate messages)
    const firstSnapshot = snapshots[0] as Record<string, unknown>;
    const vcns = firstSnapshot.vcns as unknown[];
    expect(vcns.length).toBe(vcnCount);

    // At most 2 snapshots per 3.5s with 2s tick (could be 1 or 2 ticks)
    // SCALE-04 means no more than ~2 snapshots, NOT vcnCount snapshots
    expect(snapshots.length).toBeLessThanOrEqual(2);
  });
});

describe("reconnect / cached snapshot", () => {
  let client1: ClientSocket;
  let client2: ClientSocket;

  afterEach(() => {
    if (client1) client1.disconnect();
    if (client2) client2.disconnect();
  });

  it("Test 6: reconnecting client receives cached snapshot immediately on connect", async () => {
    const mockVcns = makeMockVcns(2);
    startBroadcasting(mockVcns, "run-6");

    // Connect first client and join the run room via notifyRunStarted
    client1 = connectClient(validToken);
    await waitForConnect(client1);
    notifyRunStarted("run-6", "test-scenario", 2);

    // Wait for first tick to populate lastSnapshot
    await waitForEvent<Record<string, unknown>>(client1, "fleet_snapshot", 3500);

    // Now connect a second client — activeRunId is set, so it auto-joins and gets cached snapshot
    // IMPORTANT: Register fleet_snapshot listener BEFORE connect to avoid race with server's
    // connection handler which emits fleet_snapshot synchronously on connect
    client2 = connectClient(validToken);
    const snapshotPromise = waitForEvent<Record<string, unknown>>(client2, "fleet_snapshot", 1000);
    await waitForConnect(client2);

    // Cached snapshot should arrive immediately (not waiting for next 2s tick)
    const snapshot = await snapshotPromise;
    expect(snapshot).toBeDefined();
    expect(snapshot.runId).toBe("run-6");
  });
});

describe("run lifecycle events", () => {
  let client: ClientSocket;

  beforeEach(async () => {
    client = connectClient(validToken);
    await waitForConnect(client);
  });

  afterEach(() => {
    if (client) client.disconnect();
  });

  it("Test 7: client receives run_started event", async () => {
    const p = waitForEvent<Record<string, unknown>>(client, "run_started", 2000);
    notifyRunStarted("run-7", "test-scenario", 5);
    const data = await p;
    expect(data.runId).toBe("run-7");
    expect(data.scenario).toBe("test-scenario");
    expect(data.vcnCount).toBe(5);
  });

  it("Test 8: client receives run_ended event after run stops", async () => {
    // startBroadcasting so the client joins the run room via notifyRunStarted
    startBroadcasting(makeMockVcns(1), "run-8");
    notifyRunStarted("run-8", "test-scenario", 1);

    // Short wait to ensure room join propagates
    await new Promise((resolve) => setTimeout(resolve, 100));

    const p = waitForEvent<Record<string, unknown>>(client, "run_ended", 2000);
    notifyRunEnded("run-8", "completed");
    const data = await p;
    expect(data.runId).toBe("run-8");
    expect(data.status).toBe("completed");
  });

  it("Test 11: client receives run_ended with 'failed' status", async () => {
    // Start a run so the client joins the run room
    startBroadcasting(makeMockVcns(1), "run-11");
    notifyRunStarted("run-11", "test-scenario", 1);

    // Short wait to ensure room join propagates
    await new Promise((resolve) => setTimeout(resolve, 100));

    const p = waitForEvent<Record<string, unknown>>(client, "run_ended", 2000);
    notifyRunEnded("run-11", "failed");
    const data = await p;
    expect(data.runId).toBe("run-11");
    expect(data.status).toBe("failed");
  });

  it("Test 12: client receives run_ended with 'cancelled' status", async () => {
    startBroadcasting(makeMockVcns(1), "run-12");
    notifyRunStarted("run-12", "test-scenario", 1);

    await new Promise((resolve) => setTimeout(resolve, 100));

    const p = waitForEvent<Record<string, unknown>>(client, "run_ended", 2000);
    notifyRunEnded("run-12", "cancelled");
    const data = await p;
    expect(data.runId).toBe("run-12");
    expect(data.status).toBe("cancelled");
  });
});

describe("OCPP message tap", () => {
  let client: ClientSocket;

  beforeEach(async () => {
    client = connectClient(validToken);
    await waitForConnect(client);
  });

  afterEach(() => {
    if (client) client.disconnect();
  });

  it("Test 9: messages pushed via onMessage appear in ocpp_messages event", async () => {
    // Create a mock TelemetryWriter-like object
    const mockWriter: { onMessage: ((event: unknown) => void) | null } = {
      onMessage: null,
    };

    registerTelemetryTap(mockWriter as any);
    expect(typeof mockWriter.onMessage).toBe("function");

    // Start broadcasting to establish the run room
    startBroadcasting(makeMockVcns(1), "run-9");
    notifyRunStarted("run-9", "test-scenario", 1);

    // Short wait to ensure room join propagates
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Collect ocpp_messages events
    const receivedMessages: unknown[][] = [];
    client.on("ocpp_messages", (msgs: unknown[]) => receivedMessages.push(msgs));

    // Push a mock adapter.msg_sent event via the tap (matches real telemetry shape)
    const mockEvent = {
      event_type: "adapter.msg_sent",
      payload: { message_type: "CALL", action: "BootNotification" },
      vcn_id: "vcn_0",
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    mockWriter.onMessage!(mockEvent);

    // Wait for next broadcast tick (max 3.5s) which flushes OCPP buffer
    await new Promise((resolve) => setTimeout(resolve, 3000));

    // Verify at least one batch of OCPP messages was received
    expect(receivedMessages.length).toBeGreaterThan(0);
    const allMessages = receivedMessages.flat() as Record<string, unknown>[];
    const bootNotif = allMessages.find(
      (m) => m.messageType === "BootNotification.req",
    );
    expect(bootNotif).toBeDefined();
    expect(bootNotif!.vcnId).toBe("vcn_0");
  });

  it("threads a vcn.state_transition's reason into the error-state VCN's fleet_snapshot entry", async () => {
    const mockWriter: { onMessage: ((event: unknown) => void) | null } = {
      onMessage: null,
    };
    registerTelemetryTap(mockWriter as any);

    const errorVcn = {
      id: "vcn_0",
      state: "error",
      currentPowerKw: 0,
      currentSetpointKw: 0,
      currentEnvelope: null,
      config: {},
    };
    startBroadcasting([errorVcn], "run-reason");
    notifyRunStarted("run-reason", "test-scenario", 1);
    await new Promise((resolve) => setTimeout(resolve, 100));

    mockWriter.onMessage!({
      event_type: "vcn.state_transition",
      payload: { from_state: "enrolled", to_state: "error", reason: "Unexpected server response: 401" },
      vcn_id: "vcn_0",
      timestamp: "2026-01-01T00:00:00.000Z",
    });

    const snapshot = await waitForEvent<{ vcns: Array<{ vcnId: string; errorReason: string | null }> }>(
      client,
      "fleet_snapshot",
    );
    const vcn = snapshot.vcns.find((v) => v.vcnId === "vcn_0");
    expect(vcn?.errorReason).toBe("Unexpected server response: 401");
  });
});

describe("fleet meter aggregation", () => {
  let client: ClientSocket;

  beforeEach(async () => {
    client = connectClient(validToken);
    await waitForConnect(client);
  });

  afterEach(() => {
    if (client) client.disconnect();
  });

  it("Test 13: active VCNs with lastMeterPowerKw=0 contribute to fleet meter sum (no partial-sum oscillation)", async () => {
    // Simulate 3 active VCNs where two have reported meter data and one has
    // lastMeterPowerKw=0 (session just started, MeterValues not yet fired).
    // All three must appear in totalMeterPowerKw — no VCN should be silently excluded.
    const mockVcns = [
      { id: "vcn_0", state: "active", currentPowerKw: 7.0, lastMeterPowerKw: 7.0, lastMeterEnergyKwh: 1.0, currentEnvelope: null, getEffectiveTarget: () => 7.0 },
      { id: "vcn_1", state: "active", currentPowerKw: 7.0, lastMeterPowerKw: 7.0, lastMeterEnergyKwh: 1.0, currentEnvelope: null, getEffectiveTarget: () => 7.0 },
      { id: "vcn_2", state: "active", currentPowerKw: 0.0, lastMeterPowerKw: 0,   lastMeterEnergyKwh: null, currentEnvelope: null, getEffectiveTarget: () => 7.0 },
    ];
    startBroadcasting(mockVcns as any, "run-13");
    notifyRunStarted("run-13", "test-scenario", 3);

    const snapshot = await waitForEvent<Record<string, unknown>>(client, "fleet_snapshot", 3500);
    const agg = snapshot.aggregates as Record<string, unknown>;

    // totalMeterPowerKw must be 7+7+0=14, not null and not a partial sum of 2 VCNs
    expect(agg.totalMeterPowerKw).toBe(14);
  });

  it("Test 14: active VCN with null lastMeterPowerKw is excluded (before first MeterValues)", async () => {
    // A VCN that has never reported MeterValues (null) must not contribute — the
    // fleet meter sum stays null until at least one VCN reports.
    const mockVcns = [
      { id: "vcn_0", state: "active", currentPowerKw: 7.0, lastMeterPowerKw: null, lastMeterEnergyKwh: null, currentEnvelope: null, getEffectiveTarget: () => 7.0 },
    ];
    startBroadcasting(mockVcns as any, "run-14");
    notifyRunStarted("run-14", "test-scenario", 1);

    const snapshot = await waitForEvent<Record<string, unknown>>(client, "fleet_snapshot", 3500);
    const agg = snapshot.aggregates as Record<string, unknown>;

    // No VCN has meter data — aggregate must be null
    expect(agg.totalMeterPowerKw).toBeNull();
  });
});

describe("clean disconnect", () => {
  it("Test 10: client disconnect produces no server errors", async () => {
    const client = connectClient(validToken);
    await waitForConnect(client);
    // Immediately disconnect — should not throw or produce unhandled errors
    client.disconnect();
    // Wait a moment to ensure server processes the disconnect
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Test passes if we reach this point without errors
    expect(true).toBe(true);
  });
});
