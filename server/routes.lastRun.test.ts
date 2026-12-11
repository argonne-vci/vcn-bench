// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 42 plan 03 — the two fixed sub-path read endpoints:
 * `GET /api/runs/last-declared` (prefill source) and `GET /api/runs/tags`
 * (org tag vocabulary for autocomplete).
 *
 * Both MUST be registered above `GET /api/runs/:id`, and the last test in this
 * file asserts that ordering against the source file rather than by eye.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { readFileSync } from "fs";
import { join } from "path";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";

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
  const { registerRateLimiter } = await import("./auth.js");
  registerRateLimiter?.resetKey("127.0.0.1");
  const username = `last_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

describe("GET /api/runs/last-declared and GET /api/runs/tags", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
  let freshToken: string;
  let otherToken: string;
  let otherUserId: string;
  let otherOrgId: string;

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
    otherToken = other.token;
    otherUserId = other.userId;
    otherOrgId = other.orgId;

    // A third account that never creates a run — the first-time-user case.
    freshToken = (await registerAndGetAuth(baseUrl)).token;
  });

  afterAll(() => {
    server?.close();
  });

  function get(path: string, authToken: string | null = token) {
    return fetch(`${baseUrl}${path}`, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
    });
  }

  it("returns the eight prefill fields and omits label", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({
      scenarioName: "scn-prefill",
      vcnCount: 1,
      userId,
      orgId,
      label: "run-specific label",
      csmsProduct: "CitrineOS",
      csmsVersion: "v1.8.3",
      environment: "EC2 m6i.2xlarge",
      tags: ["scale", "regression"],
      operatorMetadata: { algorithm: "opti-vgi", ticket: "VCN-BENCH-42", operator: "demo_operator", notes: "clean ramp" },
    });
    await mem.updateRun(run.id, { createdAt: new Date(Date.now() + 60_000) });

    const res = await get("/api/runs/last-declared");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    // A stale label carried forward would lie in the run list.
    expect(body).not.toHaveProperty("label");
    expect(body.csmsProduct).toBe("CitrineOS");
    expect(body.csmsVersion).toBe("v1.8.3");
    expect(body.environment).toBe("EC2 m6i.2xlarge");
    expect(body.tags).toEqual(["scale", "regression"]);
    expect(body.operatorMetadata).toEqual({
      algorithm: "opti-vgi",
      ticket: "VCN-BENCH-42",
      operator: "demo_operator",
      notes: "clean ramp",
    });
  });

  it("returns 200 with an empty result — not 404 — for a user with no prior run", async () => {
    const res = await get("/api/runs/last-declared", freshToken);
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(404);
    expect(await res.json()).toEqual({});
  });

  it("never returns a run created by another user in the same org", async () => {
    const mem = storage as MemStorage;
    // Same org, different user, newer than anything the primary user owns.
    const foreign = await mem.createRun({
      scenarioName: "scn-teammate",
      vcnCount: 1,
      userId: otherUserId,
      orgId,
      environment: "teammate-laptop",
      csmsProduct: "TeammateCSMS",
    });
    await mem.updateRun(foreign.id, { createdAt: new Date(Date.now() + 600_000) });

    const res = await get("/api/runs/last-declared");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.environment).not.toBe("teammate-laptop");
    expect(body.csmsProduct).toBe("CitrineOS");
  });

  it("is handled by the last-declared route, not by the :id handler", async () => {
    const res = await get("/api/runs/last-declared");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { error?: { code: string } };
    // The :id handler would answer 404 NOT_FOUND for the literal segment.
    expect(body.error).toBeUndefined();
  });

  it("returns the distinct sorted tags used in the caller's org", async () => {
    const mem = storage as MemStorage;
    await mem.createRun({
      scenarioName: "scn-t1", vcnCount: 1, userId, orgId, tags: ["zulu", "scale"],
    });
    await mem.createRun({
      scenarioName: "scn-t2", vcnCount: 1, userId, orgId, tags: ["scale", "alpha"],
    });

    const res = await get("/api/runs/tags");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tags: string[] };
    expect(body.tags).toEqual(["alpha", "regression", "scale", "zulu"]);
    // No duplicate differing only in case — tags are normalised on write.
    expect(new Set(body.tags).size).toBe(body.tags.length);
  });

  it("never returns another org's tags", async () => {
    const mem = storage as MemStorage;
    await mem.createRun({
      scenarioName: "scn-other-org",
      vcnCount: 1,
      userId: otherUserId,
      orgId: otherOrgId,
      tags: ["secret-other-org-tag"],
    });

    const mine = (await (await get("/api/runs/tags")).json()) as { tags: string[] };
    expect(mine.tags).not.toContain("secret-other-org-tag");

    const theirs = (await (await get("/api/runs/tags", otherToken)).json()) as { tags: string[] };
    expect(theirs.tags).toEqual(["secret-other-org-tag"]);
  });

  it("returns an empty array — not a 404 — for an org with no tagged runs", async () => {
    const res = await get("/api/runs/tags", freshToken);
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(404);
    const body = (await res.json()) as { tags: string[] };
    expect(body.tags).toEqual([]);
  });

  it("requires auth on both endpoints", async () => {
    expect((await get("/api/runs/last-declared", null)).status).toBe(401);
    expect((await get("/api/runs/tags", null)).status).toBe(401);
  });

  it("registers both fixed sub-paths ABOVE the /api/runs/:id wildcard", () => {
    const lines = readFileSync(join(process.cwd(), "server/routes.ts"), "utf-8").split("\n");
    const lineOf = (needle: string) => lines.findIndex((l) => l.includes(needle));

    const lastDeclared = lineOf('"/api/runs/last-declared"');
    const tags = lineOf('"/api/runs/tags"');
    const wildcard = lineOf('"/api/runs/:id"');

    expect(lastDeclared).toBeGreaterThan(-1);
    expect(tags).toBeGreaterThan(-1);
    expect(wildcard).toBeGreaterThan(-1);
    expect(lastDeclared).toBeLessThan(wildcard);
    expect(tags).toBeLessThan(wildcard);
  });

  it("exposes both storage methods on MemStorage", async () => {
    const mem = storage as MemStorage;
    expect(typeof mem.getLastDeclaredMetadataForUser).toBe("function");
    expect(typeof mem.listOrgTags).toBe("function");
    expect(await mem.getLastDeclaredMetadataForUser("no-such-user")).toBeNull();
    expect(await mem.listOrgTags("no-such-org")).toEqual([]);
  });
});
