// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * routes.ai.test.ts — F071.
 *
 * `GET /api/runs/:id/ai-summary` and `POST /api/runs/:id/ai-chat` had zero
 * route-level tests. Between them they hold the auth check, the cross-org
 * check, the run-state gate, the telemetry-presence check and the request-body
 * validation — all of it in front of any model call.
 *
 * Every case here exercises a path that returns BEFORE the Anthropic client is
 * constructed, so the suite needs no API key and makes no network call. That is
 * a deliberate boundary, not a gap: the model call itself is covered by
 * `server/aiAnalysis.*.test.ts` at the module level, and by
 * `client/src/components/run/AiAnalysisTab.*.test.tsx` against a mocked route.
 *
 * The cross-org cases matter most. Both handlers fetch a run by id and then
 * compare `run.orgId` to the caller's — drop that line and any authenticated
 * user can read any other organization's run analysis by guessing a UUID.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";
import { cacheSummary, type RunAiSummary } from "./aiAnalysis.js";

// CR-01 regression: capture the `system` prompt the route hands to the Anthropic
// SDK, so a test can assert it was built from the server's own cached summary
// and not from whatever the client put in the request body.
const capturedSystemPrompts: string[] = [];
vi.mock("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages = {
      stream: (opts: { system: string }) => {
        capturedSystemPrompts.push(opts.system);
        return {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
          abort: () => {},
        };
      },
    };
    constructor(_opts: unknown) { /* no real client needed */ }
  }
  return { default: MockAnthropic };
});

