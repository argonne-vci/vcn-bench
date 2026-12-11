// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";

// ---- Unit tests for auth utilities ----
describe("password utilities", () => {
  it("hashPassword produces a bcrypt hash", async () => {
    const { hashPassword } = await import("./auth.js");
    const hash = await hashPassword("testpass");
    expect(hash).toMatch(/^\$2[ab]\$/);
  });

  it("comparePassword returns true for matching password", async () => {
    const { hashPassword, comparePassword } = await import("./auth.js");
    const hash = await hashPassword("testpass");
    const result = await comparePassword("testpass", hash);
    expect(result).toBe(true);
  });

  it("comparePassword returns false for non-matching password", async () => {
    const { hashPassword, comparePassword } = await import("./auth.js");
    const hash = await hashPassword("testpass");
    const result = await comparePassword("wrongpass", hash);
    expect(result).toBe(false);
  });
});

describe("JWT utilities", () => {
  it("signToken returns a JWT with 3 dot-separated parts", async () => {
    const { signToken } = await import("./auth.js");
    const token = await signToken({ sub: "user-id", username: "alice", orgId: "org-id" });
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
  });

  it("verifyToken returns payload with sub and username", async () => {
    const { signToken, verifyToken } = await import("./auth.js");
    const token = await signToken({ sub: "user-id", username: "alice", orgId: "org-id" });
    const payload = await verifyToken(token);
    expect(payload.sub).toBe("user-id");
    expect(payload.username).toBe("alice");
  });

  it("verifyToken throws for invalid token", async () => {
    const { verifyToken } = await import("./auth.js");
    await expect(verifyToken("invalid.token.here")).rejects.toThrow();
  });
});

describe("requireAuth middleware", () => {
  it("passes through when req.isAuthenticated() returns true", async () => {
    const { requireAuth } = await import("./auth.js");
    const req = { isAuthenticated: () => true, headers: {} } as any;
    const res = { status: () => res, json: () => res } as any;
    let called = false;
    const next = () => { called = true; };
    await requireAuth(req, res, next);
    expect(called).toBe(true);
  });

  // F076: the Bearer path now confirms the token's subject against storage, so
  // these cases need a user that actually exists. `alice` is created once here.
  async function makeBearerReq(claims: { sub: string; username: string; orgId: string }) {
    const { signToken } = await import("./auth.js");
    const token = await signToken(claims);
    return {
      isAuthenticated: () => false,
      headers: { authorization: `Bearer ${token}` },
    } as any;
  }

  async function seedUser(username: string, orgId: string) {
    const { storage } = await import("./storage.js");
    return storage.createUser({ username, password: "x", orgId } as any);
  }

  it("passes through when valid JWT Bearer header present", async () => {
    const { requireAuth } = await import("./auth.js");
    const user = await seedUser("alice-jwt-ok", "org-id");
    const req = await makeBearerReq({ sub: user.id, username: user.username, orgId: "org-id" });
    const res = { status: () => res, json: () => res } as any;
    let called = false;
    const next = () => { called = true; };
    await requireAuth(req, res, next);
    expect(called).toBe(true);
    // The identity handed downstream is storage's, not the token's, and the
    // password hash never travels with it.
    expect(req.user.id).toBe(user.id);
    expect(req.user.createdAt).toEqual(user.createdAt);
    expect(req.user).not.toHaveProperty("password");
  });

  it("F076: returns 401 for a well-signed token whose user no longer exists", async () => {
    const { requireAuth } = await import("./auth.js");
    const req = await makeBearerReq({
      sub: "deleted-user-id", username: "ghost", orgId: "org-id",
    });
    let statusCode = 0;
    const res = {
      status: (code: number) => { statusCode = code; return res; },
      json: () => res,
    } as any;
    let called = false;
    await requireAuth(req, res, () => { called = true; });
    expect(called).toBe(false);
    expect(statusCode).toBe(401);
  });

  it("F076: returns 401 when the token's orgId no longer matches the user's", async () => {
    const { requireAuth } = await import("./auth.js");
    const user = await seedUser("alice-jwt-moved", "org-new");
    // Token was minted while the user was still in org-old.
    const req = await makeBearerReq({
      sub: user.id, username: user.username, orgId: "org-old",
    });
    let statusCode = 0;
    const res = {
      status: (code: number) => { statusCode = code; return res; },
      json: () => res,
    } as any;
    let called = false;
    await requireAuth(req, res, () => { called = true; });
    expect(called).toBe(false);
    expect(statusCode).toBe(401);
  });

  it("returns 401 when neither session nor JWT present", async () => {
    const { requireAuth } = await import("./auth.js");
    const req = { isAuthenticated: () => false, headers: {} } as any;
    let statusCode = 0;
    let jsonBody: any = null;
    const res = {
      status: (code: number) => { statusCode = code; return res; },
      json: (body: any) => { jsonBody = body; return res; },
    } as any;
    const next = () => {};
    await requireAuth(req, res, next);
    expect(statusCode).toBe(401);
    expect(jsonBody).toMatchObject({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } });
  });
});

describe("loginRateLimiter", () => {
  it("is an express middleware function (configured for 10/15min/IP)", async () => {
    const { loginRateLimiter } = await import("./auth.js");
    // express-rate-limit returns a function
    expect(typeof loginRateLimiter).toBe("function");
  });
});

// ---- Integration tests for auth routes ----
async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const { setupAuth } = await import("./auth.js");
  setupAuth(app);
  const httpServer = createServer(app);
  return { app, httpServer };
}

