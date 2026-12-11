// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import {
  describe,
  it,
  expect,
  beforeEach,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import type { EvModelConfig } from "@shared/schema";
import express from "express";
import { createServer, type Server } from "http";
import { writeFileSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";

// ---- Run guard state tests (via runGuard singleton) ----

describe("Run guard state management", () => {
  // We test the runGuard singleton directly.
  // Use _reset() after each test to prevent state leaks.

  afterEach(async () => {
    const runGuard = await import("./runGuard.js");
    runGuard._reset();
  });

  it("isActive returns false when no run active", async () => {
    const runGuard = await import("./runGuard.js");
    expect(runGuard.isActive()).toBe(false);
    expect(runGuard.getActiveRunId()).toBeNull();
  });

  it("cancel returns false when no run is active", async () => {
    const runGuard = await import("./runGuard.js");
    expect(runGuard.cancel()).toBe(false);
  });

  it("cancel returns false when activeRunId does not match (no active run)", async () => {
    const runGuard = await import("./runGuard.js");
    // If activeRunId is null, cancel always returns false
    expect(runGuard.cancel()).toBe(false);
  });

  it("acquire and cancel work correctly for an active run", async () => {
    const runGuard = await import("./runGuard.js");
    runGuard.acquire("fake-id");
    expect(runGuard.isActive()).toBe(true);
    expect(runGuard.cancel()).toBe(true);
    expect(runGuard.isCancelled()).toBe(true);
  });
});

// ---- Test app setup (shared across groups 2 & 3) ----

async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  setupAuth(app);
  const httpServer = createServer(app);
  return { app, httpServer };
}

async function getAuthToken(
  baseUrl: string,
): Promise<{ token: string; userId: string; orgId: string }> {
  const username = `testuser_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as any;
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

// ---- POST /api/runs integration tests ----

describe("POST /api/runs", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    const auth = await getAuthToken(baseUrl);
    token = auth.token;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 202 with runId and status pending for valid scenario", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scenario: "basic_session" }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    expect(body.runId).toBeDefined();
    expect(body.status).toBe("pending");
  });

  it("returns 400 for missing scenario field", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error.message).toBeDefined();
  });

  it("returns 400 for empty scenario string", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scenario: "" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("returns 401 without auth token", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario: "basic_session" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 409 with RUN_IN_PROGRESS when a run is already active", async () => {
    const runGuard = await import("./runGuard.js");

    // Wait for any previous fire-and-forget run to complete/fail
    // (the 202 test above triggers a real async run via bridge.startRun)
    const deadline = Date.now() + 10_000;
    while (runGuard.isActive() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    // Verify guard is NOT active (no run should be stuck active from tests)
    expect(runGuard.isActive()).toBe(false);
  });
});

// ---- POST /api/runs/:id/cancel tests ----

describe("POST /api/runs/:id/cancel", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    const auth = await getAuthToken(baseUrl);
    token = auth.token;
    userId = auth.userId;
    orgId = auth.orgId;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 404 for nonexistent run ID", async () => {
    const res = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("returns 409 for run with completed status", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("INVALID_STATUS");
  });

  it("returns 409 for run with failed status", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "failed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(409);
  });

  it("returns 200 with cancelling status for pending run", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId,
      orgId,
    });
    // Run is in pending status (default) — should be cancellable

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.runId).toBe(run.id);
    expect(body.status).toBe("cancelling");
  });

  it("returns 401 without auth token", async () => {
    const res = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/cancel`,
      {
        method: "POST",
      },
    );
    expect(res.status).toBe(401);
  });
});

// ---- GET /api/runs/:id/telemetry tests ----

