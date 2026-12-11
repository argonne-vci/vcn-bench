// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";

// ---- Test app setup ----

async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  setupAuth(app);
  const httpServer = createServer(app);
  return { app, httpServer };
}

async function getAuthToken(baseUrl: string): Promise<string> {
  // Reset registerRateLimiter before each registration call to prevent 5/hour/IP
  // exhaustion when multiple describe blocks each call getAuthToken in their beforeAll.
  // This mirrors the reset pattern from auth.test.ts (loginRateLimiter.resetKey).
  try {
    const { registerRateLimiter } = await import("./auth.js") as any;
    registerRateLimiter?.resetKey("127.0.0.1");
  } catch { /* Plan 04 not yet landed — ignore */ }
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: `user_${Date.now()}_${Math.random().toString(36).slice(2)}`, password: "testpass123" }),
  });
  const body = await res.json() as any;
  return body.token;
}

// ---- MemStorage run CRUD unit tests ----

describe("MemStorage run CRUD", () => {
  let memStorage: MemStorage;

  beforeEach(() => {
    memStorage = new MemStorage();
  });

  it("createRun stores run and returns it with UUID id and pending status", async () => {
    const run = await memStorage.createRun({
      scenarioName: "basic_session",
      vcnCount: 3,
      userId: "user-123",
      orgId: "org-123",
    });
    expect(run.id).toBeDefined();
    expect(run.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(run.status).toBe("pending");
    expect(run.scenarioName).toBe("basic_session");
    expect(run.vcnCount).toBe(3);
    expect(run.createdAt).toBeInstanceOf(Date);
  });

  it("getRun retrieves existing run by ID", async () => {
    const created = await memStorage.createRun({
      scenarioName: "basic_session",
      vcnCount: 3,
      userId: "user-123",
      orgId: "org-123",
    });
    const retrieved = await memStorage.getRun(created.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(created.id);
  });

  it("getRun returns undefined for missing ID", async () => {
    const result = await memStorage.getRun("non-existent-id");
    expect(result).toBeUndefined();
  });

  it("listRuns returns paginated results sorted by createdAt desc", async () => {
    const r1 = await memStorage.createRun({ scenarioName: "old", vcnCount: 1, userId: "u1", orgId: "o1" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const r2 = await memStorage.createRun({ scenarioName: "new", vcnCount: 1, userId: "u1", orgId: "o1" });
    const { runs, total } = await memStorage.listRuns({});
    expect(total).toBe(2);
    expect(runs[0].id).toBe(r2.id); // newest first
    expect(runs[1].id).toBe(r1.id);
  });

  it("listRuns applies pagination correctly (page=2 limit=2 of 5)", async () => {
    for (let i = 0; i < 5; i++) {
      await memStorage.createRun({ scenarioName: `s${i}`, vcnCount: 1, userId: "u1", orgId: "o1" });
    }
    const page1 = await memStorage.listRuns({ page: 1, limit: 2 });
    expect(page1.runs).toHaveLength(2);
    expect(page1.total).toBe(5);

    const page2 = await memStorage.listRuns({ page: 2, limit: 2 });
    expect(page2.runs).toHaveLength(2);
    // Pages should not overlap
    const page1Ids = new Set(page1.runs.map((r) => r.id));
    for (const r of page2.runs) {
      expect(page1Ids.has(r.id)).toBe(false);
    }
  });

  it("listRuns filters by status", async () => {
    await memStorage.createRun({ scenarioName: "s1", vcnCount: 1, userId: "u1", orgId: "o1" });
    const run2 = await memStorage.createRun({ scenarioName: "s2", vcnCount: 1, userId: "u1", orgId: "o1" });
    await memStorage.updateRun(run2.id, { status: "completed" });
    const { runs, total } = await memStorage.listRuns({ status: "completed" });
    expect(runs).toHaveLength(1);
    expect(total).toBe(1);
    expect(runs[0].status).toBe("completed");
  });

  it("listRuns filters by scenario name", async () => {
    await memStorage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    await memStorage.createRun({ scenarioName: "other_scenario", vcnCount: 1, userId: "u1", orgId: "o1" });
    const { runs, total } = await memStorage.listRuns({ scenario: "basic_session" });
    expect(runs).toHaveLength(1);
    expect(total).toBe(1);
    expect(runs[0].scenarioName).toBe("basic_session");
  });

  it("updateRun merges partial updates into existing run", async () => {
    const run = await memStorage.createRun({ scenarioName: "basic_session", vcnCount: 3, userId: "u1", orgId: "o1" });
    const updated = await memStorage.updateRun(run.id, { status: "completed", score: 0.95 });
    expect(updated).toBeDefined();
    expect(updated!.status).toBe("completed");
    expect(updated!.score).toBe(0.95);
    expect(updated!.scenarioName).toBe("basic_session"); // preserved
  });

  it("updateRun returns undefined for nonexistent run ID", async () => {
    const result = await memStorage.updateRun("non-existent-id", { status: "failed" });
    expect(result).toBeUndefined();
  });
});

// ---- GET /api/scenarios tests ----

describe("GET /api/scenarios", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 200 with scenarios array", async () => {
    const res = await fetch(`${baseUrl}/api/scenarios`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toHaveProperty("scenarios");
    expect(Array.isArray(body.scenarios)).toBe(true);
  });


  it("each scenario has name, description, vcnCount, timelineEventCount, filename fields", async () => {
    const res = await fetch(`${baseUrl}/api/scenarios`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as any;
    for (const scenario of body.scenarios) {
      expect(scenario).toHaveProperty("name");
      expect(scenario).toHaveProperty("description");
      expect(scenario).toHaveProperty("vcnCount");
      expect(scenario).toHaveProperty("timelineEventCount");
      expect(scenario).toHaveProperty("filename");
    }
  });

  it("returns 401 without auth", async () => {
    const res = await fetch(`${baseUrl}/api/scenarios`);
    expect(res.status).toBe(401);
  });
});

// ---- GET /api/runs tests ----

describe("GET /api/runs", () => {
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

    // Register and get token + user info
    const username = `runsuser_${Date.now()}`;
    const registerRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "testpass123" }),
    });
    const body = await registerRes.json() as any;
    token = body.token;
    userId = body.user.id;
    orgId = body.user.orgId;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 200 with { runs, total, page, limit } shape", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toHaveProperty("runs");
    expect(body).toHaveProperty("total");
    expect(body).toHaveProperty("page");
    expect(body).toHaveProperty("limit");
    expect(Array.isArray(body.runs)).toBe(true);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
  });

  it("returns paginated results with page=1&limit=1", async () => {
    // Seed runs via storage singleton
    const memStorage = storage as MemStorage;
    await memStorage.createRun({ scenarioName: "basic_session", vcnCount: 3, userId, orgId });
    await memStorage.createRun({ scenarioName: "basic_session", vcnCount: 3, userId, orgId });

    const res = await fetch(`${baseUrl}/api/runs?page=1&limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.limit).toBe(1);
    expect(body.runs.length).toBe(1);
    expect(body.total).toBeGreaterThanOrEqual(2);
  });

  it("filters by status=completed", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({ scenarioName: "completed_test", vcnCount: 1, userId, orgId });
    await memStorage.updateRun(run.id, { status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs?status=completed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.runs.length).toBeGreaterThan(0);
    for (const r of body.runs) {
      expect(r.status).toBe("completed");
    }
  });

  it("filters by scenario name", async () => {
    const memStorage = storage as MemStorage;
    await memStorage.createRun({ scenarioName: "unique_scenario_filter_test", vcnCount: 1, userId, orgId });

    const res = await fetch(`${baseUrl}/api/runs?scenario=unique_scenario_filter_test`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.runs.length).toBeGreaterThan(0);
    for (const r of body.runs) {
      expect(r.scenarioName).toBe("unique_scenario_filter_test");
    }
  });

  it("filters by exact scenarioId, excluding other scenarioIds in the same org", async () => {
    const memStorage = storage as MemStorage;
    const scenarioIdA = "11111111-1111-4111-8111-111111111111";
    const scenarioIdB = "22222222-2222-4222-8222-222222222222";
    await memStorage.createRun({
      scenarioName: "scenario_a_run_1", vcnCount: 1, userId, orgId, scenarioId: scenarioIdA,
    });
    await memStorage.createRun({
      scenarioName: "scenario_a_run_2", vcnCount: 1, userId, orgId, scenarioId: scenarioIdA,
    });
    await memStorage.createRun({
      scenarioName: "scenario_b_run_1", vcnCount: 1, userId, orgId, scenarioId: scenarioIdB,
    });

    const res = await fetch(`${baseUrl}/api/runs?scenarioId=${scenarioIdA}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.runs.length).toBe(2);
    for (const r of body.runs) {
      expect(r.scenarioId).toBe(scenarioIdA);
    }
  });

  it("returns 400 INVALID_INPUT for a non-uuid scenarioId, never reaching storage", async () => {
    const res = await fetch(`${baseUrl}/api/runs?scenarioId=not-a-uuid`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("returns 401 without auth", async () => {
    const res = await fetch(`${baseUrl}/api/runs`);
    expect(res.status).toBe(401);
  });
});

// ---- GET /api/runs/:id tests ----

describe("GET /api/runs/:id", () => {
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

    const username = `rundetailuser_${Date.now()}`;
    const registerRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "testpass123" }),
    });
    const body = await registerRes.json() as any;
    token = body.token;
    userId = body.user.id;
    orgId = body.user.orgId;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 200 with run detail for existing run", async () => {
    const memStorage = storage as MemStorage;
    const run = await memStorage.createRun({ scenarioName: "basic_session", vcnCount: 3, userId, orgId });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.id).toBe(run.id);
    expect(body.scenarioName).toBe("basic_session");
    expect(body.status).toBe("pending");
  });

  it("returns 404 with { error: { code: 'NOT_FOUND', message } } for missing run", async () => {
    const res = await fetch(`${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      error: { code: "NOT_FOUND", message: "Run not found" },
    });
  });

  it("returns 401 without auth", async () => {
    const res = await fetch(`${baseUrl}/api/runs/some-id`);
    expect(res.status).toBe(401);
  });
});

// ---- POST /api/runs vcnCount validation tests ----

describe("POST /api/runs vcnCount validation", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  it("vcnCount=2000 passes schema validation (no 400)", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scenario: "basic_session", vcnCount: 2000 }),
    });
    // Should NOT be 400 INVALID_INPUT — may be 202 or some other status
    expect(res.status).not.toBe(400);
  });

  it("vcnCount=2001 returns 400 INVALID_INPUT", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scenario: "basic_session", vcnCount: 2001 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      error: { code: "INVALID_INPUT" },
    });
  });

  it("vcnCount=0 still fails positive constraint", async () => {
    const res = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scenario: "basic_session", vcnCount: 0 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      error: { code: "INVALID_INPUT" },
    });
  });
});

// ---- Error format consistency tests ----

describe("Error envelope format consistency", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
  });

  afterAll(() => {
    server?.close();
  });

  it("registration with invalid input returns { error: { code: 'INVALID_INPUT', message } }", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "", password: "pass" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body).toHaveProperty("error");
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error).toHaveProperty("message");
  });

  it("unauthenticated request returns { error: { code: 'UNAUTHORIZED', message } }", async () => {
    const res = await fetch(`${baseUrl}/api/runs`);
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });
  });

  it("404 response has correct error envelope shape", async () => {
    const token = await getAuthToken(baseUrl);
    const res = await fetch(`${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      error: { code: "NOT_FOUND", message: "Run not found" },
    });
  });
});

