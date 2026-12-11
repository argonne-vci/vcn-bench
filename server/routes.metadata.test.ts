// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 42 plan 03 — `PATCH /api/runs/:id/metadata`, the app's first PATCH route.
 *
 * Split per-concern like `routes.compare.test.ts` / `routes.ai.test.ts` rather
 * than appended to `routes.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { readFileSync } from "fs";
import { join } from "path";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";
import { MAX_TAGS } from "@shared/declared-metadata";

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
  const username = `meta_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "testpass123" }),
  });
  const body = (await res.json()) as { token: string; user: { id: string; orgId: string } };
  return { token: body.token, userId: body.user.id, orgId: body.user.orgId };
}

describe("PATCH /api/runs/:id/metadata", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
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
    otherUserId = other.userId;
    otherOrgId = other.orgId;
  });

  afterAll(() => {
    server?.close();
  });

  function patch(id: string, body: unknown, authToken: string | null = token) {
    return fetch(`${baseUrl}/api/runs/${id}/metadata`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it("updates one declared field and leaves every other field untouched", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({
      scenarioName: "scn-patch",
      vcnCount: 7,
      userId,
      orgId,
      csmsProduct: "CitrineOS",
      environment: "EC2",
    });

    const res = await patch(run.id, { label: "500 VCN after B1 patch" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      label: string;
      csmsProduct: string;
      environment: string;
      vcnCount: number;
      scenarioName: string;
    };
    expect(body.id).toBe(run.id);
    expect(body.label).toBe("500 VCN after B1 patch");
    expect(body.csmsProduct).toBe("CitrineOS");
    expect(body.environment).toBe("EC2");
    expect(body.vcnCount).toBe(7);
    expect(body.scenarioName).toBe("scn-patch");

    const stored = await mem.getRun(run.id);
    expect(stored!.label).toBe("500 VCN after B1 patch");
  });

  it("returns 404 NOT_FOUND for a run in another org, with the exact envelope", async () => {
    const mem = storage as MemStorage;
    const foreign = await mem.createRun({
      scenarioName: "scn-foreign",
      vcnCount: 1,
      userId: otherUserId,
      orgId: otherOrgId,
      label: "theirs",
    });

    const res = await patch(foreign.id, { label: "mine now" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Run not found" },
    });

    const stored = await mem.getRun(foreign.id);
    expect(stored!.label).toBe("theirs");
  });

  it("returns 404 NOT_FOUND for a run id that does not exist", async () => {
    const res = await patch("11111111-2222-3333-4444-555555555555", { label: "x" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("normalises tags on write — mixed case and padding collapse", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-tags", vcnCount: 1, userId, orgId });

    const res = await patch(run.id, { tags: ["Scale", " scale ", "Regression"] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tags: string[] };
    expect(body.tags).toEqual(["scale", "regression"]);

    const stored = await mem.getRun(run.id);
    expect(stored!.tags).toEqual(["scale", "regression"]);
  });

  it("rejects an unknown key inside operatorMetadata with 400 INVALID_INPUT", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-strict", vcnCount: 1, userId, orgId });

    const res = await patch(run.id, {
      operatorMetadata: { ticket: "VCN-BENCH-42", freeform: "nope" },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(typeof body.error.message).toBe("string");

    const stored = await mem.getRun(run.id);
    expect(stored!.operatorMetadata).toBeNull();
  });

  it("rejects an over-long tag with 400 INVALID_INPUT", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-longtag", vcnCount: 1, userId, orgId });
    const res = await patch(run.id, { tags: ["x".repeat(500)] });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_INPUT");
  });

  it("ignores a status field in the body — the stored status does not move", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-status", vcnCount: 1, userId, orgId });
    await mem.updateRun(run.id, { status: "completed", score: 91 });

    const res = await patch(run.id, { label: "renamed", status: "failed", score: 1 });
    expect(res.status).toBe(200);

    const stored = await mem.getRun(run.id);
    expect(stored!.status).toBe("completed");
    expect(stored!.score).toBe(91);
    expect(stored!.label).toBe("renamed");
  });

  it("is rejected by requireAuth when unauthenticated", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-anon", vcnCount: 1, userId, orgId });
    const res = await patch(run.id, { label: "anon" }, null);
    expect(res.status).toBe(401);

    const stored = await mem.getRun(run.id);
    expect(stored!.label).toBeNull();
  });

  it("reaches the metadata handler and is not shadowed by GET /api/runs/:id", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-shadow", vcnCount: 1, userId, orgId });
    const res = await patch(run.id, { environment: "laptop" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { environment: string };
    expect(body.environment).toBe("laptop");
  });

  it("registers exactly one app.patch route", () => {
    const src = readFileSync(join(process.cwd(), "server/routes.ts"), "utf-8");
    const patchLines = src.split("\n").filter((l) => l.includes("app.patch("));
    expect(patchLines).toHaveLength(1);
  });

  // ===========================================================================
  // Plan 42-10 — the edit trail. Ratified by the human operator, 2026-09-28.
  // ===========================================================================

  it("stamps metadataEditedAt and metadataEditedBy on a successful update", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-stamp", vcnCount: 1, userId, orgId });
    expect(run.metadataEditedAt).toBeNull();
    expect(run.metadataEditedBy).toBeNull();

    const before = Date.now();
    const res = await patch(run.id, { label: "stamped" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      metadataEditedAt: string;
      metadataEditedBy: string;
      metadataEditedByUsername: string;
    };
    expect(new Date(body.metadataEditedAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(body.metadataEditedBy).toBe(userId);
    expect(typeof body.metadataEditedByUsername).toBe("string");

    const stored = await mem.getRun(run.id);
    expect(stored!.metadataEditedBy).toBe(userId);
    expect(stored!.metadataEditedAt).not.toBeNull();
  });

  it("leaves the edit-trail columns untouched on a 404 (cross-org)", async () => {
    const mem = storage as MemStorage;
    const foreign = await mem.createRun({
      scenarioName: "scn-foreign-stamp",
      vcnCount: 1,
      userId: otherUserId,
      orgId: otherOrgId,
    });

    const res = await patch(foreign.id, { label: "nope" });
    expect(res.status).toBe(404);

    const stored = await mem.getRun(foreign.id);
    expect(stored!.metadataEditedAt).toBeNull();
    expect(stored!.metadataEditedBy).toBeNull();
  });

  it("leaves the edit-trail columns untouched on a 400 (validation failure)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-400-stamp", vcnCount: 1, userId, orgId });

    const res = await patch(run.id, { operatorMetadata: { freeform: "nope" } });
    expect(res.status).toBe(400);

    const stored = await mem.getRun(run.id);
    expect(stored!.metadataEditedAt).toBeNull();
    expect(stored!.metadataEditedBy).toBeNull();
  });

  it("a client-supplied metadataEditedBy in the body is ignored (T-42-43)", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-spoof", vcnCount: 1, userId, orgId });

    const res = await patch(run.id, { label: "x", metadataEditedBy: otherUserId });
    expect(res.status).toBe(200);

    const stored = await mem.getRun(run.id);
    expect(stored!.metadataEditedBy).toBe(userId);
  });

  it("GET /api/runs/:id resolves metadataEditedByUsername for an edited run", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-get-stamp", vcnCount: 1, userId, orgId });
    await patch(run.id, { label: "edited" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { metadataEditedByUsername: string | null };
    expect(typeof body.metadataEditedByUsername).toBe("string");
  });

  it("GET /api/runs/:id has no metadataEditedByUsername for a never-edited run", async () => {
    const mem = storage as MemStorage;
    const run = await mem.createRun({ scenarioName: "scn-get-unstamped", vcnCount: 1, userId, orgId });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { metadataEditedByUsername: string | null | undefined };
    expect(body.metadataEditedByUsername ?? null).toBeNull();
  });
});

// ===========================================================================
// Task 3 — server-side search, tag filter and sort on GET /api/runs
// ===========================================================================

describe("GET /api/runs — search, tags, sortBy, sortDir", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let userId: string;
  let orgId: string;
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
    otherUserId = other.userId;
    otherOrgId = other.orgId;

    const mem = storage as MemStorage;
    const a = await mem.createRun({
      scenarioName: "citrine_ramp", vcnCount: 500, userId, orgId,
      label: "500 VCN after B1 patch", csmsProduct: "CitrineOS", csmsVersion: "v1.8.3",
      tags: ["scale", "regression"], operatorMetadata: { ticket: "VCN-BENCH-42" },
    });
    const b = await mem.createRun({
      scenarioName: "basic_session", vcnCount: 6, userId, orgId,
      label: "smoke", csmsProduct: "PartnerCsms", csmsVersion: "2026.3",
      tags: ["scale"], operatorMetadata: { ticket: "OPS-7" },
    });
    await mem.createRun({
      scenarioName: "secret_other_org", vcnCount: 9, userId: otherUserId, orgId: otherOrgId,
      label: "citrine but elsewhere", tags: ["scale", "regression"],
    });
    await mem.updateRun(a.id, { score: 91 });
    await mem.updateRun(b.id, { score: 42 });
  });

  afterAll(() => {
    server?.close();
  });

  async function listRuns(qs: string) {
    const res = await fetch(`${baseUrl}/api/runs?${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("search matches across label, scenario name, CSMS pair and ticket", async () => {
    for (const [term, expected] of [
      ["B1 patch", "citrine_ramp"],
      ["CITRINE", "citrine_ramp"],
      ["CitrineOS v1.8.3", "citrine_ramp"],
      ["ops-7", "basic_session"],
    ] as const) {
      const { status, body } = await listRuns(`search=${encodeURIComponent(term)}`);
      expect(status).toBe(200);
      const runs = body.runs as Array<{ scenarioName: string }>;
      expect(runs.map((r) => r.scenarioName)).toEqual([expected]);
      expect(body.total).toBe(1);
    }
  });

  it("excludes runs that match none of the four searched fields", async () => {
    const { body } = await listRuns("search=zzz-no-match-zzz");
    expect(body.runs).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("tags filter requires every requested tag", async () => {
    const both = await listRuns("tags=scale&tags=regression");
    expect((both.body.runs as Array<{ scenarioName: string }>).map((r) => r.scenarioName))
      .toEqual(["citrine_ramp"]);
    const one = await listRuns("tags=scale");
    expect((one.body.runs as Array<{ scenarioName: string }>).map((r) => r.scenarioName).sort())
      .toEqual(["basic_session", "citrine_ramp"]);
  });

  it("accepts a single comma-separated tags value as well as repeats", async () => {
    const { body } = await listRuns("tags=scale,regression");
    expect((body.runs as Array<{ scenarioName: string }>).map((r) => r.scenarioName))
      .toEqual(["citrine_ramp"]);
  });

  it("sortBy=score&sortDir=asc puts the lowest score first", async () => {
    const { body } = await listRuns("sortBy=score&sortDir=asc");
    const scores = (body.runs as Array<{ score: number | null }>).map((r) => r.score);
    expect(scores[0]).toBe(42);
    expect(scores[1]).toBe(91);
  });

  it("rejects an out-of-allow-list sortBy with 400 INVALID_INPUT", async () => {
    const { status, body } = await listRuns("sortBy=label");
    expect(status).toBe(400);
    expect((body.error as { code: string }).code).toBe("INVALID_INPUT");
  });

  it("rejects an out-of-allow-list sortDir with 400 INVALID_INPUT", async () => {
    const { status, body } = await listRuns("sortBy=score&sortDir=sideways");
    expect(status).toBe(400);
    expect((body.error as { code: string }).code).toBe("INVALID_INPUT");
  });

  it("filters across the whole result set, so page 2 of a filtered query is filtered", async () => {
    const p1 = await listRuns("tags=scale&limit=1&page=1");
    const p2 = await listRuns("tags=scale&limit=1&page=2");
    expect(p1.body.total).toBe(2);
    expect(p2.body.total).toBe(2);
    const ids = [
      ...(p1.body.runs as Array<{ id: string; tags: string[] }>),
      ...(p2.body.runs as Array<{ id: string; tags: string[] }>),
    ];
    expect(ids).toHaveLength(2);
    expect(ids[0].id).not.toBe(ids[1].id);
    for (const r of ids) expect(r.tags).toContain("scale");
  });

  it("never leaks another org's run through any filter combination", async () => {
    for (const qs of [
      "search=citrine",
      "tags=scale&tags=regression",
      "sortBy=vcnCount&sortDir=asc",
      "",
    ]) {
      const { body } = await listRuns(qs);
      const runs = body.runs as Array<{ scenarioName: string }>;
      expect(runs.every((r) => r.scenarioName !== "secret_other_org")).toBe(true);
    }
  });

  it("is unchanged for a caller that sends no new params", async () => {
    const { status, body } = await listRuns("page=1&limit=20");
    expect(status).toBe(200);
    expect(body.total).toBe(2);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
  });

  it("caps the tags array at the shared maximum", async () => {
    const many = Array.from({ length: MAX_TAGS + 5 }, (_, i) => `t${i}`)
      .map((t) => `tags=${t}`).join("&");
    const { status } = await listRuns(many);
    expect(status).toBe(200);
  });
});