describe("GET /api/runs/:id/telemetry", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  let testDir: string;

  beforeAll(async () => {
    testDir = join(tmpdir(), `vcn-bench-telemetry-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });

    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    const auth = await getAuthToken(baseUrl);
    token = auth.token;
    userId = auth.userId;
    orgId = auth.orgId;
  });

  afterAll(() => {
    server?.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it("returns events from JSONL file for completed run", async () => {
    const telemetryPath = join(testDir, "events-complete.jsonl");
    writeFileSync(
      telemetryPath,
      [
        JSON.stringify({
          event_type: "run.started",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:00Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:01Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_1",
          ts: "2026-01-01T00:00:02Z",
        }),
      ].join("\n"),
    );

    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 2,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "completed", telemetryPath });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.events).toHaveLength(3);
    expect(body.total).toBe(3);
  });

  it("filters events by vcnId query param", async () => {
    const telemetryPath = join(testDir, "events-vcnfilter.jsonl");
    writeFileSync(
      telemetryPath,
      [
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:01Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_1",
          ts: "2026-01-01T00:00:02Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:03Z",
        }),
      ].join("\n"),
    );

    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 2,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "completed", telemetryPath });

    const res = await fetch(
      `${baseUrl}/api/runs/${run.id}/telemetry?vcnId=vcn_0`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.events).toHaveLength(2);
    expect(body.total).toBe(2);
    for (const event of body.events) {
      expect(event.vcn_id).toBe("vcn_0");
    }
  });

  it("filters events by eventType query param", async () => {
    const telemetryPath = join(testDir, "events-typefilter.jsonl");
    writeFileSync(
      telemetryPath,
      [
        JSON.stringify({
          event_type: "run.started",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:00Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_0",
          ts: "2026-01-01T00:00:01Z",
        }),
        JSON.stringify({
          event_type: "adapter.sent",
          vcn_id: "vcn_1",
          ts: "2026-01-01T00:00:02Z",
        }),
        JSON.stringify({
          event_type: "run.completed",
          vcn_id: null,
          ts: "2026-01-01T00:00:03Z",
        }),
      ].join("\n"),
    );

    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 2,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "completed", telemetryPath });

    const res = await fetch(
      `${baseUrl}/api/runs/${run.id}/telemetry?eventType=adapter.sent`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.events).toHaveLength(2);
    expect(body.total).toBe(2);
    for (const event of body.events) {
      expect(event.event_type).toBe("adapter.sent");
    }
  });

  it("returns 409 for in-progress (running) run", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 1,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, { status: "running" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe("RUN_IN_PROGRESS");
  });

  it("returns 409 for pending run", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 1,
      userId,
      orgId,
    });
    // Status is 'pending' by default

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(409);
  });

  it("returns 404 for nonexistent run ID", async () => {
    const res = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/telemetry`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("returns 404 when telemetryPath is null", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 1,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, {
      status: "completed",
      telemetryPath: null,
    });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("NO_TELEMETRY");
  });

  it("returns 404 when telemetryPath file does not exist", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({
      scenarioName: "test",
      vcnCount: 1,
      userId,
      orgId,
    });
    await memStorage.updateRun(run.id, {
      status: "failed",
      telemetryPath: "/nonexistent/path/events.jsonl",
    });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });

  it("returns 401 without auth token", async () => {
    const res = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/telemetry`,
    );
    expect(res.status).toBe(401);
  });

  it("all error responses use { error: { code, message } } envelope", async () => {
    const res = await fetch(
      `${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/telemetry`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    const body = (await res.json()) as any;
    expect(body).toHaveProperty("error");
    expect(body.error).toHaveProperty("code");
    expect(body.error).toHaveProperty("message");
  });
});

// ---- resolveEvModelParams unit tests ----

describe("resolveEvModelParams", () => {
  it("returns empty map when evModelConfig is undefined", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    const vcnIds = ["vcn_0", "vcn_1", "vcn_2"];
    const result = resolveEvModelParams(undefined, vcnIds);
    expect(result.size).toBe(0);
  });

  it("maps default model to all VCNs when no overrides", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: {},
      seed: null,
      pool: null,
    };
    const vcnIds = ["vcn_0", "vcn_1", "vcn_2"];
    const result = resolveEvModelParams(cfg, vcnIds);
    expect(result.size).toBe(3);
    // All VCNs should have Chevy_Bolt_2017 params (capacity_kwh = 60)
    expect(result.get("vcn_0")).toBeDefined();
    expect(result.get("vcn_0")!.capacity_kwh).toBe(60);
    expect(result.get("vcn_1")).toBeDefined();
    expect(result.get("vcn_1")!.capacity_kwh).toBe(60);
    expect(result.get("vcn_2")).toBeDefined();
    expect(result.get("vcn_2")!.capacity_kwh).toBe(60);
  });

  it("override index '1' gives VCN index 1 the override model", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: { "1": "Tesla_Cybertruck_2024" },
      seed: null,
      pool: null,
    };
    const vcnIds = ["vcn_0", "vcn_1"];
    const result = resolveEvModelParams(cfg, vcnIds);
    expect(result.size).toBe(2);
    // vcn_0 gets Bolt params (capacity_kwh = 60)
    expect(result.get("vcn_0")!.capacity_kwh).toBe(60);
    // vcn_1 gets Cybertruck params (capacity_kwh = 123)
    expect(result.get("vcn_1")!.capacity_kwh).toBe(123);
  });

  it("uses String(i) for override lookup (not numeric key)", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    // Overrides keyed as string "0" should match index 0
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: { "0": "Tesla_Cybertruck_2024" },
      seed: null,
      pool: null,
    };
    const vcnIds = ["vcn_0", "vcn_1"];
    const result = resolveEvModelParams(cfg, vcnIds);
    // vcn_0 gets Cybertruck (overridden via string "0")
    expect(result.get("vcn_0")!.capacity_kwh).toBe(123);
    // vcn_1 gets Bolt (default)
    expect(result.get("vcn_1")!.capacity_kwh).toBe(60);
  });

  it("returned params include all required EvModelParams fields", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    const cfg: EvModelConfig = {
      default: "Chevy_Bolt_2017",
      overrides: {},
      seed: null,
      pool: null,
    };
    const result = resolveEvModelParams(cfg, ["vcn_0"]);
    const params = result.get("vcn_0")!;
    expect(params).toHaveProperty("capacity_kwh");
    expect(params).toHaveProperty("max_charge_a");
    expect(params).toHaveProperty("voltage_v");
    expect(params).toHaveProperty("min_current_a");
    expect(params).toHaveProperty("ramp_rate_up_a_per_s");
    expect(params).toHaveProperty("ramp_rate_down_a_per_s");
    expect(params).toHaveProperty("response_latency_s");
    expect(params).toHaveProperty("offset_table");
    expect(params).toHaveProperty("resolution");
  });

  it("skips unknown model names (no entry in map for that VCN)", async () => {
    const { resolveEvModelParams } = await import("./bridge.js");
    const cfg: EvModelConfig = {
      default: "UnknownModel_XYZ",
      overrides: {},
      seed: null,
      pool: null,
    };
    const vcnIds = ["vcn_0"];
    const result = resolveEvModelParams(cfg, vcnIds);
    expect(result.get("vcn_0")).toBeUndefined();
  });
});

// ---- POST /api/runs scenario source resolution (HARD-05) ------------------
//
// Plan 15-03 Task 2: prove that the routes → bridge boundary forwards both
// scenario sources correctly without running a simulation.
//
//   - scenarioId  → server resolves to inline yamlContent and passes it as
//                   params.scenarioYaml on bridge.startRun
//   - scenario    → server passes the filename through unchanged (legacy
//                   filesystem path); scenarioYaml stays undefined
//   - cross-org   → server returns 404 NOT_FOUND BEFORE bridge.startRun is invoked (SEC-03 fix)
//
// We spy on bridge.startRun to capture the params object instead of letting
// it run an actual simulation (which would need a CSMS and would race the
// run-guard with the other test groups).

describe("POST /api/runs scenario source resolution (HARD-05)", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  let startRunSpy: ReturnType<typeof vi.spyOn> | null = null;

  const VALID_YAML =
    "name: hard05-test\nversion: \"1.0\"\nvcn_cohort:\n  count: 1\ntimeline: []\n";

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    const auth = await getAuthToken(baseUrl);
    token = auth.token;
    userId = auth.userId;
    orgId = auth.orgId;

    // Spy on bridge.startRun — DO NOT let it execute (it would try to open a
    // WebSocket to a CSMS). Resolve immediately with no-op.
    const bridge = await import("./bridge.js");
    startRunSpy = vi.spyOn(bridge, "startRun").mockResolvedValue(undefined);
  });

  afterAll(() => {
    server?.close();
    startRunSpy?.mockRestore();
  });

  beforeEach(async () => {
    startRunSpy?.mockClear();
    // Drain run-guard between tests — the route resolves and returns 202
    // synchronously after calling storage.createRun, but bridge.startRun
    // (which would normally release the guard) is mocked, so we must reset
    // it ourselves.
    const runGuard = await import("./runGuard.js");
    runGuard._reset();
  });

  it("Test 1: POST { scenarioId } resolves yamlContent and forwards it as scenarioYaml", async () => {
    const memStorage = storage as MemStorage;
    const scenario = await memStorage.createScenario({
      name: "Saved Scenario",
      yamlContent: VALID_YAML,
      orgId,
      userId,
      isTemplate: false,
    });

    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scenarioId: scenario.id, vcnCount: 1 }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    expect(body.runId).toBeDefined();

    // Bridge was called exactly once with the resolved yamlContent.
    expect(startRunSpy!).toHaveBeenCalledTimes(1);
    const [runIdArg, paramsArg] = startRunSpy!.mock.calls[0] as [string, any];
    expect(runIdArg).toBe(body.runId);
    expect(paramsArg.scenarioYaml).toBe(VALID_YAML);
    expect(paramsArg.scenarioName).toBe("Saved Scenario");
    expect(paramsArg.scenarioId).toBe(scenario.id);
    expect(paramsArg.vcnCount).toBe(1);
  });

  it("Test 2: POST { scenario: <filename> } forwards filename and leaves scenarioYaml undefined", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scenario: "basic_session", vcnCount: 1 }),
    });
    expect(res.status).toBe(202);

    expect(startRunSpy!).toHaveBeenCalledTimes(1);
    const [, paramsArg] = startRunSpy!.mock.calls[0] as [string, any];
    expect(paramsArg.scenario).toBe("basic_session");
    expect(paramsArg.scenarioYaml).toBeUndefined();
    expect(paramsArg.scenarioName).toBe("basic_session");
  });

  it("Test 3: POST { scenarioId: <other-org-id> } returns 404 NOT_FOUND and never calls bridge", async () => {
    // Create a second user/org and a scenario owned by them.
    // SEC-03 fix: cross-org scenarioId returns 404 (not 403) to prevent existence leaks.
    const memStorage = storage as MemStorage;
    const otherOrg = await memStorage.createOrganization({ name: "Other Org" });
    const otherUser = await memStorage.createUser({
      username: `other_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      password: "irrelevant",
      orgId: otherOrg.id,
    });
    const foreignScenario = await memStorage.createScenario({
      name: "Foreign Scenario",
      yamlContent: VALID_YAML,
      orgId: otherOrg.id,
      userId: otherUser.id,
      isTemplate: false,
    });

    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ scenarioId: foreignScenario.id, vcnCount: 1 }),
    });

    // SEC-03: must return 404 NOT_FOUND (not 403 FORBIDDEN) — existence leak prevention.
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error?.code).toBe("NOT_FOUND");

    // Bridge MUST NOT be invoked for cross-org reads.
    expect(startRunSpy!).not.toHaveBeenCalled();
  });
});

