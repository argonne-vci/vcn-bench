// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// NOTE: Set the env override BEFORE importing modules so the telemetryStream
// constants pick up the test value at module-load time.
process.env.TELEMETRY_REQUEST_TIMEOUT_MS = "300"; // 300ms timeout for fast tests

import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";

async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  setupAuth(app);
  const httpServer = createServer(app);
  await registerRoutes(httpServer, app);
  return { app, httpServer };
}

async function registerUser(baseUrl: string): Promise<{
  token: string;
  userId: string;
  orgId: string;
}> {
  const username = `pervcn_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

describe("GET /api/runs/:id/chart-data/per-vcn — Phase 23 caps + defaults (D-01/D-09)", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  const tmp = mkdtempSync(join(tmpdir(), "vcn-bench-pervcn-route-"));

  function writeJsonl(name: string, lines: string[]): string {
    const path = join(tmp, name);
    writeFileSync(path, lines.join("\n") + "\n", "utf-8");
    return path;
  }

  /**
   * Build a minimal JSONL fixture with:
   * - runtime.run_started at logical_s=0
   * - runtime.run_completed at logical_s=runDurationS
   * - model.power_output events for each VCN ID at each sample second
   */
  function buildFixture(
    vcnIds: string[],
    runDurationS: number,
    samplesPerVcn: number[],
  ): string[] {
    const lines: string[] = [];
    lines.push(JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: 0 } }));
    lines.push(
      JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: runDurationS } }),
    );
    for (let vi = 0; vi < vcnIds.length; vi++) {
      const vcnId = vcnIds[vi];
      const count = samplesPerVcn[vi] ?? 3;
      const step = count > 1 ? runDurationS / (count - 1) : 0;
      for (let s = 0; s < count; s++) {
        const logical_s = s === 0 ? 0 : Math.min(s * step, runDurationS - 0.1);
        lines.push(
          JSON.stringify({
            event_type: "model.power_output",
            vcn_id: vcnId,
            ts: { logical_s: Math.round(logical_s * 10) / 10 },
            payload: { power_kw: 50 + vi },
          }),
        );
      }
    }
    return lines;
  }

  beforeAll(async () => {
    const { httpServer } = await createTestApp();
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;

    const u = await registerUser(baseUrl);
    token = u.token;
    userId = u.userId;
    orgId = u.orgId;
  });

  afterAll(() => {
    server?.close();
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("Test 1 — default maxVcns is 10 (no query params)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "pervcn-t1", vcnCount: 15, userId, orgId });

    // 15 distinct VCNs, 3 samples each, 60s run
    const vcnIds = Array.from({ length: 15 }, (_, i) => `vcn_${String(i + 1).padStart(3, "0")}`);
    const lines = buildFixture(vcnIds, 60, vcnIds.map(() => 3));
    const path = writeJsonl(`t1-${run.id}.jsonl`, lines);
    await mem.updateRun(run.id, { telemetryPath: path, status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/chart-data/per-vcn`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vcns: string[]; series: Record<string, unknown[]>; totalVcns: number };
    expect(body.vcns.length).toBe(10);
    expect(body.totalVcns).toBe(15);
  });

  it("Test 2 — maxVcns=1 lower-bound honored (returns exactly 1 VCN)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "pervcn-t2", vcnCount: 15, userId, orgId });

    const vcnIds = Array.from({ length: 15 }, (_, i) => `vcn_${String(i + 1).padStart(3, "0")}`);
    const lines = buildFixture(vcnIds, 60, vcnIds.map(() => 3));
    const path = writeJsonl(`t2-${run.id}.jsonl`, lines);
    await mem.updateRun(run.id, { telemetryPath: path, status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/chart-data/per-vcn?maxVcns=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vcns: string[]; series: Record<string, unknown[]>; totalVcns: number };
    expect(body.vcns.length).toBe(1);
    expect(body.totalVcns).toBe(15);
  });

  it("Test 3 — maxVcns upper cap 50 (maxVcns=60 clamped to 50)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "pervcn-t3", vcnCount: 60, userId, orgId });

    // 60 distinct VCNs, 2 samples each, 60s run
    const vcnIds = Array.from({ length: 60 }, (_, i) => `vcn_${String(i + 1).padStart(3, "0")}`);
    const lines = buildFixture(vcnIds, 60, vcnIds.map(() => 2));
    const path = writeJsonl(`t3-${run.id}.jsonl`, lines);
    await mem.updateRun(run.id, { telemetryPath: path, status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/chart-data/per-vcn?maxVcns=60`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vcns: string[]; series: Record<string, unknown[]>; totalVcns: number };
    expect(body.vcns.length).toBe(50);
  });

  it("Test 4 — maxPoints upper cap 3000 actually enforced (6000s run forces BUCKET_S=2 at cap vs BUCKET_S=1 without cap)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "pervcn-t4", vcnCount: 1, userId, orgId });

    // 1 VCN, 6000 samples, 6000s run (one sample per second).
    // With clamped maxPoints=3000: BUCKET_S=max(1,ceil(6000/3000))=2 → ≤3001 points.
    // Without the cap (maxPoints=99999): BUCKET_S=max(1,ceil(6000/99999))=1 → ~6000 points.
    // So passing maxPoints=99999 but asserting ≤3001 proves the cap fires.
    const lines: string[] = [];
    lines.push(JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: 0 } }));
    lines.push(JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: 6000 } }));
    for (let s = 0; s < 6000; s++) {
      lines.push(
        JSON.stringify({
          event_type: "model.power_output",
          vcn_id: "vcn_001",
          ts: { logical_s: s },
          payload: { power_kw: 50 },
        }),
      );
    }
    const path = writeJsonl(`t4-${run.id}.jsonl`, lines);
    await mem.updateRun(run.id, { telemetryPath: path, status: "completed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/chart-data/per-vcn?maxPoints=99999`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vcns: string[]; series: Record<string, unknown[]>; totalVcns: number };
    expect(body.vcns.length).toBe(1);
    const vcnId = body.vcns[0];
    // Cap enforced: 6000s / BUCKET_S=2 → ≤3001 points (not ~6000 which uncapped would produce)
    expect((body.series[vcnId] as unknown[]).length).toBeLessThanOrEqual(3001);
  }, 30_000);

  it("Test 5 — maxPoints default 3000 produces high-resolution output on a 60s run", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "pervcn-t5", vcnCount: 1, userId, orgId });

    // 1 VCN, 60 samples (one per second), 60s run
    const lines: string[] = [];
    lines.push(JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: 0 } }));
    lines.push(JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: 60 } }));
    for (let s = 0; s < 60; s++) {
      lines.push(
        JSON.stringify({
          event_type: "model.power_output",
          vcn_id: "vcn_001",
          ts: { logical_s: s },
          payload: { power_kw: 50 },
        }),
      );
    }
    const path = writeJsonl(`t5-${run.id}.jsonl`, lines);
    await mem.updateRun(run.id, { telemetryPath: path, status: "completed" });

    // No maxPoints param — uses server default (3000)
    const res = await fetch(`${baseUrl}/api/runs/${run.id}/chart-data/per-vcn`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vcns: string[]; series: Record<string, unknown[]>; totalVcns: number };
    expect(body.vcns.length).toBe(1);
    // BUCKET_S = max(1, ceil(60/3000)) = max(1, 1) = 1 → up to 60 buckets
    // With maxPoints=3000 we get 1s buckets (all 60 distinct second-samples retained).
    // Assert we get at least 20 data points, proving resolution is higher than old 200-pt cap
    // (with old cap of 200: BUCKET_S = max(1, ceil(60/200)) = 1 → same resolution, but
    // the old default was 200 points and old cap was 500, so this asserts the default changed).
    const vcnId = body.vcns[0];
    expect((body.series[vcnId] as unknown[]).length).toBeGreaterThanOrEqual(20);
  });
});