// ---- GET /api/models tests ----

describe("GET /api/models", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 200 with { models: [...] } array of exactly 25 entries", async () => {
    const res = await fetch(`${baseUrl}/api/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toHaveProperty("models");
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.models).toHaveLength(25);
  });

  it("each model has all required display fields with correct types", async () => {
    const res = await fetch(`${baseUrl}/api/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as any;
    for (const model of body.models) {
      expect(model).toHaveProperty("name");
      expect(model).toHaveProperty("displayName");
      expect(model).toHaveProperty("capacityKwh");
      expect(model).toHaveProperty("maxChargeA");
      expect(model).toHaveProperty("maxPowerKw");
      expect(model).toHaveProperty("rampRateUpAPerS");
      expect(model).toHaveProperty("rampRateDownAPerS");
      expect(model).toHaveProperty("deadBandUpA");
      expect(model).toHaveProperty("deadBandDownA");
      expect(model).toHaveProperty("latencyUpS");
      expect(model).toHaveProperty("latencyDownS");
      expect(typeof model.name).toBe("string");
      expect(typeof model.displayName).toBe("string");
      expect(typeof model.capacityKwh).toBe("number");
      expect(typeof model.maxChargeA).toBe("number");
      expect(typeof model.maxPowerKw).toBe("number");
      expect(typeof model.rampRateUpAPerS).toBe("number");
      expect(typeof model.rampRateDownAPerS).toBe("number");
      expect(typeof model.deadBandUpA).toBe("number");
      expect(typeof model.deadBandDownA).toBe("number");
      expect(typeof model.latencyUpS).toBe("number");
      expect(typeof model.latencyDownS).toBe("number");
    }
  });

  it("no legacy alias names in response (all names contain underscores, none are short aliases)", async () => {
    const res = await fetch(`${baseUrl}/api/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as any;
    const LEGACY_ALIASES = ["Bolt", "GV60", "Polestar3", "2019_Etron", "2023_ID4", "2024_Cybertruck", "2024_Prologue"];
    for (const model of body.models) {
      expect(LEGACY_ALIASES).not.toContain(model.name);
    }
    // All names should contain at least one underscore (canonical format: Word_Word_Year)
    for (const model of body.models) {
      expect(model.name).toMatch(/_/);
    }
  });

  it("maxPowerKw is computed correctly (maxChargeA * 240 / 1000, rounded to 1 decimal)", async () => {
    const res = await fetch(`${baseUrl}/api/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.json() as any;
    // Verify the computation formula: maxPowerKw = Math.round(maxChargeA * 240 / 1000 * 10) / 10
    for (const model of body.models) {
      const expected = Math.round(model.maxChargeA * 240 / 1000 * 10) / 10;
      expect(model.maxPowerKw).toBe(expected);
    }
    // Spot check: Chevy_Bolt_2017 (max_charge_a=31.937) -> 31.937*240/1000 = 7.664... -> 7.7
    const bolt = body.models.find((m: any) => m.name === "Chevy_Bolt_2017");
    expect(bolt).toBeDefined();
    expect(bolt.maxPowerKw).toBe(7.7);
  });

  it("returns 401 without auth", async () => {
    const res = await fetch(`${baseUrl}/api/models`);
    expect(res.status).toBe(401);
  });
});

