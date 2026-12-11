// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 34 Security Hardening — Integration test scaffold (Wave 0)
 *
 * This file covers SEC-02 through SEC-06 behaviors. It is created in Wave 0
 * as a Nyquist prerequisite — all describe blocks are present but most
 * assertions will FAIL until downstream plans land:
 *   - Plan 03: helmet (security headers), 403→404 fix
 *   - Plan 04: rate limiters (registerRateLimiter, runCreationRateLimiter, fileUploadRateLimiter)
 *   - Plan 05: YAML size cap, multer error mapping
 *
 * Rate limiter isolation: each nested describe that hits a rate-limited endpoint
 * owns its own beforeEach that resets only its limiter (addresses REVIEWS HIGH #3).
 * Using beforeEach (not beforeAll) ensures each it() starts with a fresh counter
 * since multiple tests in the same process share the 127.0.0.1 IP key.
 *
 * Security note: test credentials are randomized — no env var secrets are logged.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import helmet from "helmet";
import { createServer, type Server } from "http";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";

// ============================================================================
// Shared test app setup
// ============================================================================

async function createTestApp(): Promise<{ app: ReturnType<typeof express>; httpServer: ReturnType<typeof createServer>; baseUrl: string }> {
  const app = express();
  // Limit raised to 2 MB to match server/index.ts — required for the MAX_YAML_BYTES
  // guard (512 KB) in routes.ts to run before Express's body-parser limit fires.
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: false }));
  // Apply helmet before setupAuth so headers appear on ALL responses (200 and 401/error paths)
  // Mirrors the order in server/index.ts — required for the "security headers" test block (SEC-04)
  app.use(helmet());
  setupAuth(app);
  const httpServer = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { app, httpServer, baseUrl };
}

// ============================================================================
// Two-user cross-org helper (mirrored verbatim from routes.compare.test.ts)
// ============================================================================

