// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import express from "express";
import helmet from "helmet";
import { registerRoutes } from "./routes";
import { setupAuth } from "./auth";
import { hashPassword } from "./auth.js";
import { serveStatic } from "./static";
import { createServer } from "http";
import { initBroadcaster } from "./broadcaster.js";
import { storage } from "./storage.js";
import { seedTemplates } from "./seed-templates.js";
import { globalErrorHandler } from "./errorHandler.js";

const app = express();
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    // Limit raised to 2 MB so the MAX_YAML_BYTES (512 KB) guard in routes.ts runs
    // for the full relevant range. Without this, Express rejects >100 KB bodies with
    // 413 before our custom 400 INVALID_INPUT guard can fire (SEC-06 FINDING D-1).
    limit: "2mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

// Response bodies under /api/auth/ are never captured: login, register, and
// /token all respond with a 24h JWT (routes.ts:280,312,350), and this logger
// would write it verbatim to stdout on every successful auth.
const NO_BODY_LOG = /^\/api\/auth\//;
const MAX_LOGGED_BODY_CHARS = 500;

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    if (!NO_BODY_LOG.test(path)) capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        const body = JSON.stringify(capturedJsonResponse);
        logLine +=
          body.length > MAX_LOGGED_BODY_CHARS
            ? ` :: ${body.slice(0, MAX_LOGGED_BODY_CHARS)}…(${body.length}b truncated)`
            : ` :: ${body}`;
      }

      log(logLine);
    }
  });

  next();
});

/**
 * Seed the built-in scenario templates for the admin user's org.
 *
 * Both early returns used to be silent, which made "the template picker is empty"
 * a mystery with no signal anywhere in the boot log. They are now logged: seeding
 * is gated on ADMIN_USER, and the operator should be told when that gate closes.
 */
async function ensureTemplatesSeeded() {
  const username = process.env.ADMIN_USER;
  if (!username) {
    log(
      "Skipping template seeding: ADMIN_USER is not set. The template picker will be empty until you set it (see .env.example) and restart.",
    );
    return;
  }
  const user = await storage.getUserByUsername(username);
  if (!user) {
    log(
      `Skipping template seeding: ADMIN_USER is "${username}" but no such user exists in storage.`,
    );
    return;
  }
  await seedTemplates(storage, user.orgId, user.id);
  log("Templates seeded");
}

/**
 * A process restart kills any in-flight run, so anything left in a non-terminal
 * status at boot is a zombie and is marked failed.
 *
 * F006: this used to sweep only "running". A run that died before
 * bridge.startRun set it running stayed at "pending" forever — reconcile
 * skipped it and DELETE /api/runs/:id refuses "pending" (routes.ts), so the row
 * was both unreachable and undeletable. "enrolling" had the same hole.
 * Sweeping all three is safe precisely because no run can survive a restart.
 */
const NON_TERMINAL_RUN_STATUSES = ["running", "pending", "enrolling"] as const;

async function reconcileZombieRuns() {
  const found = await Promise.all(
    NON_TERMINAL_RUN_STATUSES.map((status) => storage.listRuns({ status })),
  );
  const runs = found.flatMap((r) => r.runs);
  if (runs.length === 0) return;
  const now = new Date();
  await Promise.all(runs.map((r) => storage.updateRun(r.id, { status: "failed", completedAt: now })));
  log(`Reconciled ${runs.length} zombie run(s) to 'failed'`);
}

async function ensureAdminUser() {
  const username = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) return;

  const existing = await storage.getUserByUsername(username);
  if (existing) return;

  const org = await storage.createOrganization({ name: `${username}'s Organization` });
  const hashed = await hashPassword(password);
  await storage.createUser({ username, password: hashed, orgId: org.id });
  log(`Admin user "${username}" created`);
}

(async () => {
  if (process.env.DATABASE_URL) {
    const { runMigrations } = await import("./db.js");
    try {
      await runMigrations();
    } catch (err) {
      // An unreachable database used to dump a raw Drizzle stack trace and die,
      // which buries the one thing the operator needs to know (F126). Exit
      // deliberately rather than degrade: DrizzleStorage is already
      // selected at storage.ts:550, so every request would fail the same way.
      let host = "(unparseable DATABASE_URL)";
      try {
        host = new URL(process.env.DATABASE_URL).host; // host only — never the password
      } catch {
        /* leave the placeholder */
      }
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      const detail = cause instanceof Error ? cause.message : String(cause);

      console.error(
        [
          "",
          "[db] FATAL: could not reach the database, so migrations did not run.",
          `[db]   host:   ${host}`,
          `[db]   reason: ${detail}`,
          "[db]",
          "[db] Common causes:",
          "[db]   - Supabase free-tier projects pause after ~7 days idle. Check the",
          "[db]     dashboard and restore the project if it is paused.",
          "[db]   - DATABASE_URL points at a project that was deleted or moved region.",
          "[db]   - The database is up but this host cannot reach it (VPN / firewall).",
          "[db]",
          "[db] To work offline, comment DATABASE_URL out of .env. The server then uses",
          "[db] in-memory storage (storage.ts:550) — scenarios and run history will NOT",
          "[db] persist across restarts, but nothing already in the database is lost.",
          "",
        ].join("\n"),
      );
      process.exit(1);
    }
  }

  await ensureAdminUser();
  await ensureTemplatesSeeded();
  await reconcileZombieRuns();

  // Production secret assertion — fail fast before any request handling allocates (FINDING A-3)
  const isProduction = process.env.NODE_ENV === "production";
  if (isProduction) {
    if (!process.env.JWT_SECRET || !process.env.SESSION_SECRET) {
      console.error("[SECURITY] FATAL: JWT_SECRET and SESSION_SECRET must be set in production");
      process.exit(1);
    }
  }

  // Security headers via helmet — registered BEFORE setupAuth so headers apply to ALL responses
  // including 401 auth-failure responses (closes REVIEWS Codex Plan 01 MEDIUM header-on-error concern)
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // Production CSP hardening per REVIEWS HIGH #1 — 'unsafe-inline' removed in prod; Vite HMR only needs it in dev
          scriptSrc: isProduction ? ["'self'"] : ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'", "wss:", "ws:", "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
          // papaparse spawns its CSV-parsing worker from a same-origin blob: URL
          // (client/src/lib/csvProfile.ts). Without this, worker-src falls back to
          // script-src, which doesn't allow blob:, and the worker silently never
          // starts — Fleet-from-load-profile CSV uploads hang on "Processing..." forever.
          workerSrc: ["'self'", "blob:"],
          frameAncestors: ["'none'"],
        },
      },
      hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: false,
      },
    }),
  );

  setupAuth(app);

  await registerRoutes(httpServer, app);

  // Initialize WebSocket broadcaster on same httpServer
  initBroadcaster(httpServer);

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // F084: registered AFTER the static/vite catch-all, not before it. Express runs
  // error middleware in registration order, so while this sat above the catch-all,
  // anything thrown inside `vite.middlewares` never reached it. See errorHandler.ts.
  app.use(globalErrorHandler);

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);
    },
  );
})();