// ---- Templates seeding + load (UAT #36) -----------------------------------

describe("Template seeding + load (UAT #36)", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  it("POST /api/scenarios/seed-templates creates every template in TEMPLATES and is idempotent", async () => {
    const AUTH = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const seed1 = await fetch(`${baseUrl}/api/scenarios/seed-templates`, { method: "POST", headers: AUTH });
    expect(seed1.status).toBe(200);

    const list1 = await fetch(`${baseUrl}/api/scenarios/db?isTemplate=true&limit=50`, { headers: AUTH });
    const data1 = await list1.json() as any;
    const names1 = data1.scenarios.map((s: any) => s.name).sort();
    // Derived from TEMPLATES, not restated. This test owns "the endpoint seeds
    // whatever TEMPLATES holds, and does not duplicate on re-seed"; the CONTENT of
    // TEMPLATES — the exact six names, their voltages, their CSMS targets — is
    // locked by server/seed-templates.test.ts. Restating the list in both places
    // was pure maintenance cost with no extra signal, and it is the assertion that
    // broke when the v1.6 cull landed. Deliberately no count in prose (F058).
    const { TEMPLATES } = await import("./seed-templates.js");
    const expectedNames = TEMPLATES.map((t) => t.name).sort();
    expect(names1).toEqual(expectedNames);

    // Idempotent: second seed call should not duplicate.
    const seed2 = await fetch(`${baseUrl}/api/scenarios/seed-templates`, { method: "POST", headers: AUTH });
    expect(seed2.status).toBe(200);
    const list2 = await fetch(`${baseUrl}/api/scenarios/db?isTemplate=true&limit=50`, { headers: AUTH });
    const data2 = await list2.json() as any;
    expect(data2.scenarios.length).toBe(TEMPLATES.length);

    // Each template's YAML must parse cleanly through the client-side import
    // (so the builder doesn't crash when the user clicks the template card).
    const { yamlToBuilderState } = await import("../client/src/lib/scenarioBuilder.js");
    for (const t of data2.scenarios) {
      const state = yamlToBuilderState(t.yamlContent);
      expect(state.vcnCount, `${t.name} should have positive vcnCount`).toBeGreaterThan(0);
      expect(Array.isArray(state.blocks), `${t.name} should produce blocks array`).toBe(true);
      // Every block needs an action; otherwise the timeline renderer will throw.
      for (const b of state.blocks) {
        expect(b.action, `${t.name} has block missing action`).toBeTruthy();
        expect(b.span.end, `${t.name} block span.end must be > span.start`).toBeGreaterThan(b.span.start);
      }
    }
  });

  /**
   * TMPL-06. Before v1.6 `seedTemplates` was upsert-only: removing a template from
   * TEMPLATES left its row behind in every org that had ever been seeded, forever,
   * with no way to clear it but hand-written SQL. The reconcile pass fixes that by
   * DEMOTING the row to isTemplate:false — it leaves the picker, nothing is
   * destroyed — and must be narrow enough that it cannot touch a user's own
   * scenarios.
   */
  it("POST /api/scenarios/seed-templates demotes template rows no longer in TEMPLATES, and leaves user scenarios alone", async () => {
    const AUTH = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    await fetch(`${baseUrl}/api/scenarios/seed-templates`, { method: "POST", headers: AUTH });

    // Stand in for a template retired by an earlier build.
    const orphan = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        name: "Retired Template From An Older Build",
        description: "should be removed by the next seed",
        yamlContent: "name: retired\nversion: \"1.0\"\nvcn_cohort:\n  count: 1\ntimeline: []\n",
        tags: ["template"],
        isTemplate: true,
      }),
    });
    expect(orphan.status).toBe(201);

    // A user's own scenario. isTemplate:false, so the reconcile must never see it.
    const mine = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({
        name: "My Own Scenario",
        description: "user-authored, must survive re-seeding",
        yamlContent: "name: mine\nversion: \"1.0\"\nvcn_cohort:\n  count: 1\ntimeline: []\n",
        tags: [],
        isTemplate: false,
      }),
    });
    expect(mine.status).toBe(201);

    await fetch(`${baseUrl}/api/scenarios/seed-templates`, { method: "POST", headers: AUTH });

    const templates = await (await fetch(`${baseUrl}/api/scenarios/db?isTemplate=true&limit=50`, { headers: AUTH })).json() as any;
    const templateNames = templates.scenarios.map((s: any) => s.name);
    expect(templateNames).not.toContain("Retired Template From An Older Build");

    const { TEMPLATES } = await import("./seed-templates.js");
    expect(templateNames.sort()).toEqual(TEMPLATES.map((t) => t.name).sort());

    const userScenarios = await (await fetch(`${baseUrl}/api/scenarios/db?isTemplate=false&limit=50`, { headers: AUTH })).json() as any;
    const userNames = userScenarios.scenarios.map((s: any) => s.name);
    expect(userNames).toContain("My Own Scenario");
    // Demoted, not deleted: the retired row reappears as an ordinary scenario so
    // any runs pointing at it keep working, and removing it stays the user's call.
    expect(userNames).toContain("Retired Template From An Older Build");
  });
});

