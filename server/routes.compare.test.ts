// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { mkdtempSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";
import { loadRunTelemetry, COMPARE_EVENT_TYPES } from "./compare.js";

// ============================================================================
// loadRunTelemetry unit tests (Task 1)
// ============================================================================

describe("loadRunTelemetry (server/compare.ts)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "vcn-bench-compare-"));

  function writeJsonl(name: string, lines: string[]): string {
    const path = join(tmp, name);
    writeFileSync(path, lines.join("\n") + "\n", "utf-8");
    return path;
  }

  it("returns exactly 20 events when fixture has 5 of each of 4 chart types + 5 OTHER (distinct vcn_ids)", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 5; i++) {
      // Use distinct vcn_id per envelope so deduplication keeps all 5 (one per VCN).
      lines.push(JSON.stringify({ event_type: "control.envelope_received", vcn_id: `vcn-${i}`, i }));
      lines.push(JSON.stringify({ event_type: "control.setpoint_received", i }));
      lines.push(JSON.stringify({ event_type: "model.meter_sample", i }));
      lines.push(JSON.stringify({ event_type: "vcn.state_transition", i }));
      lines.push(JSON.stringify({ event_type: "OTHER_TYPE_FILTERED", i }));
    }
    const path = writeJsonl("mixed.jsonl", lines);

    const result = await loadRunTelemetry(path);
    expect(result.events).toHaveLength(20);
    expect(result.truncated).toBe(false);
    for (const ev of result.events) {
      expect(COMPARE_EVENT_TYPES.has((ev as { event_type: string }).event_type)).toBe(true);
    }
  });

  it("returns { events: [], truncated: false } for a missing file path (no throw)", async () => {
    const result = await loadRunTelemetry(join(tmp, "does-not-exist.jsonl"));
    expect(result).toEqual({ events: [], truncated: false });
  });

  it("returns { events: [], truncated: false } for an empty path (no throw)", async () => {
    const result = await loadRunTelemetry("");
    expect(result).toEqual({ events: [], truncated: false });
  });

  it("skips malformed JSON lines without throwing", async () => {
    const path = writeJsonl("malformed.jsonl", [
      JSON.stringify({ event_type: "control.setpoint_received", id: 1 }),
      "this is not valid json {",
      JSON.stringify({ event_type: "model.meter_sample", id: 2 }),
      "}}}",
      JSON.stringify({ event_type: "vcn.state_transition", id: 3 }),
    ]);
    const result = await loadRunTelemetry(path);
    expect(result.events).toHaveLength(3);
  });

  it("skips blank lines", async () => {
    const path = writeJsonl("blanks.jsonl", [
      JSON.stringify({ event_type: "control.setpoint_received", id: 1 }),
      "",
      "   ",
      JSON.stringify({ event_type: "model.meter_sample", id: 2 }),
    ]);
    const result = await loadRunTelemetry(path);
    expect(result.events).toHaveLength(2);
  });

  it("filters out events with non-string event_type", async () => {
    const path = writeJsonl("badtypes.jsonl", [
      JSON.stringify({ event_type: 42 }),
      JSON.stringify({ event_type: null }),
      JSON.stringify({ no_event_type_field: true }),
      JSON.stringify({ event_type: "model.meter_sample", ok: true }),
    ]);
    const result = await loadRunTelemetry(path);
    expect(result.events).toHaveLength(1);
  });

  it("uses streaming primitives (delegated to telemetryStream.ts; NOT readFileSync)", () => {
    // Streaming primitives now live in server/telemetryStream.ts after the
    // 15-05 hardening refactor — compare.ts is a thin wrapper. Verify the
    // helper still uses createReadStream/createInterface and never calls
    // readFileSync (which would OOM on large telemetry files).
    const src = readFileSync(join(process.cwd(), "server/telemetryStream.ts"), "utf-8");
    expect(src).toMatch(/createReadStream/);
    expect(src).toMatch(/createInterface/);
    expect(src).not.toMatch(/readFileSync\(/);
  });

  it("exports COMPARE_EVENT_TYPES as a Set of exactly 4 entries", () => {
    expect(COMPARE_EVENT_TYPES).toBeInstanceOf(Set);
    expect(COMPARE_EVENT_TYPES.size).toBe(4);
    expect(COMPARE_EVENT_TYPES.has("control.envelope_received")).toBe(true);
    expect(COMPARE_EVENT_TYPES.has("control.setpoint_received")).toBe(true);
    expect(COMPARE_EVENT_TYPES.has("model.meter_sample")).toBe(true);
    expect(COMPARE_EVENT_TYPES.has("vcn.state_transition")).toBe(true);
  });
});