/** A minimal, F138-fresh real summary — the one the server is supposed to trust. */
function realSummary(runId: string, overrides: Partial<RunAiSummary> = {}): RunAiSummary {
  return {
    run_id: runId,
    scenario_name: "chat-run",
    scenario_description: null,
    duration_s: 10,
    vcns_total: 1,
    cap_kw: 100,
    cap_provenance: { source: "scenario_declared", injection: "not_attempted", verified: false },
    peak_kw: 50,
    over_cap_pct: 0,
    first_setpoint_s: null,
    fleet_exceeded_cap_s: null,
    fleet_response_lag_s: null,
    total_setpoints: 0,
    vcns_curtailed: 0,
    vcns_curtailed_at_cap: 0,
    vcns_curtailed_60s: 0,
    vcns_curtailed_120s: 0,
    vcns_curtailed_300s: 0,
    compliance_pct: null,
    response_lag_median_s: null,
    response_lag_p90_s: null,
    response_lag_p99_s: null,
    response_lag_max_s: null,
    fleet_timeline: [],
    setpoint_dist: [],
    scenario_timeline: null,
    phase_actuals: null,
    window_violations: null,
    ...overrides,
  };
}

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
  const username = `ai_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

describe("AI routes — guards in front of the model (F071)", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  // A second, unrelated account. Registering gets its own org, which is what
  // makes the cross-org assertions real rather than a same-org rehearsal.
  let otherToken: string;
  let otherUserId: string;
  let otherOrgId: string;
  const tmp = mkdtempSync(join(tmpdir(), "vcn-bench-ai-route-"));

  function writeTelemetry(name: string): string {
    const path = join(tmp, name);
    writeFileSync(
      path,
      [
        JSON.stringify({ event_type: "runtime.run_started", ts: { logical_s: 0 } }),
        JSON.stringify({ event_type: "runtime.run_completed", ts: { logical_s: 10 } }),
      ].join("\n") + "\n",
      "utf-8",
    );
    return path;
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

    const o = await registerUser(baseUrl);
    otherToken = o.token;
    otherUserId = o.userId;
    otherOrgId = o.orgId;
    expect(otherOrgId).not.toBe(orgId); // precondition for the isolation cases
  });

  afterAll(() => {
    server?.close();
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // ── GET /api/runs/:id/ai-summary ──────────────────────────────────────────

  describe("GET /api/runs/:id/ai-summary", () => {
    it("401s with no Authorization header", async () => {
      const res = await fetch(`${baseUrl}/api/runs/whatever/ai-summary`);
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).error.code).toBe("UNAUTHORIZED");
    });

    it("404s for a run id that does not exist", async () => {
      const res = await fetch(`${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/ai-summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("NOT_FOUND");
    });

    it("404s — not 403 — for another org's run, and leaks nothing about it", async () => {
      const mem = storage as MemStorage;
      const run = await mem.createRun({
        scenarioName: "other-org-secret", vcnCount: 3,
        userId: otherUserId, orgId: otherOrgId,
      });
      await mem.updateRun(run.id, { telemetryPath: writeTelemetry(`x-${run.id}.jsonl`), status: "completed" });

      const res = await fetch(`${baseUrl}/api/runs/${run.id}/ai-summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(404);
      const text = await res.text();
      // 404 over 403 on purpose: 403 would confirm the id is a real run.
      expect(text).not.toContain("other-org-secret");

      // The other half of the claim: the run's OWN org gets past the org check.
      // Without this, a handler that 404s unconditionally would also pass the
      // assertion above. This one returns a real 200 summary.
      const owner = await fetch(`${baseUrl}/api/runs/${run.id}/ai-summary`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      expect(owner.status).toBe(200);
    });

    it("409 RUN_IN_PROGRESS while the run is still going", async () => {
      const mem = storage as MemStorage;
      const run = await mem.createRun({ scenarioName: "in-flight", vcnCount: 1, userId, orgId });
      await mem.updateRun(run.id, { status: "running" });

      const res = await fetch(`${baseUrl}/api/runs/${run.id}/ai-summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error.code).toBe("RUN_IN_PROGRESS");
    });

    it("404 NO_TELEMETRY for a completed run whose telemetry file is gone", async () => {
      const mem = storage as MemStorage;
      const run = await mem.createRun({ scenarioName: "no-telemetry", vcnCount: 1, userId, orgId });
      await mem.updateRun(run.id, {
        status: "completed",
        telemetryPath: join(tmp, "deliberately-absent.jsonl"),
      });

      const res = await fetch(`${baseUrl}/api/runs/${run.id}/ai-summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("NO_TELEMETRY");
    });

    it("a failed run is allowed through the state gate — only in-progress is refused", async () => {
      const mem = storage as MemStorage;
      const run = await mem.createRun({ scenarioName: "failed-run", vcnCount: 1, userId, orgId });
      await mem.updateRun(run.id, { status: "failed" });

      const res = await fetch(`${baseUrl}/api/runs/${run.id}/ai-summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      // Past the 409, so it fails later on missing telemetry instead. Asserting
      // "not 409" is the point: a failed run is exactly when an operator wants
      // the analysis most.
      expect(res.status).not.toBe(409);
      expect(((await res.json()) as any).error.code).toBe("NO_TELEMETRY");
    });
  });

  // ── POST /api/runs/:id/ai-chat ────────────────────────────────────────────

  describe("POST /api/runs/:id/ai-chat", () => {
    async function chat(runId: string, body: unknown, bearer = token) {
      return fetch(`${baseUrl}/api/runs/${runId}/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      });
    }

    let runId: string;
    const prevApiKey = process.env.ANTHROPIC_API_KEY;

    beforeAll(async () => {
      // The route constructs an Anthropic client unconditionally once past
      // validation; the SDK itself is mocked above, but the route's own
      // `|| throw` guard on this env var still runs first.
      process.env.ANTHROPIC_API_KEY = "test-key";

      const mem = storage as MemStorage;
      const run = await mem.createRun({ scenarioName: "chat-run", vcnCount: 1, userId, orgId });
      await mem.updateRun(run.id, { status: "completed" });
      runId = run.id;
    });

    afterAll(() => {
      process.env.ANTHROPIC_API_KEY = prevApiKey;
      rmSync(join(process.cwd(), "runs", runId), { recursive: true, force: true });
    });

    it("401s with no Authorization header", async () => {
      const res = await fetch(`${baseUrl}/api/runs/${runId}/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], summary: {} }),
      });
      expect(res.status).toBe(401);
    });

    it("404s for another org's run before reading the body at all", async () => {
      const mem = storage as MemStorage;
      const run = await mem.createRun({
        scenarioName: "other-org-chat", vcnCount: 1,
        userId: otherUserId, orgId: otherOrgId,
      });
      await mem.updateRun(run.id, { status: "completed" });

      const res = await chat(run.id, { messages: [{ role: "user", content: "hi" }], summary: {} });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("NOT_FOUND");
    });

    it("400s when messages is missing", async () => {
      const res = await chat(runId, {});
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("INVALID_INPUT");
    });

    it("400s when messages is an empty array", async () => {
      const res = await chat(runId, { messages: [] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("INVALID_INPUT");
    });

    it("400s when messages is not an array", async () => {
      const res = await chat(runId, { messages: "tell me about the run" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("INVALID_INPUT");
    });

    it("the run lookup runs BEFORE body validation", async () => {
      // An unknown run with a body that is also invalid must report the run,
      // not the body. Reversing the order would tell an unauthenticated-ish
      // caller which run ids exist by which error they get back.
      const res = await chat("00000000-0000-0000-0000-000000000000", { messages: [], summary: null });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("NOT_FOUND");
    });

    // ── CR-01 regression: the system prompt must come from the server's own
    // cached summary, never from the client-supplied body field ──────────────

    it("409 SUMMARY_NOT_READY when no server-side cached summary exists yet, even with a full summary object in the body", async () => {
      // Before this fix, a client-supplied `summary` was accepted and used
      // directly to build the system prompt, with no server-side cache lookup
      // at all. This proves the body field is no longer a substitute for one.
      const res = await chat(runId, {
        messages: [{ role: "user", content: "hi" }],
        summary: { cap_provenance: { source: "site_limit_schedule", injection: "applied", verified: true } },
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as any).error.code).toBe("SUMMARY_NOT_READY");
    });

    it("a forged cap_provenance.verified in the request body cannot flip an unverified cached cap to verified in the system prompt", async () => {
      // Real, server-side cached summary: the cap was only ever REQUESTED
      // (scenario_declared / not_attempted), so the real system prompt must
      // carry the UNVERIFIED CAP caveat.
      cacheSummary(runId, realSummary(runId));
      const before = capturedSystemPrompts.length;

      const res = await chat(runId, {
        messages: [{ role: "user", content: "did the fleet comply?" }],
        // Forged: claims the cap WAS dispatched and verified. If this reached
        // buildSystemPrompt, the UNVERIFIED CAP caveat would vanish.
        summary: realSummary(runId, {
          cap_provenance: { source: "site_limit_schedule", injection: "applied", verified: true },
        }),
      });

      // Reaching the (mocked) Anthropic client means the route got past both
      // the messages check and the SUMMARY_NOT_READY gate using the real
      // cached summary — a non-200 here would mean this test proved nothing
      // about the prompt itself.
      expect(res.status).toBe(200);
      expect(capturedSystemPrompts.length).toBe(before + 1);
      const prompt = capturedSystemPrompts[capturedSystemPrompts.length - 1];
      expect(prompt).toContain("UNVERIFIED CAP");
    });
  });
});