// ---- runDefaults persistence (UAT #41) -----------------------------------

describe("Scenario runDefaults persistence (POST/GET/PUT round-trip)", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  const YAML = "name: t\nvcn_cohort:\n  count: 1\ntimeline: []\n";
  const AUTH = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

  async function createScenario(runDefaults: unknown) {
    const res = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH(),
      body: JSON.stringify({
        name: `rd-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        description: "test",
        yamlContent: YAML,
        tags: [],
        runDefaults,
      }),
    });
    return { res, body: (await res.json()) as any };
  }

  it("POST persists runDefaults and GET returns them unchanged", async () => {
    const rd = {
      csmsUrl: "ws://example.com/ocpp",
      evModelConfig: { default: "Chevy_Bolt_2017", overrides: { "0": "Tesla_Model3_2024" }, seed: 42, pool: ["Chevy_Bolt_2017", "Tesla_Model3_2024"] },
      sampleIntervalMs: 5000,
      seed: 12345,
    };
    const { res, body: created } = await createScenario(rd);
    expect(res.status).toBe(201);
    expect(created.runDefaults).toEqual(rd);

    const get = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    expect(get.status).toBe(200);
    const fetched = await get.json() as any;
    expect(fetched.runDefaults).toEqual(rd);
  });

  it("PUT updates runDefaults; subsequent GET reflects update", async () => {
    const { body: created } = await createScenario(null);
    expect(created.runDefaults).toBeNull();

    const updated = { csmsUrl: "wss://updated.example.com/ocpp", sampleIntervalMs: 2000 };
    const put = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "PUT",
      headers: AUTH(),
      body: JSON.stringify({ runDefaults: updated }),
    });
    expect(put.status).toBe(200);
    const putBody = await put.json() as any;
    expect(putBody.runDefaults).toEqual(updated);

    const get = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    expect((await get.json() as any).runDefaults).toEqual(updated);
  });

  it("PUT runDefaults: null clears stored defaults", async () => {
    const { body: created } = await createScenario({ csmsUrl: "ws://x/y", seed: 1 });
    expect(created.runDefaults).not.toBeNull();

    const put = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "PUT",
      headers: AUTH(),
      body: JSON.stringify({ runDefaults: null }),
    });
    expect(put.status).toBe(200);
    expect((await put.json() as any).runDefaults).toBeNull();
  });

  it("POST with invalid runDefaults (bad URL) returns 400 INVALID_INPUT", async () => {
    const { res, body } = await createScenario({ csmsUrl: "not-a-url" });
    expect(res.status).toBe(400);
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("POST with invalid runDefaults (negative sampleIntervalMs) returns 400", async () => {
    const { res } = await createScenario({ sampleIntervalMs: -10 });
    expect(res.status).toBe(400);
  });

  it("PUT with invalid runDefaults returns 400 and does not corrupt stored value", async () => {
    const initial = { csmsUrl: "ws://good.example.com/ocpp" };
    const { body: created } = await createScenario(initial);

    const put = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "PUT",
      headers: AUTH(),
      body: JSON.stringify({ runDefaults: { csmsUrl: "bogus" } }),
    });
    expect(put.status).toBe(400);

    const get = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    expect((await get.json() as any).runDefaults).toEqual(initial);
  });

  it("UAT #35 happy-path: POST → GET → PUT (rename + add tag) → GET preserves yamlContent and metadata", async () => {
    const initialYaml = "name: UAT-35\nversion: \"1.0\"\nvcn_cohort:\n  count: 2\ntimeline:\n  - offset_ms: 0\n    action: control.session.start\n    target: vcn_0\n  - offset_ms: 10000\n    action: control.setpoint\n    target: vcn_0\n    params:\n      setpoint_kw: 25\n  - offset_ms: 60000\n    action: control.session.stop\n    target: vcn_0\n";

    const createRes = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH(),
      body: JSON.stringify({
        name: "UAT-35-roundtrip",
        description: "round trip test",
        yamlContent: initialYaml,
        tags: [],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as any;
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.yamlContent).toBe(initialYaml);

    // First fetch (Edit page load)
    const get1 = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    const fetched1 = await get1.json() as any;
    expect(fetched1.name).toBe("UAT-35-roundtrip");
    expect(fetched1.description).toBe("round trip test");
    expect(fetched1.yamlContent).toBe(initialYaml);

    // Edit + second save (PUT)
    const editedYaml = initialYaml.replace("setpoint_kw: 25", "setpoint_kw: 30");
    const put = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "PUT",
      headers: AUTH(),
      body: JSON.stringify({ yamlContent: editedYaml, name: "UAT-35-roundtrip-v2" }),
    });
    expect(put.status).toBe(200);

    const get2 = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    const fetched2 = await get2.json() as any;
    expect(fetched2.name).toBe("UAT-35-roundtrip-v2");
    expect(fetched2.yamlContent).toBe(editedYaml);
    expect(fetched2.yamlContent).toContain("setpoint_kw: 30");
    // description preserved (PUT didn't touch it)
    expect(fetched2.description).toBe("round trip test");
  });

  it("PUT without runDefaults field preserves existing value", async () => {
    const initial = { csmsUrl: "ws://keep.example.com/ocpp", seed: 7 };
    const { body: created } = await createScenario(initial);

    const put = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "PUT",
      headers: AUTH(),
      body: JSON.stringify({ name: "renamed-only" }),
    });
    expect(put.status).toBe(200);

    const get = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    const fetched = await get.json() as any;
    expect(fetched.name).toBe("renamed-only");
    expect(fetched.runDefaults).toEqual(initial);
  });
});

// ---- Scenario CRUD on list page (UAT #42) ----------------------------------
// Covers the list-page operations: delete, duplicate (POST with copy suffix),
// list filtering by isTemplate, and tag filtering. The list-page React UI
// drives all of these through the DB endpoints, so verifying the endpoints
// gives us automated coverage for what the user otherwise tests by clicking.

describe("Scenario CRUD on list page (UAT #42)", () => {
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
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  const YAML = "name: t\nversion: \"1.0\"\nvcn_cohort:\n  count: 1\ntimeline: []\n";
  const AUTH = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

  async function create(opts: { name: string; tags?: string[]; isTemplate?: boolean }) {
    const res = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH(),
      body: JSON.stringify({
        name: opts.name,
        description: "uat42",
        yamlContent: YAML,
        tags: opts.tags ?? [],
        isTemplate: opts.isTemplate ?? false,
      }),
    });
    return (await res.json()) as any;
  }

  it("DELETE removes the scenario and subsequent GET returns 404", async () => {
    const created = await create({ name: `uat42-del-${Date.now()}` });

    const del = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "DELETE",
      headers: AUTH(),
    });
    expect(del.status).toBe(204);

    const get = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, { headers: AUTH() });
    expect(get.status).toBe(404);
  });

  it("DELETE on nonexistent id returns 404", async () => {
    const del = await fetch(`${baseUrl}/api/scenarios/db/00000000-0000-0000-0000-000000000000`, {
      method: "DELETE",
      headers: AUTH(),
    });
    expect(del.status).toBe(404);
  });

  it("DELETE returns 409 SCENARIO_HAS_RUNS when deleteScenario throws a drizzle-orm-wrapped FK violation", async () => {
    // Regression for the QA round-12 finding: drizzle-orm's node-postgres driver
    // wraps the real pg error (code: "23503") inside a DrizzleQueryError that has
    // no .code of its own — the real code only lives at err.cause.code. The old
    // catch block read err.code directly, so the FK-violation guard never fired
    // against a real Postgres database and the request fell through to a bare
    // 500 instead of the intended 409.
    const created = await create({ name: `uat42-fk-${Date.now()}` });

    const pgError = Object.assign(new Error("FK violation"), { code: "23503" });
    const wrapped = Object.assign(new Error("Failed query: delete from scenarios"), { cause: pgError });
    const spy = vi.spyOn(storage, "deleteScenario").mockRejectedValueOnce(wrapped);

    const del = await fetch(`${baseUrl}/api/scenarios/db/${created.id}`, {
      method: "DELETE",
      headers: AUTH(),
    });
    expect(del.status).toBe(409);
    const body = await del.json();
    expect(body.error.code).toBe("SCENARIO_HAS_RUNS");

    spy.mockRestore();
  });

  it("Duplicate flow: POST with '(copy)' suffix creates a second scenario with same yaml", async () => {
    const original = await create({ name: `uat42-orig-${Date.now()}`, tags: ["original"] });

    // Mirrors ScenarioCard.duplicateMutation: POST a fresh scenario with the
    // copy's payload derived from the original.
    const copyRes = await fetch(`${baseUrl}/api/scenarios/db`, {
      method: "POST",
      headers: AUTH(),
      body: JSON.stringify({
        name: `${original.name} (copy)`,
        description: original.description,
        yamlContent: original.yamlContent,
        tags: original.tags,
        isTemplate: false,
      }),
    });
    expect(copyRes.status).toBe(201);
    const copy = await copyRes.json() as any;

    expect(copy.id).not.toBe(original.id);
    expect(copy.name).toBe(`${original.name} (copy)`);
    expect(copy.yamlContent).toBe(original.yamlContent);
    expect(copy.tags).toEqual(original.tags);
    expect(copy.isTemplate).toBe(false);

    // Both rows survive — delete on the copy must not touch the original.
    const delCopy = await fetch(`${baseUrl}/api/scenarios/db/${copy.id}`, {
      method: "DELETE",
      headers: AUTH(),
    });
    expect(delCopy.status).toBe(204);

    const getOrig = await fetch(`${baseUrl}/api/scenarios/db/${original.id}`, { headers: AUTH() });
    expect(getOrig.status).toBe(200);
  });

  it("List filter isTemplate splits seeded templates from user scenarios", async () => {
    // POST /api/scenarios/db always creates non-templates; seed-templates is
    // the only path that creates isTemplate=true rows. Seed first so we have
    // both flavors in the store.
    await fetch(`${baseUrl}/api/scenarios/seed-templates`, { method: "POST", headers: AUTH() });
    const user = await create({ name: `uat42-user-${Date.now()}` });

    const tmplRes = await fetch(`${baseUrl}/api/scenarios/db?isTemplate=true&limit=100`, { headers: AUTH() });
    const tmplBody = await tmplRes.json() as any;
    const tmplIds = tmplBody.scenarios.map((s: any) => s.id);
    expect(tmplBody.scenarios.length).toBeGreaterThan(0);
    expect(tmplIds).not.toContain(user.id);
    expect(tmplBody.scenarios.every((s: any) => s.isTemplate === true)).toBe(true);

    const userRes = await fetch(`${baseUrl}/api/scenarios/db?isTemplate=false&limit=100`, { headers: AUTH() });
    const userBody = await userRes.json() as any;
    const userIds = userBody.scenarios.map((s: any) => s.id);
    expect(userIds).toContain(user.id);
    expect(userBody.scenarios.every((s: any) => s.isTemplate === false)).toBe(true);
    for (const tId of tmplIds) expect(userIds).not.toContain(tId);
  });

  it("List filter tags=X returns only scenarios carrying tag X", async () => {
    const tag = `uat42-tag-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const withTag = await create({ name: `uat42-tagged-${Date.now()}`, tags: [tag] });
    const withoutTag = await create({ name: `uat42-untagged-${Date.now()}`, tags: [] });

    const res = await fetch(`${baseUrl}/api/scenarios/db?tags=${tag}&limit=100`, { headers: AUTH() });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const ids = body.scenarios.map((s: any) => s.id);
    expect(ids).toContain(withTag.id);
    expect(ids).not.toContain(withoutTag.id);
  });
});