// ============================================================================
// Helper used by Task 2 integration tests below
// ============================================================================

async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  setupAuth(app);
  const httpServer = createServer(app);
  return { app, httpServer };
}

async function registerAndGetAuth(baseUrl: string): Promise<{
  token: string;
  userId: string;
  orgId: string;
}> {
  // Reset registerRateLimiter before each registration call to prevent 5/hour/IP
  // exhaustion when multiple registrations occur in the same test run (Rule 1 fix).
  try {
    const { registerRateLimiter } = await import("./auth.js") as any;
    registerRateLimiter?.resetKey("127.0.0.1");
  } catch { /* Plan 04 not yet landed — ignore */ }
  const username = `cmp_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

// ============================================================================
// GET /api/runs/compare integration tests (Task 2)
// ============================================================================

describe("GET /api/runs/compare (integration)", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  let otherOrgId: string;
  let otherUserId: string;
  const tmp = mkdtempSync(join(tmpdir(), "vcn-bench-compare-int-"));

  function writeJsonl(name: string, lines: string[]): string {
    const path = join(tmp, name);
    writeFileSync(path, lines.join("\n") + "\n", "utf-8");
    return path;
  }

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;

    const primary = await registerAndGetAuth(baseUrl);
    token = primary.token;
    userId = primary.userId;
    orgId = primary.orgId;

    const other = await registerAndGetAuth(baseUrl);
    otherUserId = other.userId;
    otherOrgId = other.orgId;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns 200 with { runs, telemetry } for 2 valid same-org runs (order preserved)", async () => {
    const mem = storage as MemStorage;
    const runA = await mem.createRun({ scenarioName: "scn-a", vcnCount: 1, userId, orgId });
    const runB = await mem.createRun({ scenarioName: "scn-b", vcnCount: 1, userId, orgId });
    const pathA = writeJsonl(`a-${runA.id}.jsonl`, [
      JSON.stringify({ event_type: "control.setpoint_received", v: 1 }),
      JSON.stringify({ event_type: "model.meter_sample", v: 2 }),
      JSON.stringify({ event_type: "OTHER_FILTERED", v: 3 }),
    ]);
    const pathB = writeJsonl(`b-${runB.id}.jsonl`, [
      JSON.stringify({ event_type: "vcn.state_transition", v: 4 }),
    ]);
    await mem.updateRun(runA.id, { telemetryPath: pathA, status: "completed" });
    await mem.updateRun(runB.id, { telemetryPath: pathB, status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${runA.id},${runB.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runs: Array<{ id: string }>;
      telemetry: Record<string, { events: Array<{ event_type: string }> }>;
    };
    expect(body.runs).toHaveLength(2);
    expect(body.runs[0].id).toBe(runA.id);
    expect(body.runs[1].id).toBe(runB.id);
    expect(body.telemetry[runA.id].events).toHaveLength(2); // OTHER filtered out
    expect(body.telemetry[runB.id].events).toHaveLength(1);
    for (const ev of body.telemetry[runA.id].events) {
      expect(COMPARE_EVENT_TYPES.has(ev.event_type)).toBe(true);
    }
  });

  it("returns 400 INVALID_INPUT when ids query param is missing", async () => {
    const res = await fetch(`${baseUrl}/api/runs/compare`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("returns 400 INVALID_INPUT when ids query param is empty string", async () => {
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("returns 400 TOO_FEW_RUNS when only 1 id is supplied", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "lonely", vcnCount: 1, userId, orgId });
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${run.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TOO_FEW_RUNS");
  });

  it("returns 400 TOO_MANY_RUNS when 11 ids are supplied", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `id-${i}`).join(",");
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${ids}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TOO_MANY_RUNS");
  });

  it("de-duplicates ids while preserving order (A,A,B -> 2 runs)", async () => {
    const mem = storage as MemStorage;
    const runA = await mem.createRun({ scenarioName: "dup-a", vcnCount: 1, userId, orgId });
    const runB = await mem.createRun({ scenarioName: "dup-b", vcnCount: 1, userId, orgId });
    const res = await fetch(
      `${baseUrl}/api/runs/compare?ids=${runA.id},${runA.id},${runB.id}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Array<{ id: string }> };
    expect(body.runs).toHaveLength(2);
    expect(body.runs[0].id).toBe(runA.id);
    expect(body.runs[1].id).toBe(runB.id);
  });

  it("returns 404 NOT_FOUND when any id does not exist", async () => {
    const mem = storage as MemStorage;
    const runReal = await mem.createRun({ scenarioName: "real", vcnCount: 1, userId, orgId });
    const fakeId = "00000000-0000-0000-0000-000000000000";
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${runReal.id},${fakeId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    // Do not leak which id was missing
    expect(body.error.message).not.toContain(fakeId);
  });

  it("returns 404 NOT_FOUND when one id belongs to a different org (no existence leak)", async () => {
    const mem = storage as MemStorage;
    const mine = await mem.createRun({ scenarioName: "mine", vcnCount: 1, userId, orgId });
    const theirs = await mem.createRun({
      scenarioName: "theirs",
      vcnCount: 1,
      userId: otherUserId,
      orgId: otherOrgId,
    });
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${mine.id},${theirs.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.message).not.toContain(theirs.id);
  });

  it("returns 401 without auth", async () => {
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=a,b`);
    expect(res.status).toBe(401);
  });

  it("is NOT shadowed by GET /api/runs/:id — single-id request hits compare handler (TOO_FEW_RUNS, not Run not found)", async () => {
    // Single id is the strongest shadowing test: if Express routed this to
    // /api/runs/:id, we would get 404 "Run not found"; the compare handler
    // returns 400 TOO_FEW_RUNS for <2 ids. The error code distinguishes them.
    const fakeId = "00000000-0000-0000-0000-000000000000";
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${fakeId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TOO_FEW_RUNS");
  });

  it("returns the literal string 'compare' is NOT treated as an :id (assertion via error code)", async () => {
    // Belt-and-suspenders: even with no ids param at all, a properly-ordered
    // compare route returns 400 INVALID_INPUT. If shadowed by :id, Express
    // would attempt storage.getRun("compare") -> 404 NOT_FOUND.
    const res = await fetch(`${baseUrl}/api/runs/compare`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error.code).not.toBe("NOT_FOUND");
  });

  it("only the 4 chart-relevant event types appear in telemetry payload", async () => {
    const mem = storage as MemStorage;
    const r1 = await mem.createRun({ scenarioName: "filt-1", vcnCount: 1, userId, orgId });
    const r2 = await mem.createRun({ scenarioName: "filt-2", vcnCount: 1, userId, orgId });
    const p1 = writeJsonl(`filt-1-${r1.id}.jsonl`, [
      JSON.stringify({ event_type: "control.envelope_received" }),
      JSON.stringify({ event_type: "adapter.sent" }),
      JSON.stringify({ event_type: "adapter.received" }),
      JSON.stringify({ event_type: "control.setpoint_received" }),
    ]);
    const p2 = writeJsonl(`filt-2-${r2.id}.jsonl`, [
      JSON.stringify({ event_type: "model.meter_sample" }),
      JSON.stringify({ event_type: "session.started" }),
      JSON.stringify({ event_type: "vcn.state_transition" }),
    ]);
    await mem.updateRun(r1.id, { telemetryPath: p1, status: "completed" });
    await mem.updateRun(r2.id, { telemetryPath: p2, status: "completed" });
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${r1.id},${r2.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      telemetry: Record<string, { events: Array<{ event_type: string }> }>;
    };
    for (const id of [r1.id, r2.id]) {
      for (const ev of body.telemetry[id].events) {
        expect(COMPARE_EVENT_TYPES.has(ev.event_type)).toBe(true);
      }
    }
    expect(body.telemetry[r1.id].events).toHaveLength(2);
    expect(body.telemetry[r2.id].events).toHaveLength(2);
  });

  it("returns 200 with empty events array when telemetryPath is null/missing (non-fatal)", async () => {
    const mem = storage as MemStorage;
    const r1 = await mem.createRun({ scenarioName: "no-tel-1", vcnCount: 1, userId, orgId });
    const r2 = await mem.createRun({ scenarioName: "no-tel-2", vcnCount: 1, userId, orgId });
    // Do NOT set telemetryPath — leaves it null per MemStorage default
    const res = await fetch(`${baseUrl}/api/runs/compare?ids=${r1.id},${r2.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      telemetry: Record<string, { events: object[] }>;
    };
    expect(body.telemetry[r1.id].events).toEqual([]);
    expect(body.telemetry[r2.id].events).toEqual([]);
  });
});