describe("Auth API", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    // Reset registerRateLimiter before Auth API tests — this test suite makes multiple
    // register calls (alice, nopassword_user, loginuser, etc.) and can exhaust the
    // 5/hour/IP limit when run after other test files in the same Vitest process.
    try {
      const { registerRateLimiter } = await import("./auth.js") as any;
      registerRateLimiter?.resetKey("127.0.0.1");
    } catch { /* ignore if not yet exported */ }
    const { app, httpServer } = await createTestApp();
    const { registerRoutes } = await import("./routes.js");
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

  // Reset registerRateLimiter before each test in this suite.
  // Auth API tests call /api/auth/register multiple times (alice, nopassword_user,
  // loginuser, logoutuser, meuser, jwtuser). Without reset, the 5/hour/IP limit
  // exhausts partway through, causing register→401 which fails unrelated login/jwt tests.
  beforeEach(async () => {
    try {
      const { registerRateLimiter } = await import("./auth.js") as any;
      registerRateLimiter?.resetKey("127.0.0.1");
    } catch { /* ignore */ }
  });

  describe("POST /api/auth/register", () => {
    it("creates user and returns 201 with user and token", async () => {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "password123" }),
      });
      expect(res.status).toBe(201);
      const body = await res.json() as any;
      expect(body.user).toBeDefined();
      expect(body.user.username).toBe("alice");
      expect(body.token).toBeDefined();
      expect(body.token.split(".")).toHaveLength(3);
    });

    it("rejects short password with 400", async () => {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "bob", password: "short" }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects duplicate username with 400", async () => {
      await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "duplicate_user", password: "password123" }),
      });
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "duplicate_user", password: "password456" }),
      });
      expect(res.status).toBe(400);
    });

    it("does not include password in register response", async () => {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "nopassword_user", password: "password123" }),
      });
      const body = await res.json() as any;
      expect(body.user.password).toBeUndefined();
    });
  });

  describe("POST /api/auth/login", () => {
    beforeAll(async () => {
      // Reset registerRateLimiter before registering "loginuser" — prior tests in the
      // "register" describe may have consumed the 5/hour/IP quota.
      try {
        const { registerRateLimiter } = await import("./auth.js") as any;
        registerRateLimiter?.resetKey("127.0.0.1");
      } catch { /* ignore */ }
      await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "loginuser", password: "password123" }),
      });
    });

    it("returns 200 with user, token, and session cookie", async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "loginuser", password: "password123" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.user).toBeDefined();
      expect(body.token).toBeDefined();
      const setCookie = res.headers.get("set-cookie");
      expect(setCookie).toBeTruthy();
    });

    it("returns 401 for wrong password", async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "loginuser", password: "wrongpassword" }),
      });
      expect(res.status).toBe(401);
    });

    it("returns 401 for nonexistent user", async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "nonexistent", password: "password123" }),
      });
      expect(res.status).toBe(401);
    });

    it("does not include password in login response", async () => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "loginuser", password: "password123" }),
      });
      const body = await res.json() as any;
      expect(body.user.password).toBeUndefined();
    });
  });

  describe("POST /api/auth/logout", () => {
    it("destroys session and returns 200", async () => {
      // First register and login
      await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "logoutuser", password: "password123" }),
      });
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "logoutuser", password: "password123" }),
      });
      const cookie = loginRes.headers.get("set-cookie") || "";

      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookie.split(";")[0] },
      });
      expect(logoutRes.status).toBe(200);
    });
  });

  describe("GET /api/auth/me", () => {
    it("returns current user when authenticated via session", async () => {
      await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "meuser", password: "password123" }),
      });
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "meuser", password: "password123" }),
      });
      const cookie = loginRes.headers.get("set-cookie") || "";
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: cookie.split(";")[0] },
      });
      expect(meRes.status).toBe(200);
      const body = await meRes.json() as any;
      expect(body.user.username).toBe("meuser");
    });

    it("returns 401 when not authenticated", async () => {
      const res = await fetch(`${baseUrl}/api/auth/me`);
      expect(res.status).toBe(401);
    });
  });

  describe("JWT authentication", () => {
    it("accepts valid Bearer token on protected route", async () => {
      const registerRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "jwtuser", password: "password123" }),
      });
      const body = await registerRes.json() as any;
      const token = body.token;

      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(meRes.status).toBe(200);
    });

    it("rejects invalid Bearer token with 401", async () => {
      const res = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer invalid.token.here" },
      });
      expect(res.status).toBe(401);
    });
  });

  describe("Protected routes", () => {
    it("returns 401 for unauthenticated request to /api/anything", async () => {
      const res = await fetch(`${baseUrl}/api/anything`);
      expect(res.status).toBe(401);
    });
  });
});

describe("loginRateLimiter threshold", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    // Reset the rate limiter counter for 127.0.0.1 before this block starts.
    // The "Auth API" block above sends several login requests that decrement
    // the shared in-process MemoryStore counter. Resetting ensures a clean
    // 10-hit window for this threshold test.
    const { loginRateLimiter } = await import("./auth.js");
    loginRateLimiter.resetKey("127.0.0.1");

    const { app, httpServer } = await createTestApp();
    const { registerRoutes } = await import("./routes.js");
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

  it("returns 429 after 10 requests within the rate limit window", async () => {
    // Send 10 requests — all should be allowed (status will be 401 for bad credentials, not 429)
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "nonexistent", password: "wrongpass" }),
      });
      expect(res.status).not.toBe(429);
    }
    // 11th request must return 429
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "nonexistent", password: "wrongpass" }),
    });
    expect(res.status).toBe(429);
  });
});
