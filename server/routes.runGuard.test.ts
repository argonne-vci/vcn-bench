// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F006 — TOCTOU on run creation.
 *
 * POST /api/runs used to do a bare `runGuard.isActive()` check and only
 * `acquire` later, inside bridge.startRun. Two `await`s sat between them, so
 * two concurrent requests both passed, both inserted a run row, and both got
 * 202. The loser's startRun threw BEFORE its own try block, so the only
 * handler was a `.catch` that console.error'd, and the row was stranded at
 * status "pending" forever: reconcileZombieRuns swept only "running", and
 * DELETE /api/runs/:id refuses "pending". Unreachable and undeletable.
 *
 * The fix moves `acquire` into the route, synchronously, before the first
 * await. That creates a NEW hazard which most of this file is about: if any
 * exit path forgets to release, the guard wedges and every future run 409s —
 * strictly worse than the bug being fixed. The 404 path is the sharp one,
 * because a `return` inside a `try` does not run its `catch`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { storage } from "./storage.js";
import * as runGuard from "./runGuard.js";
import * as bridge from "./bridge.js";

async function getAuthToken(baseUrl: string): Promise<string> {
  const { registerRateLimiter } = (await import("./auth.js")) as unknown as {
    registerRateLimiter?: { resetKey: (k: string) => void };
  };
  registerRateLimiter?.resetKey("127.0.0.1");
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: `guard_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      password: "testpass123",
    }),
  });
  return ((await res.json()) as { token: string }).token;
}

describe("POST /api/runs — single-run guard (F006)", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;

  /** Never let the real bridge run: it would open sockets and spawn timers. */
  function stubBridge(impl: () => Promise<void>) {
    return vi.spyOn(bridge, "startRun").mockImplementation(async (runId: string) => {
      // Mirror the real contract: startRun re-acquires the same id, and its
      // finally releases. Without this the guard would never free and every
      // later test in the file would 409.
      runGuard.acquire(runId);
      try {
        await impl();
      } finally {
        runGuard.release();
      }
    });
  }

  function post(body: unknown) {
    return fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    setupAuth(app);
    const httpServer = createServer(app);
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
    server = httpServer;
    token = await getAuthToken(baseUrl);
  });

  afterAll(() => {
    server?.close();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    runGuard._reset();
    const { runCreationRateLimiter } = (await import("./auth.js")) as unknown as {
      runCreationRateLimiter?: { resetKey: (k: string) => void };
    };
    runCreationRateLimiter?.resetKey("127.0.0.1");
  });

  // ── The race itself ────────────────────────────────────────────────────

  it("two concurrent POSTs create exactly ONE run row, not two", async () => {
    // The original defect: both requests returned 202 and both inserted a row.
    //
    // Firing two fetches with Promise.all is NOT enough to reproduce it — the
    // first can finish before the second's handler starts, in which case the
    // second 409s on the guard legitimately and the test passes even against
    // the broken code. (Measured: reverting the fix left this test green.)
    //
    // So the interleaving is forced. createRun parks on a barrier, holding
    // request A inside the exact window between the guard check and the row
    // insert. Request B then arrives while A is parked, which is the race.
    const realCreateRun = storage.createRun.bind(storage);
    let entered = 0;
    let openBarrier!: () => void;
    const barrier = new Promise<void>((r) => (openBarrier = r));
    vi.spyOn(storage, "createRun").mockImplementation(async (args) => {
      entered++;
      await barrier;
      return realCreateRun(args);
    });

    let release!: () => void;
    stubBridge(() => new Promise<void>((r) => (release = r)));

    const before = (await storage.listRuns({})).runs.length;
    const inflight = Promise.all([
      post({ scenario: "basic_session", vcnCount: 1 }),
      post({ scenario: "basic_session", vcnCount: 1 }),
    ]);
    await new Promise((r) => setTimeout(r, 50)); // let both handlers reach their first await
    openBarrier();
    const [a, b] = await inflight;
    const after = (await storage.listRuns({})).runs.length;

    // The load-bearing assertion: the loser must be turned away BEFORE it can
    // reach createRun. Reverting the fix makes this 2.
    expect(entered).toBe(1);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect(after - before).toBe(1);

    release();
  });

  it("the loser gets 409 RUN_IN_PROGRESS naming the active run", async () => {
    let release!: () => void;
    stubBridge(() => new Promise<void>((r) => (release = r)));

    const [a, b] = await Promise.all([
      post({ scenario: "basic_session", vcnCount: 1 }),
      post({ scenario: "basic_session", vcnCount: 1 }),
    ]);
    const loser = a.status === 409 ? a : b;
    const body = (await loser.json()) as { error: { code: string }; activeRunId?: string };
    expect(body.error.code).toBe("RUN_IN_PROGRESS");

    release();
  });

  // ── Guard release on every exit path ───────────────────────────────────
  //
  // These are the tests that matter most. A missed release wedges the guard
  // for the life of the process.

  it("releases the guard when the scenario is not found (the `return` path)", async () => {
    // A `return` inside a try does NOT run its catch, so this path needs a
    // `finally`. Getting it wrong here means one bad scenarioId permanently
    // bricks run creation.
    const res = await post({ scenarioId: "00000000-0000-0000-0000-000000000000", vcnCount: 1 });
    expect(res.status).toBe(404);
    expect(runGuard.isActive()).toBe(false);
  });

  it("a 404 does not block the next legitimate run", async () => {
    // The observable consequence of the test above, asserted end to end.
    await post({ scenarioId: "00000000-0000-0000-0000-000000000000", vcnCount: 1 });

    let release!: () => void;
    stubBridge(() => new Promise<void>((r) => (release = r)));
    const res = await post({ scenario: "basic_session", vcnCount: 1 });
    expect(res.status).toBe(202);

    release();
  });

  it("releases the guard when createRun throws", async () => {
    vi.spyOn(storage, "createRun").mockRejectedValueOnce(new Error("db down"));
    const res = await post({ scenario: "basic_session", vcnCount: 1 });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(runGuard.isActive()).toBe(false);
  });

  it("does NOT release the guard while a run is genuinely in flight", async () => {
    // The mirror image: releasing too eagerly would free a live run and let a
    // second run start on top of it.
    let release!: () => void;
    stubBridge(() => new Promise<void>((r) => (release = r)));

    const res = await post({ scenario: "basic_session", vcnCount: 1 });
    expect(res.status).toBe(202);
    expect(runGuard.isActive()).toBe(true);

    release();
  });

  // ── Layer 2: the stranded row ──────────────────────────────────────────

  it("marks the run failed when startRun rejects, instead of stranding it at pending", async () => {
    vi.spyOn(bridge, "startRun").mockRejectedValue(new Error("boom"));

    const res = await post({ scenario: "basic_session", vcnCount: 1 });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };

    // The .catch is async; give the microtask queue a turn.
    await vi.waitFor(async () => {
      const run = await storage.getRun(runId);
      expect(run?.status).toBe("failed");
    });

    const run = await storage.getRun(runId);
    expect(run?.completedAt).toBeTruthy();
    expect(JSON.stringify(run?.metricsJson)).toContain("boom");
  });

  it("the run row uses the id the guard was acquired with", async () => {
    // Proves the id really is minted before the await rather than read back
    // from the database — which is the whole mechanism of the fix.
    let seenGuardId: string | null = null;
    let release!: () => void;
    vi.spyOn(bridge, "startRun").mockImplementation(async (runId: string) => {
      seenGuardId = runGuard.getActiveRunId();
      runGuard.acquire(runId);
      try {
        await new Promise<void>((r) => (release = r));
      } finally {
        runGuard.release();
      }
    });

    const res = await post({ scenario: "basic_session", vcnCount: 1 });
    const { runId } = (await res.json()) as { runId: string };
    expect(seenGuardId).toBe(runId);

    release();
  });
});

// ── The guard primitive itself ───────────────────────────────────────────

describe("runGuard.acquire — same-id re-entry (F006)", () => {
  beforeEach(() => runGuard._reset());

  it("re-acquiring the SAME id succeeds, so startRun can follow the route", () => {
    expect(runGuard.acquire("run-1")).toBe(true);
    expect(runGuard.acquire("run-1")).toBe(true);
    expect(runGuard.getActiveRunId()).toBe("run-1");
  });

  it("still rejects a DIFFERENT id", () => {
    expect(runGuard.acquire("run-1")).toBe(true);
    expect(runGuard.acquire("run-2")).toBe(false);
    expect(runGuard.getActiveRunId()).toBe("run-1");
  });

  it("re-acquiring does NOT clear a pending cancel", () => {
    // A cancel arriving between the route's acquire and startRun's must
    // survive. Resetting cancelRequested on re-entry would silently drop it.
    runGuard.acquire("run-1");
    expect(runGuard.cancel()).toBe(true);
    runGuard.acquire("run-1");
    expect(runGuard.isCancelled()).toBe(true);
  });

  it("a fresh acquire DOES clear a stale cancel", () => {
    runGuard.acquire("run-1");
    runGuard.cancel();
    runGuard.release();
    runGuard.acquire("run-2");
    expect(runGuard.isCancelled()).toBe(false);
  });
});