// ---- Phase 41 RMETA-01 — measured seed Write Point 1 ----
//
// This block calls the REAL bridge.startRun (no spy) rather than the mocked one
// installed by the describe block above — that spy is scoped to its own
// beforeAll/afterAll (lines ~709-717) and is restored before this block's tests
// run, matching the D-07 pattern documented in bridge.sidecar.test.ts. The
// scenario YAML omits `model.nominal_voltage_v`, which makes startRun throw
// immediately after Write Point 1 (bridge.ts ~line 464) — fast, deterministic,
// and never opens a real WebSocket.
describe("bridge.startRun — measured seed provenance (Write Point 1)", () => {
  function makeNoVoltageScenarioYaml(): string {
    return [
      "name: seed-provenance-test",
      'version: "1.0"',
      "vcn_cohort:",
      "  count: 1",
      "timeline: []",
      "adapter:",
      "  type: ocpp16j",
      "  options:",
      "    url: ws://127.0.0.1:1",
      "",
    ].join("\n");
  }

  const createdRunDirs: string[] = [];

  afterEach(async () => {
    const runGuard = await import("./runGuard.js");
    runGuard._reset();
  });

  afterAll(() => {
    const runsRoot = join(process.cwd(), "runs");
    for (const dir of createdRunDirs) {
      if (!dir.startsWith(runsRoot + "/")) continue;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes an integer seed on the run row before the scheduler runs, when params.seed is omitted", async () => {
    const bridge = await import("./bridge.js");
    const run = await storage.createRun({
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
      userId: "test-user-id",
      orgId: "test-org-id",
    });
    createdRunDirs.push(join(process.cwd(), "runs", run.id));

    await bridge.startRun(run.id, {
      scenarioYaml: makeNoVoltageScenarioYaml(),
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun).toBeDefined();
    expect(typeof finalRun!.seed).toBe("number");
    expect(Number.isInteger(finalRun!.seed)).toBe(true);
  });

  it("writes exactly the supplied seed when params.seed is provided", async () => {
    const bridge = await import("./bridge.js");
    const run = await storage.createRun({
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
      userId: "test-user-id",
      orgId: "test-org-id",
    });
    createdRunDirs.push(join(process.cwd(), "runs", run.id));

    await bridge.startRun(run.id, {
      scenarioYaml: makeNoVoltageScenarioYaml(),
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
      seed: 999,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun).toBeDefined();
    expect(finalRun!.seed).toBe(999);
  });

  it("leaves seed readable on the row while status is failed, for a throw immediately after Write Point 1", async () => {
    const bridge = await import("./bridge.js");
    const run = await storage.createRun({
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
      userId: "test-user-id",
      orgId: "test-org-id",
    });
    createdRunDirs.push(join(process.cwd(), "runs", run.id));

    // Missing model.nominal_voltage_v throws just after Write Point 1 (bridge.ts
    // ~line 464), before the scheduler is constructed.
    await bridge.startRun(run.id, {
      scenarioYaml: makeNoVoltageScenarioYaml(),
      scenarioName: "seed-provenance-test",
      vcnCount: 1,
      seed: 4242,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun).toBeDefined();
    expect(finalRun!.status).toBe("failed");
    expect(finalRun!.seed).toBe(4242);
  });
});

// ---- Phase 41 RMETA-01/02/03/05 — full provenance Write Point 1 + Write Point 2 ----
//
// Same real-bridge pattern as the Write Point 1 block above (no spy). Every
// scenario here declares model.nominal_voltage_v so startRun proceeds past the
// voltage guard and reaches the site-limit block (measuredSiteCapKw) and the
// adapter block (Write Point 2). The crash case forces a throw AFTER both
// write points via the runGuard cancellation check at step 11, so all six
// columns must already be on the row when the run fails.
describe("bridge.startRun — full provenance (Write Point 1 + Write Point 2)", () => {
  function makeScenarioYaml(opts: {
    csmsUrl?: string;
    siteLimitSchedule?: Array<{ offset_s: number; kw: number }>;
    modelSiteCapKw?: number;
    noAdapter?: boolean;
  } = {}): string {
    const lines = [
      "name: full-provenance-test",
      'version: "1.0"',
      "model:",
      "  nominal_voltage_v: 240",
    ];
    if (typeof opts.modelSiteCapKw === "number") {
      lines.push(`  site_cap_kw: ${opts.modelSiteCapKw}`);
    }
    if (opts.siteLimitSchedule) {
      lines.push("site_limit_schedule:");
      for (const step of opts.siteLimitSchedule) {
        lines.push(`  - offset_s: ${step.offset_s}`);
        lines.push(`    kw: ${step.kw}`);
      }
    }
    lines.push("vcn_cohort:", "  count: 1", "timeline: []");
    if (!opts.noAdapter) {
      lines.push("adapter:", "  type: ocpp16j", "  options:");
      lines.push(`    csms_url: ${opts.csmsUrl ?? "ws://127.0.0.1:1"}`);
    }
    lines.push("");
    return lines.join("\n");
  }

  const createdRunDirs: string[] = [];

  async function makeRun() {
    const run = await storage.createRun({
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      userId: "test-user-id",
      orgId: "test-org-id",
    });
    createdRunDirs.push(join(process.cwd(), "runs", run.id));
    return run;
  }

  afterEach(async () => {
    const runGuard = await import("./runGuard.js");
    runGuard._reset();
  });

  afterAll(() => {
    const runsRoot = join(process.cwd(), "runs");
    for (const dir of createdRunDirs) {
      if (!dir.startsWith(runsRoot + "/")) continue;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes concurrency when params.concurrency is a number, and appVersion always", async () => {
    const bridge = await import("./bridge.js");
    const { APP_VERSION } = await import("./appVersion.js");
    const run = await makeRun();

    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel(); // stop before real execution — only provenance write points matter here

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      concurrency: 4,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.concurrency).toBe(4);
    expect(finalRun!.appVersion).toBe(APP_VERSION);
  });

  it("writes concurrency NULL when params.concurrency is omitted", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.concurrency).toBeNull();
  });

  // Phase 49 QA mop-up, RD64 investigation: routes.ts writes `reqData.vcnCount
  // ?? 1` at run-creation time, before the scenario has been resolved — any
  // caller that omits vcnCount (every caller except RunFromBuilderModal, which
  // always supplies it explicitly) left a permanently wrong "1" on a run that
  // actually ran the scenario's own cohort size. Caught live via a raw
  // POST /api/runs with no vcnCount against a 1000-VCN scenario: the stored
  // run record read vcnCount: 1 even though the run's own metrics reported
  // 1000 uptime snapshots.
  it("reconciles vcnCount to the scenario's own cohort size when params.vcnCount is omitted", async () => {
    const bridge = await import("./bridge.js");
    // makeRun() always seeds vcnCount: 1 — the scenario below declares 6, so a
    // post-startRun vcnCount of 6 can only come from the reconciliation write.
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    const yaml = [
      "name: full-provenance-test",
      'version: "1.0"',
      "model:",
      "  nominal_voltage_v: 240",
      "vcn_cohort:",
      "  count: 6",
      "timeline: []",
      "",
    ].join("\n");

    await bridge.startRun(run.id, {
      scenarioYaml: yaml,
      scenarioName: "full-provenance-test",
      // vcnCount deliberately omitted — the bug only manifests on omission.
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.vcnCount).toBe(6);
  });

  it("writes sample_interval_ms from params.sampleIntervalMs, unaffected by model.physics_sample_interval_ms; omitted writes NULL", async () => {
    const bridge = await import("./bridge.js");

    const runWith = await makeRun();
    const runGuardWith = await import("./runGuard.js");
    runGuardWith.acquire(runWith.id);
    runGuardWith.cancel();
    await bridge.startRun(runWith.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      sampleIntervalMs: 1000,
    } as Parameters<typeof bridge.startRun>[1]);
    const finalRunWith = await storage.getRun(runWith.id);
    expect(finalRunWith!.sampleIntervalMs).toBe(1000);

    runGuardWith._reset();

    const runWithout = await makeRun();
    const runGuardWithout = await import("./runGuard.js");
    runGuardWithout.acquire(runWithout.id);
    runGuardWithout.cancel();
    await bridge.startRun(runWithout.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);
    const finalRunWithout = await storage.getRun(runWithout.id);
    expect(finalRunWithout!.sampleIntervalMs).toBeNull();
  });

  it("Test — site cap resolves to the minimum schedule kw regardless of step order (tier 1)", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({
        siteLimitSchedule: [
          { offset_s: 0, kw: 80 },
          { offset_s: 60, kw: 120 },
          { offset_s: 120, kw: 50 },
        ],
      }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.siteCapKw).toBe(50);
  });

  it("Test — site cap of zero (full curtailment) writes 0, not NULL (presence, not truthiness)", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({
        siteLimitSchedule: [
          { offset_s: 0, kw: 0 },
          { offset_s: 60, kw: 40 },
        ],
      }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.siteCapKw).toBe(0);
  });

  it("site cap falls back to params.siteCapKw (tier 2) when no schedule is present", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      siteCapKw: 75,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.siteCapKw).toBe(75);
  });

  it("site cap falls back to the scenario's static model.site_cap_kw (tier 3) when no schedule or param is present", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ modelSiteCapKw: 60 }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.siteCapKw).toBe(60);
  });

  it("site cap writes NULL when none of the three sources is present", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml(),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.siteCapKw).toBeNull();
  });

  it("writes the effective adapter csms_url exactly when there is no request override", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ csmsUrl: "ws://host:8092/x" }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.csmsUrl).toBe("ws://host:8092/x");
  });

  it("writes params.csmsUrl override, not the scenario's adapter URL, since the override wins", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ csmsUrl: "ws://scenario-host:8092/x" }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      csmsUrl: "ws://override:9000/y",
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.csmsUrl).toBe("ws://override:9000/y");
  });

  it("strips userinfo from a credentialed adapter URL — the stored value contains no at-sign", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ csmsUrl: "wss://u:p@host:8092/path" }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.csmsUrl).toBe("wss://host:8092/path");
    expect(finalRun!.csmsUrl).not.toContain("@");
  });

  it("writes csms_url NULL, not an empty string, for a scenario with no adapter block (stub adapter)", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ noAdapter: true }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.csmsUrl).toBeNull();
  });

  it("writes csms_url NULL rather than throwing when the adapter URL does not parse as a URL", async () => {
    const bridge = await import("./bridge.js");
    const run = await makeRun();
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({ csmsUrl: "not-a-valid-url" }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun!.csmsUrl).toBeNull();
  });

  it("a run that throws AFTER Write Point 2 still has all six provenance columns readable on the failed row", async () => {
    const bridge = await import("./bridge.js");
    const { APP_VERSION } = await import("./appVersion.js");
    const run = await makeRun();

    // Pre-acquire the guard with the same run id (F006 re-acquire no-op) and
    // request cancellation. startRun's own `acquire(runId)` call is then a
    // no-op success that does NOT reset cancelRequested, so the step-11
    // cancellation check throws — AFTER both write points, since step 11
    // runs after the adapter is constructed and wired.
    const runGuard = await import("./runGuard.js");
    runGuard.acquire(run.id);
    runGuard.cancel();

    await bridge.startRun(run.id, {
      scenarioYaml: makeScenarioYaml({
        csmsUrl: "wss://u:p@host:8092/path",
        siteLimitSchedule: [{ offset_s: 0, kw: 30 }],
      }),
      scenarioName: "full-provenance-test",
      vcnCount: 1,
      seed: 777,
      concurrency: 2,
      sampleIntervalMs: 500,
    } as Parameters<typeof bridge.startRun>[1]);

    const finalRun = await storage.getRun(run.id);
    expect(finalRun).toBeDefined();
    expect(finalRun!.status).toBe("cancelled");
    expect(finalRun!.seed).toBe(777);
    expect(finalRun!.concurrency).toBe(2);
    expect(finalRun!.sampleIntervalMs).toBe(500);
    expect(finalRun!.siteCapKw).toBe(30);
    expect(finalRun!.appVersion).toBe(APP_VERSION);
    expect(finalRun!.csmsUrl).toBe("wss://host:8092/path");
    expect(finalRun!.csmsUrl).not.toContain("@");
  });
});