async function registerAndGetAuth(baseUrl: string): Promise<{
  token: string;
  userId: string;
  orgId: string;
}> {
  const username = `sec_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

// ============================================================================
// Phase 34 security test suite
// ============================================================================

describe("phase 34 security", () => {

  // ==========================================================================
  // 1. cross-org 404 for POST /api/runs (SEC-03)
  // ==========================================================================

  describe("cross-org 404 for POST /api/runs", () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const testApp = await createTestApp();
      server = testApp.httpServer;
      baseUrl = testApp.baseUrl;
    });

    afterAll(() => {
      server?.close();
    });

    it("returns 404 NOT_FOUND when scenarioId belongs to a different org", async () => {
      // Register org A (creates scenario) and org B (the attacker)
      const orgA = await registerAndGetAuth(baseUrl);
      const orgB = await registerAndGetAuth(baseUrl);

      // Org A creates a scenario
      const scenRes = await fetch(`${baseUrl}/api/scenarios/db`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${orgA.token}`,
        },
        body: JSON.stringify({
          name: "org-a-scenario",
          yamlContent: "scenario:\n  name: test\n  vcns: []\n",
        }),
      });
      const scenBody = (await scenRes.json()) as { id: string };
      const orgAScenarioId = scenBody.id;

      // Org B attempts to start a run with org A's scenarioId
      const res = await fetch(`${baseUrl}/api/runs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${orgB.token}`,
        },
        body: JSON.stringify({
          scenarioId: orgAScenarioId,
          csmsUrl: "ws://localhost:9999",
          vcnCount: 1,
        }),
      });

      // SEC-03: must return 404 NOT_FOUND — NOT 403 FORBIDDEN (existence leak)
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("NOT_FOUND");
    });
  });

  // ==========================================================================
  // 2. security headers (SEC-04)
  // Headers must be present on BOTH 200 (authenticated) AND error (401) responses.
  // Addresses REVIEWS Codex Plan 01 MEDIUM: header coverage must be verified on
  // non-200 (error) response paths, not only on the 200 path.
  // ==========================================================================

  describe("security headers", () => {
    let server: Server;
    let baseUrl: string;
    let token: string;

    beforeAll(async () => {
      const testApp = await createTestApp();
      server = testApp.httpServer;
      baseUrl = testApp.baseUrl;

      const auth = await registerAndGetAuth(baseUrl);
      token = auth.token;
    });

    afterAll(() => {
      server?.close();
    });

    it("all 5 headers present on 200 responses (authenticated GET /api/runs)", async () => {
      const res = await fetch(`${baseUrl}/api/runs`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      // helmet will set these — fails until Plan 03 lands
      expect(res.headers.get("strict-transport-security")).toBeTruthy();
      expect(res.headers.get("content-security-policy")).toBeTruthy();
      expect(res.headers.get("x-frame-options")).toBeTruthy();
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBeTruthy();
    });

    it("all 5 headers present on error (401) responses — unauthenticated GET /api/runs", async () => {
      // Sends NO Authorization header — gets a 401 (error path)
      // This verifies helmet coverage on non-200 responses, closing the
      // REVIEWS Codex Plan 01 MEDIUM concern.
      const res = await fetch(`${baseUrl}/api/runs`);
      expect(res.status).toBe(401);
      expect(res.headers.get("strict-transport-security")).toBeTruthy();
      expect(res.headers.get("content-security-policy")).toBeTruthy();
      expect(res.headers.get("x-frame-options")).toBeTruthy();
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBeTruthy();
    });
  });

  // ==========================================================================
  // 3. rate limiters (SEC-05)
  // Each nested describe owns its own beforeEach resetting only its limiter.
  // beforeEach (not beforeAll) ensures per-it() counter isolation when tests
  // share the 127.0.0.1 IP key (addresses REVIEWS HIGH #3).
  // ==========================================================================

  describe("rate limiters", () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const testApp = await createTestApp();
      server = testApp.httpServer;
      baseUrl = testApp.baseUrl;
    });

    afterAll(() => {
      server?.close();
    });

    // ---- Register rate limiter (5 req/hour/IP) ----

    describe("register", () => {
      beforeEach(async () => {
        // Dynamic import so the import error is runtime (not compile-time) when
        // Plan 04 has not yet landed. This turns green when Plan 04 exports
        // registerRateLimiter from auth.ts.
        const { registerRateLimiter } = await import("./auth.js") as any;
        registerRateLimiter.resetKey("127.0.0.1");
      });

      it("returns 429 after 5 successful registrations", async () => {
        // 5 successful registrations — all should pass
        for (let i = 0; i < 5; i++) {
          const username = `rl_reg_${Date.now()}_${i}_${Math.random().toString(36).slice(2)}`;
          const res = await fetch(`${baseUrl}/api/auth/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, password: "testpass123" }),
          });
          expect(res.status).not.toBe(429);
        }
        // 6th request must hit the rate limit
        const username = `rl_reg_overflow_${Date.now()}`;
        const res = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password: "testpass123" }),
        });
        expect(res.status).toBe(429);
      });
    });

    // ---- Run creation rate limiter (20 req/minute/IP) ----

    describe("run creation", () => {
      beforeEach(async () => {
        const { runCreationRateLimiter, registerRateLimiter } = await import("./auth.js") as any;
        runCreationRateLimiter.resetKey("127.0.0.1");
        // Also reset registerRateLimiter — this test calls registerAndGetAuth() which hits
        // /api/auth/register; the "register" describe above may have exhausted the 5/hr limit.
        registerRateLimiter?.resetKey("127.0.0.1");
      });

      it("returns 429 after 20 run creation requests", async () => {
        const auth = await registerAndGetAuth(baseUrl);

        // 20 POST /api/runs — each returns non-429 (may be 400 INVALID_INPUT
        // because csmsUrl is fake, but the rate limiter allows them through)
        for (let i = 0; i < 20; i++) {
          const res = await fetch(`${baseUrl}/api/runs`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${auth.token}`,
            },
            body: JSON.stringify({
              scenario: "non_existent_scenario",
              csmsUrl: "ws://localhost:9999",
              vcnCount: 1,
            }),
          });
          expect(res.status).not.toBe(429);
        }
        // 21st request must be rate-limited
        const res = await fetch(`${baseUrl}/api/runs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.token}`,
          },
          body: JSON.stringify({
            scenario: "non_existent_scenario",
            csmsUrl: "ws://localhost:9999",
            vcnCount: 1,
          }),
        });
        expect(res.status).toBe(429);
      });
    });

    // ---- File upload rate limiter (10 req/minute/IP) ----

    describe("file upload", () => {
      beforeEach(async () => {
        const { fileUploadRateLimiter, registerRateLimiter } = await import("./auth.js") as any;
        fileUploadRateLimiter.resetKey("127.0.0.1");
        // Also reset registerRateLimiter — this test calls registerAndGetAuth() which hits
        // /api/auth/register; prior describe blocks may have exhausted the 5/hr limit.
        registerRateLimiter?.resetKey("127.0.0.1");
      });

      it("returns 429 after 10 file upload requests", async () => {
        const auth = await registerAndGetAuth(baseUrl);

        // 10 uploads — each returns non-429 (may be 400 for wrong file type
        // since we send a small .zip to avoid the 200 MB limit)
        const zipContent = Buffer.from("PK\x03\x04", "binary"); // minimal ZIP magic bytes
        for (let i = 0; i < 10; i++) {
          const form = new FormData();
          form.append(
            "auditPack",
            new Blob([zipContent], { type: "application/zip" }),
            "test.zip",
          );
          const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
            method: "POST",
            headers: { Authorization: `Bearer ${auth.token}` },
            body: form,
          });
          expect(res.status).not.toBe(429);
        }
        // 11th request must be rate-limited
        const form = new FormData();
        form.append(
          "auditPack",
          new Blob([zipContent], { type: "application/zip" }),
          "test.zip",
        );
        const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
          method: "POST",
          headers: { Authorization: `Bearer ${auth.token}` },
          body: form,
        });
        expect(res.status).toBe(429);
      });
    });

    // ---- Preview rate limiter (120 req/minute/IP) — F028 ----

    describe("preview", () => {
      beforeEach(async () => {
        const { previewRateLimiter, registerRateLimiter } = await import("./auth.js") as any;
        previewRateLimiter.resetKey("127.0.0.1");
        registerRateLimiter?.resetKey("127.0.0.1");
      });

      it("returns 429 after 120 preview requests", async () => {
        const auth = await registerAndGetAuth(baseUrl);
        // A two-event scenario: real shapes cost ~1 ms, so 121 round trips are cheap.
        const body = JSON.stringify({
          scenario: {
            vcn_cohort: { count: 1 },
            timeline: [
              { type: "session.start", at_ms: 0, target: "all" },
              { type: "session.stop", at_ms: 1000, target: "all" },
            ],
          },
        });
        const post = () =>
          fetch(`${baseUrl}/api/preview`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
            body,
          });

        for (let i = 0; i < 120; i++) {
          expect((await post()).status).not.toBe(429);
        }
        expect((await post()).status).toBe(429);
      }, 60000);

      it("rejects an oversized timeline with 400 PREVIEW_ERROR before simulating", async () => {
        const auth = await registerAndGetAuth(baseUrl);
        const timeline: object[] = [{ type: "session.start", at_ms: 0, target: "all" }];
        for (let i = 1; i < 2500; i++) {
          timeline.push({ type: "control.setpoint", at_ms: 0, target: "all", params: { kw: 7 } });
        }
        timeline.push({ type: "session.stop", at_ms: 200_000, target: "all" });

        const t0 = Date.now();
        const res = await fetch(`${baseUrl}/api/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
          body: JSON.stringify({ scenario: { vcn_cohort: { count: 20 }, timeline } }),
        });
        const elapsed = Date.now() - t0;

        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error.code).toBe("PREVIEW_ERROR");
        // "before simulating" is the load-bearing half: a cap checked after the
        // step loop would still have blocked the event loop for minutes.
        expect(elapsed).toBeLessThan(3000);
      }, 200000);
    });

    // ---- AI chat rate limiter (20 req/minute/IP) — WR-03 ----

    describe("ai-chat", () => {
      beforeEach(async () => {
        const { aiChatRateLimiter, registerRateLimiter } = await import("./auth.js") as any;
        aiChatRateLimiter?.resetKey("127.0.0.1");
        registerRateLimiter?.resetKey("127.0.0.1");
      });

      it("returns 429 after 20 ai-chat requests", async () => {
        const auth = await registerAndGetAuth(baseUrl);
        // An unknown run id 404s fast, before any cache lookup or model call —
        // the rate limiter sits in front of that and must still count it.
        const post = () =>
          fetch(`${baseUrl}/api/runs/00000000-0000-0000-0000-000000000000/ai-chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
            body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
          });

        for (let i = 0; i < 20; i++) {
          expect((await post()).status).not.toBe(429);
        }
        expect((await post()).status).toBe(429);
      });
    });
  });

  // ==========================================================================
  // 4. YAML input validation (SEC-06, FINDING D-1)
  // POST /api/scenarios/db and PUT /api/scenarios/db/:id must reject oversized
  // yamlContent with 400 INVALID_INPUT.
  // ==========================================================================

  describe("YAML input validation", () => {
    let server: Server;
    let baseUrl: string;
    let token: string;

    beforeAll(async () => {
      // Defense-in-depth: reset all four limiters once before this block
      // so that prior describe blocks don't cause YAML tests to fail with 429.
      // The per-describe beforeEach resets in the rate-limiter block take
      // precedence within their own scopes.
      try {
        const authModule = await import("./auth.js") as any;
        authModule.registerRateLimiter?.resetKey("127.0.0.1");
        authModule.runCreationRateLimiter?.resetKey("127.0.0.1");
        authModule.fileUploadRateLimiter?.resetKey("127.0.0.1");
        authModule.loginRateLimiter?.resetKey("127.0.0.1");
        authModule.aiChatRateLimiter?.resetKey("127.0.0.1");
      } catch {
        // Plan 04 not yet landed — ignore missing exports
      }

      const testApp = await createTestApp();
      server = testApp.httpServer;
      baseUrl = testApp.baseUrl;

      const auth = await registerAndGetAuth(baseUrl);
      token = auth.token;
    });

    afterAll(() => {
      server?.close();
    });

    it("YAML size cap (create): POST /api/scenarios/db with 600 KB yamlContent returns 400 INVALID_INPUT", async () => {
      // 600 * 1024 characters — exceeds the 512 KB MAX_YAML_BYTES cap in Plan 05
      const oversizedYaml = "x".repeat(600 * 1024);
      const res = await fetch(`${baseUrl}/api/scenarios/db`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: "oversize-test",
          yamlContent: oversizedYaml,
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_INPUT");
    });

    it("YAML size cap (update): PUT /api/scenarios/db/:id with 600 KB yamlContent returns 400 INVALID_INPUT", async () => {
      // First create a valid scenario to get an ID to update
      const createRes = await fetch(`${baseUrl}/api/scenarios/db`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: "update-oversize-test",
          yamlContent: "scenario:\n  name: valid\n",
        }),
      });
      const created = (await createRes.json()) as { id: string };
      const scenarioId = created.id;

      const oversizedYaml = "y".repeat(600 * 1024);
      const res = await fetch(`${baseUrl}/api/scenarios/db/${scenarioId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ yamlContent: oversizedYaml }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_INPUT");
    });
  });

  // ==========================================================================
  // 5. multer error mapping (SEC-06, FINDING D-2)
  // ==========================================================================

  describe("multer error mapping", () => {
    let server: Server;
    let baseUrl: string;
    let token: string;

    beforeAll(async () => {
      const testApp = await createTestApp();
      server = testApp.httpServer;
      baseUrl = testApp.baseUrl;

      const auth = await registerAndGetAuth(baseUrl);
      token = auth.token;
    });

    afterAll(() => {
      server?.close();
    });

    // F072 — this was the repo's only `it.todo`, parked because LIMIT_FILE_SIZE
    // needs a genuine 200 MB upload. But writing only that test would have been
    // a trap: the handler used to map EVERY MulterError to FILE_TOO_LARGE, so a
    // LIMIT_FILE_SIZE-only test passes against the bug and locks it in.
    //
    // LIMIT_UNEXPECTED_FILE IS triggerable for real — send the file under a
    // field name multer is not expecting — so it is the honest test here. It
    // fails against the old always-FILE_TOO_LARGE handler.
    it("wrong field name → 400 UNEXPECTED_FIELD, not FILE_TOO_LARGE", async () => {
      const form = new FormData();
      form.append(
        "wrongFieldName",
        new Blob(["PK\x03\x04"], { type: "application/zip" }),
        "pack.zip",
      );
      const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("UNEXPECTED_FIELD");
      // The specific regression: a field-name mistake must not be reported as a
      // size problem, or the caller goes off shrinking a file that was fine.
      expect(body.error.code).not.toBe("FILE_TOO_LARGE");
      expect(body.error.message).toMatch(/auditPack/);
    });

    // Still cannot be driven end-to-end without a real 200 MB body. Asserted at
    // the unit level in server/routes.multerErrors.test.ts instead.

    it("wrong-mimetype → 400 INVALID_FILE_TYPE", async () => {
      // Send a .txt file with text/plain mimetype — auditUpload fileFilter
      // calls cb(new Error("Only ZIP files are accepted")) for non-ZIP files.
      // Plan 05 wires the multer callback wrapper to map this to 400 INVALID_FILE_TYPE.
      const form = new FormData();
      form.append(
        "auditPack",
        new Blob(["this is a text file"], { type: "text/plain" }),
        "notazip.txt",
      );
      const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_FILE_TYPE");
    });
  });
});
