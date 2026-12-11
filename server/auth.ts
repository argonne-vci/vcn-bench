// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import session from "express-session";
import createMemoryStore from "memorystore";
import connectPgSimple from "connect-pg-simple";
import { rateLimit } from "express-rate-limit";
import type { Request, Response, NextFunction, Express } from "express";

import { storage } from "./storage.js";
import { pool } from "./db.js";
import { errorBody } from "./apiError.js";

// ---- TypeScript declaration merging for req.user ----
declare global {
  namespace Express {
    interface User {
      id: string;
      username: string;
      orgId: string;
      createdAt: Date;
    }
  }
}

// ---- Password utilities ----

const BCRYPT_ROUNDS = 12;

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function comparePassword(plain: string, hashed: string): Promise<boolean> {
  return bcrypt.compare(plain, hashed);
}

// ---- JWT utilities ----

/**
 * F075 — the fallback secrets below are published in this repo, so anything
 * running on one can have its tokens and sessions forged. `index.ts` refuses to
 * boot on them, but ONLY when `NODE_ENV === "production"`; a deployment that
 * forgets to set NODE_ENV sails past that guard. Warn whenever a fallback is
 * actually used, in every environment, so the condition is at least visible.
 *
 * Warned once per secret rather than per call: `getJwtSecret()` runs on every
 * sign and verify, and a per-request line would bury the warning it is meant
 * to surface.
 */
const warnedFallbacks = new Set<string>();

function warnFallbackSecret(which: "JWT_SECRET" | "SESSION_SECRET"): void {
  if (warnedFallbacks.has(which)) return;
  warnedFallbacks.add(which);
  console.warn(
    `[SECURITY] ${which} is not set — falling back to a hardcoded development secret ` +
      `that is public in this repository. Tokens and sessions signed with it can be forged. ` +
      `Set ${which} before exposing this server to anything.`,
  );
}

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    warnFallbackSecret("JWT_SECRET");
    return new TextEncoder().encode("dev-jwt-secret-change-in-production");
  }
  return new TextEncoder().encode(secret);
}

export async function signToken(payload: {
  sub: string;
  username: string;
  orgId: string;
}): Promise<string> {
  return new SignJWT(payload as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("24h")
    .sign(getJwtSecret());
}

export async function verifyToken(token: string) {
  const { payload } = await jwtVerify(token, getJwtSecret());
  return payload;
}

// ---- Passport local strategy ----

passport.use(
  new LocalStrategy(async (username, password, done) => {
    try {
      const user = await storage.getUserByUsername(username);
      if (!user) return done(null, false, { message: "Invalid credentials" });
      const ok = await comparePassword(password, user.password);
      if (!ok) return done(null, false, { message: "Invalid credentials" });
      const { password: _pw, ...safeUser } = user;
      return done(null, safeUser);
    } catch (err) {
      return done(err);
    }
  }),
);

passport.serializeUser((user: Express.User, done) => {
  done(null, user.id);
});

passport.deserializeUser(async (id: string, done) => {
  try {
    const user = await storage.getUser(id);
    if (!user) return done(null, false);
    const { password: _pw, ...safeUser } = user;
    done(null, safeUser);
  } catch (err) {
    done(err);
  }
});

// ---- Dual auth middleware (session first, JWT fallback) ----

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  // Path 1: session already populated by Passport
  if (req.isAuthenticated()) {
    return next();
  }
  // Path 2: Authorization: Bearer <token>
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7);
    let payload: Awaited<ReturnType<typeof verifyToken>> | null = null;
    try {
      payload = await verifyToken(token);
    } catch {
      // Bad signature / expired — fall through to 401.
      payload = null;
    }
    if (payload) {
      // F076: the token's claims are not the authority on who the caller is.
      // Tokens live 24 h and there is no revocation list, so a deleted user or
      // one moved to another org kept full access until expiry. Confirm against
      // storage — the same check `deserializeUser` already does for the session
      // path, so this is not a new class of per-request cost.
      //
      // The lookup is deliberately OUTSIDE the catch above: a storage outage is
      // a 500, not "your credentials are bad".
      const user = await storage.getUser(payload.sub as string);
      if (user && user.orgId === (payload.orgId as string)) {
        const { password: _pw, ...safeUser } = user;
        req.user = safeUser;
        return next();
      }
      // User gone, or the token's orgId no longer matches — fall through to 401.
    }
  }
  res.status(401).json(errorBody("UNAUTHORIZED", "Unauthorized"));
}

// ---- Rate limiter for login ----

export const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many login attempts, please try again later"),
});

// ---- Additional rate limiters (SEC-05: register, run creation, file upload) ----
//
// Placement rationale (per REVIEWS Divergent Views item 1):
//   All rate limiters live in server/auth.ts alongside loginRateLimiter — this is the
//   project convention established by the existing loginRateLimiter export. A future
//   refactor to server/rate-limit.ts is not blocked but is out of Phase 34 scope.
//   Trust proxy setting (app.set("trust proxy", 1)) is already in this file at ~L171,
//   which is required for express-rate-limit to key on real client IPs behind reverse proxies.

// Rate limiter for account registration — 5/hour/IP (register is a one-time op for most users)
export const registerRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,   // 1 hour
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many registration attempts"),
});

// Rate limiter for run creation — 20/minute/IP
export const runCreationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many run requests"),
});

// Rate limiter for POST /api/preview — 120/minute/IP (F028).
//
// A BACKSTOP, not the primary control. `runPreview` runs synchronously on the
// event loop, so the real protections are MAX_TIMELINE_EVENTS and the target
// mask that made a worst-case request ~0.46 s instead of ~145 s. 120/min is
// chosen to sit at the ceiling of legitimate interactive use: the builder
// debounces preview at 500 ms (`usePhysicsPreview.ts`), so a user editing
// without pause cannot exceed it. Real scenarios carry single-digit event
// counts and complete in ~1 ms, so this limit costs a genuine user nothing.
export const previewRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many preview requests"),
});

// Rate limiter for file uploads — 10/minute/IP
export const fileUploadRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many upload requests"),
});

// Rate limiter for PUT /api/partner-csms-credentials/:identity — 30/minute/IP.
// Operator-confirmed limit for the Scenario Builder's credential-entry UI.
export const partnerCsmsCredentialRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many credential save requests"),
});

// Rate limiter for POST /api/runs/:id/ai-chat — 20/minute/IP (WR-03).
// Unlike the other routes above, every call here is a real, billed request to
// the Anthropic API with no per-user/per-org throttle otherwise — an
// authenticated user looping this route has no other limit stopping them from
// exhausting the shared API budget.
export const aiChatRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: errorBody("RATE_LIMITED", "Too many AI chat requests"),
});

// ---- Session store factory ----

function createSessionStore(): session.Store {
  if (process.env.DATABASE_URL) {
    const PgSession = connectPgSimple(session);
    return new PgSession({
      pool,
      createTableIfMissing: true,
      ttl: 86400,
    });
  }
  const MemoryStore = createMemoryStore(session);
  return new MemoryStore({ checkPeriod: 86400000 });
}

// ---- setupAuth: wire session + passport into Express ----

export function setupAuth(app: Express): void {
  if (!process.env.SESSION_SECRET) warnFallbackSecret("SESSION_SECRET");
  const sessionConfig: session.SessionOptions = {
    secret:
      process.env.SESSION_SECRET || "dev-session-secret-change-in-production",
    resave: false,
    saveUninitialized: false,
    store: createSessionStore(),
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
    },
  };

  app.set("trust proxy", 1);
  app.use(session(sessionConfig));
  app.use(passport.initialize());
  app.use(passport.session());
}