// ---- Partner CSMS credential entry (Identities tab) ------------------------

describe("Partner CSMS credential routes", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let tempDir: string;
  let originalCredsFile: string | undefined;

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  beforeEach(() => {
    // Sandbox the credential store in a fresh temp dir per test — never point
    // a test at the real vendor/private/ path.
    tempDir = mkdtempSync(join(tmpdir(), "partner-csms-creds-test-"));
    originalCredsFile = process.env.PARTNER_CSMS_CREDENTIALS_FILE;
    process.env.PARTNER_CSMS_CREDENTIALS_FILE = join(tempDir, "csms-credentials.json");
  });

  afterEach(() => {
    if (originalCredsFile === undefined) delete process.env.PARTNER_CSMS_CREDENTIALS_FILE;
    else process.env.PARTNER_CSMS_CREDENTIALS_FILE = originalCredsFile;
    rmSync(tempDir, { recursive: true, force: true });
  });

  const AUTH = () => ({ Authorization: `Bearer ${token}` });

  it("returns 401 without auth on both routes", async () => {
    const statusRes = await fetch(`${baseUrl}/api/partner-csms-credentials/status?identities=A`);
    expect(statusRes.status).toBe(401);

    const putRes = await fetch(`${baseUrl}/api/partner-csms-credentials/A`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: "x" }),
    });
    expect(putRes.status).toBe(401);
  });

  it("GET status returns 400 INVALID_INPUT when identities param is missing", async () => {
    const res = await fetch(`${baseUrl}/api/partner-csms-credentials/status`, { headers: AUTH() });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("GET status returns all-false when the credential file doesn't exist", async () => {
    const res = await fetch(
      `${baseUrl}/api/partner-csms-credentials/status?identities=STATION_001,STATION_002`,
      { headers: AUTH() },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.configured).toEqual({ STATION_001: false, STATION_002: false });
  });

  it("PUT returns 400 INVALID_INPUT on an invalid identity", async () => {
    for (const bad of ["../etc/passwd", "has spaces"]) {
      const res = await fetch(`${baseUrl}/api/partner-csms-credentials/${encodeURIComponent(bad)}`, {
        method: "PUT",
        headers: { ...AUTH(), "Content-Type": "application/json" },
        body: JSON.stringify({ secret: "a-secret" }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as any;
      expect(body.error.code).toBe("INVALID_INPUT");
    }
  });

  it("PUT returns 400 INVALID_INPUT on an empty or whitespace-only secret", async () => {
    for (const bad of ["", "   "]) {
      const res = await fetch(`${baseUrl}/api/partner-csms-credentials/STATION_001`, {
        method: "PUT",
        headers: { ...AUTH(), "Content-Type": "application/json" },
        body: JSON.stringify({ secret: bad }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as any;
      expect(body.error.code).toBe("INVALID_INPUT");
    }
  });

  it("a successful PUT never echoes the secret, and a follow-up status GET confirms configured: true", async () => {
    const secret = "test-secret-do-not-log-123";
    const putRes = await fetch(`${baseUrl}/api/partner-csms-credentials/STATION_001`, {
      method: "PUT",
      headers: { ...AUTH(), "Content-Type": "application/json" },
      body: JSON.stringify({ secret }),
    });
    expect(putRes.status).toBe(200);
    const putBodyText = await putRes.text();
    expect(putBodyText).not.toContain(secret);
    expect(JSON.parse(putBodyText)).toEqual({ identity: "STATION_001", configured: true });

    const statusRes = await fetch(
      `${baseUrl}/api/partner-csms-credentials/status?identities=STATION_001`,
      { headers: AUTH() },
    );
    const statusBody = await statusRes.json() as any;
    expect(statusBody.configured).toEqual({ STATION_001: true });
  });

  it("a second PUT for an already-configured identity returns 409 CONFIRMATION_REQUIRED without overwrite, and succeeds with overwrite: true", async () => {
    const firstSecret = "first-secret-abc";
    const firstPut = await fetch(`${baseUrl}/api/partner-csms-credentials/STATION_002`, {
      method: "PUT",
      headers: { ...AUTH(), "Content-Type": "application/json" },
      body: JSON.stringify({ secret: firstSecret }),
    });
    expect(firstPut.status).toBe(200);

    const blockedPut = await fetch(`${baseUrl}/api/partner-csms-credentials/STATION_002`, {
      method: "PUT",
      headers: { ...AUTH(), "Content-Type": "application/json" },
      body: JSON.stringify({ secret: "second-secret-xyz" }),
    });
    expect(blockedPut.status).toBe(409);
    const blockedBody = await blockedPut.json() as any;
    expect(blockedBody.error.code).toBe("CONFIRMATION_REQUIRED");

    const confirmedPut = await fetch(`${baseUrl}/api/partner-csms-credentials/STATION_002`, {
      method: "PUT",
      headers: { ...AUTH(), "Content-Type": "application/json" },
      body: JSON.stringify({ secret: "second-secret-xyz", overwrite: true }),
    });
    expect(confirmedPut.status).toBe(200);
  });
});
