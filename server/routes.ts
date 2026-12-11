// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import passport from "passport";
import { readdirSync, readFileSync, existsSync, rmSync, statSync, mkdirSync, createWriteStream, writeFileSync } from "fs";
import { join, dirname } from "path";
import multer from "multer";
import yauzl from "yauzl";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { pipeline } from "stream/promises";
import { sha256File, sha256 } from "../core/utils/hash.js";
import YAML from "yaml";
import { z } from "zod";
import { storage, RUN_SORT_COLUMNS, isRunSortColumn, isSortDir } from "./storage.js";
import {
  requireAuth,
  signToken,
  hashPassword,
  loginRateLimiter,
  registerRateLimiter,
  runCreationRateLimiter,
  fileUploadRateLimiter,
  previewRateLimiter,
  aiChatRateLimiter,
  partnerCsmsCredentialRateLimiter,
} from "./auth.js";
import {
  isValidChargeBoxIdentity,
  getConfiguredStatus,
  hasConfiguredCredential,
  setCredential,
} from "./partnerCsmsCredentials.js";
import { insertUserSchema, createRunRequestSchema, runDefaultsSchema, updateRunMetadataSchema, type Run } from "@shared/schema";
import { normalizeDeclaredMetadata, MAX_TAGS } from "@shared/declared-metadata";
import { IS_BUNDLED, aiWorkerEntry } from "@shared/bundled";
import * as bridge from "./bridge.js";
import * as runGuard from "./runGuard.js";
import { runPreview } from "./preview.js";
import { seedTemplates } from "./seed-templates.js";
import { loadRunTelemetry } from "./compare.js";
import { buildChartData, buildPerVcnChartData } from "./chartAggregator.js";
import { computeScorecard } from "../metrics/score.js";
import { readFleetCache, writeFleetCache, readPerVcnCache, writePerVcnCache, PERVCN_CACHE_MAX_VCNS } from "./chartCache.js";
import { getCachedSummary, cacheSummary, buildSystemPrompt, isCachedSummaryFresh } from "./aiAnalysis.js";
import {
  streamTelemetryWithCap,
  MAX_TELEMETRY_EVENTS,
  TELEMETRY_REQUEST_TIMEOUT_MS,
  TELEMETRY_REQUEST_TIMEOUT_LARGE_MS,
  LARGE_RUN_THRESHOLD_BYTES,
} from "./telemetryStream.js";

/**
 * Select the appropriate telemetry request timeout based on file size (Phase 25 D-05).
 * Files > 500 MiB use the extended 120s budget; smaller files keep the existing 30s.
 * size=0 is the fallback when statSync throws (ENOENT/EACCES) — small-file timeout applies.
 */
export function selectTelemetryTimeout(size: number): number {
  return size > LARGE_RUN_THRESHOLD_BYTES
    ? TELEMETRY_REQUEST_TIMEOUT_LARGE_MS
    : TELEMETRY_REQUEST_TIMEOUT_MS;
}

/**
 * Wrap a telemetry-bound async operation with a wall-clock timeout (HARD-09).
 *
 * On timeout: aborts the shared AbortController (cancelling any in-flight
 * readline), rejects with a tagged Error('TELEMETRY_TIMEOUT') so callers can
 * map it to a 503 response.
 *
 * Caller MUST pass the same controller it has wired to req.on('close') so
 * the timeout and the client-disconnect both abort the same readline.
 */
async function withTelemetryTimeout<T>(
  controller: AbortController,
  work: (signal: AbortSignal) => Promise<T>,
  // F087: REQUIRED, deliberately. This used to default to
  // TELEMETRY_REQUEST_TIMEOUT_MS (30 s), and two of the four telemetry-bound
  // routes quietly took that default — so a 600 MB run 503'd on /telemetry while
  // /chart-data got 300 s for the very same file. Nothing flagged it, because
  // omitting the argument was legal. Now the compiler asks every new route the
  // question. Pass `selectTelemetryTimeout(statSync(path).size)`.
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<T>([
      work(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("TELEMETRY_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
import { EV_MODELS } from "../vcn_runtime/ev_models.js";

// Canonical EV model names (excludes LEGACY_ALIASES registered in ev_models.js)
const CANONICAL_MODEL_NAMES: string[] = [
  'Audi_E-Tron_2019',
  'BMW_i4-M50_2024',
  'Chevy_Bolt_2017',
  'Chevy_BrightDrop_2023',
  'Chrysler_Pacifica_2022',
  'Fiat_500e_2018',
  'Fisker_Ocean_2023',
  'Ford_F-150 Lightning_2022',
  'Genesis_GV60_2023',
  'Honda_Prologue_2024',
  'Hyundai_Kona_2021',
  'Jeep_Wrangler-4xe_2023',
  'Kia_EV9_2024',
  'Mazda_CX-90_2023',
  'Mercedes-Benz_EQB 300_2024',
  'Nissan_Leaf_2013',
  'Polestar_3_2025',
  'Porche_Taycan_2022',
  'Rivian_R1T_2022',
  'Smart_ED_2018',
  'Subaru_Solterra_2023',
  'Tesla_Cybertruck_2024',
  'Toyota_Prius-Prime_2024',
  'Volkswagen_ID4_2023',
  'Volvo_XC60-Recharge_2023',
];

// ---- Consistent API error envelope helper ----
// F088: the implementation moved to ./apiError.ts so auth.ts and the global
// error handler can share it. Re-exported here because ~100 call sites in this
// file already reference it by this name.
import { apiError } from "./apiError.js";
export { apiError };

// ---- multer upload instance for audit pack verification (AUDIT-07) ----

/**
 * Audit-pack upload cap. Named so the 413-ish error message below is derived
 * from the real limit instead of repeating a literal that can drift (F072).
 */
const AUDIT_UPLOAD_LIMIT_MB = 200;

const auditUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = join(tmpdir(), `vcn-bench-audit-${randomUUID()}`);
      mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, _file, cb) => cb(null, "upload.zip"),
  }),
  limits: { fileSize: AUDIT_UPLOAD_LIMIT_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "application/zip" || file.originalname.endsWith(".zip")) {
      cb(null, true);
    } else {
      cb(new Error("Only ZIP files are accepted"));
    }
  },
});

// ---- YAML size cap (SEC-06 FINDING D-1) ----

// 512 KB — chosen as a generous upper bound for real-world scenario YAML files.
// Status code 400 chosen over 413 for consistency with the existing apiError()-based
// INVALID_INPUT pattern used throughout routes.ts and with SEC-06 requirement wording.
// 413 would be more semantically correct per RFC 7231 §6.5.11 but the internal-tool
// convention prioritizes error-code uniformity. Documented per REVIEWS Divergent Views item 5.
const MAX_YAML_BYTES = 512 * 1024; // 512 KB — SEC-06 FINDING D-1 DoS cap

// ---- ZIP decompression budget (F027) ----

/**
 * Ceiling on total bytes written to disk by a single `extractZip` call.
 *
 * multer caps the UPLOAD at 200 MB, which says nothing about what it expands
 * to. Measured 2026-09-08 through the live endpoint: a 1.00 MB upload wrote
 * 1025 MB into `tmpdir()` and returned 200. Scaled to the 200 MB limit that is
 * ~200 GB per authenticated request, at 10 requests/minute.
 *
 * 4 GB, NOT the 1 GB the audit row proposed — 1 GB would reject this
 * project's own archive of record. Measured across every `audit_pack.zip` in
 * the tree: the largest is `1000vcn-pass` at 1754 MB uncompressed from a 95 MB
 * zip, and the highest ratio seen anywhere is 34.4:1. So 4 GB is 2.3x the
 * biggest real pack, while the bomb above sat at 1028:1.
 */
export const MAX_EXTRACTED_BYTES = 4 * 1024 * 1024 * 1024;

/** Entry-count ceiling. Real audit packs carry 8-12 entries; this is ~80x. */
export const MAX_ZIP_ENTRIES = 1000;

/**
 * Budget overrides. Exported and injectable ONLY so the guards can be
 * exercised for real — proving the 4 GB path would mean writing 4 GB in CI,
 * and a guard tested by hand-built inputs is a guard not tested at all. The
 * production call site passes nothing and gets the constants above.
 */
export interface ExtractLimits {
  maxBytes?: number;
  maxEntries?: number;
}

// ---- ZIP extraction helper with path traversal rejection (AUDIT-07, D-04) ----

export async function extractZip(
  zipPath: string,
  destDir: string,
  limits: ExtractLimits = {},
): Promise<void> {
  const maxBytes = limits.maxBytes ?? MAX_EXTRACTED_BYTES;
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;
  let entryCount = 0;
  let totalBytes = 0;

  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err) return reject(err);
      // Settle-once guard: the budget can trip mid-stream while yauzl still
      // has entries queued, and a second reject would be swallowed silently.
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        try { zipfile.close(); } catch { /* already closed */ }
        reject(e);
      };
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (settled) return;
        if (++entryCount > maxEntries) {
          return fail(new Error(`INVALID_ARCHIVE: too many entries (limit ${maxEntries})`));
        }
        // Path traversal rejection — reject before openReadStream
        if (
          entry.fileName.includes("..") ||
          entry.fileName.startsWith("/") ||
          entry.fileName.startsWith("\\")
        ) {
          return fail(new Error("INVALID_ARCHIVE: path traversal detected"));
        }
        // Directory entry — skip
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        const destPath = join(destDir, entry.fileName);
        mkdirSync(dirname(destPath), { recursive: true });
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr) return fail(streamErr);
          const writeStream = createWriteStream(destPath);
          // F027: count bytes as they are DECOMPRESSED, not `entry.uncompressedSize`.
          // That header is attacker-controlled and can lie; only what actually
          // reaches the disk is authoritative. Destroying the read stream makes
          // `pipeline` reject, so the budget aborts mid-entry rather than after
          // the whole bomb has landed.
          readStream.on("data", (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              readStream.destroy(
                new Error(
                  `INVALID_ARCHIVE: uncompressed size exceeds ${maxBytes} bytes`,
                ),
              );
            }
          });
          pipeline(readStream, writeStream)
            .then(() => { if (!settled) zipfile.readEntry(); })
            .catch(fail);
        });
      });
      zipfile.on("end", done);
      zipfile.on("error", fail);
    });
  });
}

// ---- checksums.txt parser (AUDIT-07) ----

function parseChecksums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf("  "); // two spaces
    if (spaceIdx === -1) continue;
    const hash = trimmed.slice(0, spaceIdx);
    const relpath = trimmed.slice(spaceIdx + 2).replace(/\\/g, "/");
    map.set(relpath, hash);
  }
  return map;
}

// ---- Find checksums.txt under extracted root (AUDIT-07) ----

function findChecksumFile(rootDir: string): string {
  // Direct: rootDir/checksums.txt
  const direct = join(rootDir, "checksums.txt");
  if (existsSync(direct)) return direct;
  // One level deep: rootDir/<subdir>/checksums.txt
  for (const entry of readdirSync(rootDir)) {
    const nested = join(rootDir, entry, "checksums.txt");
    if (existsSync(nested)) return nested;
  }
  // PD-50-14: this is a distinct failure from a traversal rejection — a zip
  // with no checksums.txt at all isn't a corrupted/malicious audit pack, it's
  // simply not an audit pack. Message prefix lets the route catch map it to
  // its own 400 NOT_AUDIT_PACK code instead of the misleading INVALID_ARCHIVE.
  throw new Error("NOT_AUDIT_PACK: checksums.txt not found");
}

// ---- Uncovered-files walk (PD-50-14, T-50-20) ----

/**
 * Relative paths of regular files under `packRoot` that are not in the
 * checksum map and are not `checksums.txt` itself. Names only — no hashing,
 * no content reads (T-50-20 DoS mitigation). Recursive, sorted, capped at
 * 200 entries so a pathological pack can't blow up the response.
 */
function listUncoveredFiles(packRoot: string, expectedMap: Map<string, string>): string[] {
  const uncovered: string[] = [];
  function walk(dir: string, relBase: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        if (relPath === "checksums.txt") continue;
        if (!expectedMap.has(relPath)) uncovered.push(relPath);
      }
    }
  }
  walk(packRoot, "");
  uncovered.sort();
  return uncovered.slice(0, 200);
}

/**
 * Coerce an arbitrary JSON value to a string, or null. Used when reading
 * run_manifest.json fields (T-50-19) — an uploaded pack's manifest is
 * untrusted JSON, so every field is coerced defensively rather than trusted
 * to already be the right type.
 */
function toStringOrNull(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return null;
  return String(value);
}

interface AuditPackFacts {
  runId: string | null;
  runLabel: string | null;
  scenarioName: string | null;
  runStatus: string | null;
  endedAt: string | null;
  appVersion: string | null;
  manifestMatch: boolean | null;
}

/**
 * Read and parse `run_manifest.json` from `packRoot` into the six facts the
 * "This pack" panel needs. Returns null when the file is absent, unreadable,
 * or not valid JSON (T-50-19) — never throws, never produces a 500.
 */
function readAuditPackFacts(
  packRoot: string,
  files: Array<{ path: string; match: boolean }>,
): AuditPackFacts | null {
  try {
    const manifestPath = join(packRoot, "run_manifest.json");
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, any>;
    const manifestRow = files.find((f) => f.path === "run_manifest.json");
    return {
      runId: toStringOrNull(manifest?.run_id),
      runLabel: toStringOrNull(manifest?.operator_declared?.label),
      scenarioName: toStringOrNull(manifest?.scenario?.name),
      runStatus: toStringOrNull(manifest?.execution?.status),
      endedAt: toStringOrNull(manifest?.execution?.end_time),
      appVersion: toStringOrNull(manifest?.measured?.app_version),
      manifestMatch: manifestRow ? manifestRow.match : null,
    };
  } catch {
    return null;
  }
}

export async function registerRoutes(
  httpServer: Server,
  app: Express,
): Promise<Server> {
  // === Auth Routes (unprotected) ===

  // POST /api/auth/register
  app.post(
    "/api/auth/register",
    registerRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // Validate input
        const parseResult = insertUserSchema.safeParse(req.body);
        if (!parseResult.success) {
          return apiError(res, 400, "INVALID_INPUT", "Invalid input", { errors: parseResult.error.flatten() });
        }
        const { username, password } = parseResult.data;

        // Enforce minimum password length (8 chars per locked decision)
        if (password.length < 8) {
          return apiError(res, 400, "INVALID_INPUT", "Password must be at least 8 characters");
        }

        // Check uniqueness
        const existing = await storage.getUserByUsername(username);
        if (existing) {
          return apiError(res, 400, "USERNAME_TAKEN", "Username already taken");
        }

        // Auto-create default organization (per locked decision)
        const org = await storage.createOrganization({
          name: `${username}'s Organization`,
        });

        // Hash password and create user
        const hashed = await hashPassword(password);
        const user = await storage.createUser({
          username,
          password: hashed,
          orgId: org.id,
        });

        // Sign JWT for headless clients (includes orgId for downstream auth)
        const token = await signToken({
          sub: user.id,
          username: user.username,
          orgId: org.id,
        });

        // Log the user in (set session) for browser clients
        const { password: _pw, ...safeUser } = user;
        req.login(safeUser as Express.User, (err) => {
          if (err) return next(err);
          res.status(201).json({ user: safeUser, token });
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/auth/login
  app.post(
    "/api/auth/login",
    loginRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      passport.authenticate(
        "local",
        async (
          err: unknown,
          user: Express.User | false,
          info: { message: string },
        ) => {
          if (err) return next(err);
          if (!user)
            return apiError(res, 401, "INVALID_CREDENTIALS", info?.message || "Invalid credentials");

          req.login(user, async (loginErr) => {
            if (loginErr) return next(loginErr);
            try {
              const token = await signToken({
                sub: user.id,
                username: user.username,
                orgId: user.orgId,
              });
              res.json({ user, token });
            } catch (tokenErr) {
              next(tokenErr);
            }
          });
        },
      )(req, res, next);
    },
  );

  // POST /api/auth/logout
  app.post(
    "/api/auth/logout",
    (req: Request, res: Response, next: NextFunction) => {
      req.logout((err) => {
        if (err) return next(err);
        req.session.destroy((destroyErr) => {
          if (destroyErr) return next(destroyErr);
          res.clearCookie("connect.sid");
          res.json({ message: "Logged out" });
        });
      });
    },
  );

  // GET /api/auth/me — returns current user (requires auth)
  app.get("/api/auth/me", requireAuth, (req: Request, res: Response) => {
    res.json({ user: req.user });
  });

  // GET /api/auth/token — re-issue JWT for an authenticated session (for Socket.IO reconnect after page refresh)
  app.get("/api/auth/token", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = await signToken({
        sub: req.user!.id,
        username: req.user!.username,
        orgId: req.user!.orgId,
      });
      res.json({ token });
    } catch (err) {
      next(err);
    }
  });

  // === Protected API routes ===

  // GET /api/scenarios — list available scenarios from YAML files
  app.get(
    "/api/scenarios",
    requireAuth,
    (_req: Request, res: Response, next: NextFunction) => {
      try {
        const dir = join(process.cwd(), "scenario", "examples");
        const files = readdirSync(dir).filter((f) => f.endsWith(".yaml"));
        const scenarios = files.map((filename) => {
          const content = readFileSync(join(dir, filename), "utf-8");
          const parsed = YAML.parse(content);
          return {
            name: parsed.name ?? filename.replace(".yaml", ""),
            description: parsed.description ?? null,
            version: parsed.version ?? null,
            vcnCount: parsed.vcn_cohort?.count ?? null,
            timelineEventCount: Array.isArray(parsed.timeline) ? parsed.timeline.length : 0,
            csmsUrl: parsed.adapter?.options?.csms_url ?? null,
            filename,
          };
        });
        res.json({ scenarios });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs — paginated run list
  app.get(
    "/api/runs",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
        const status = req.query.status as string | undefined;
        const scenario = req.query.scenario as string | undefined;

        // Phase 50: exact-match scenarioId filter for Scenario Detail's "Runs
        // of this scenario" table. runs.scenario_id is a Postgres uuid column —
        // a non-uuid value must be rejected here, before storage ever sees it,
        // or Postgres raises 22P02 and the request 500s (RESEARCH Pitfall 2).
        const scenarioIdRaw = req.query.scenarioId;
        if (scenarioIdRaw !== undefined) {
          const parsed = z.string().uuid().safeParse(scenarioIdRaw);
          if (!parsed.success) {
            return apiError(res, 400, "INVALID_INPUT", "scenarioId must be a UUID");
          }
        }
        const scenarioId = typeof scenarioIdRaw === "string" ? scenarioIdRaw : undefined;

        // Phase 42 RDECL-06: filtering and sorting happen against the WHOLE
        // org-scoped result set, not the 20 rows on the current page.
        const searchRaw = typeof req.query.search === "string" ? req.query.search.trim() : "";
        const search = searchRaw.slice(0, 200) || undefined;

        // `tags=a&tags=b` and `tags=a,b` are both accepted. Capped at the shared
        // maximum so the query cannot be grown without bound (T-42-12).
        const tagsRaw = req.query.tags;
        const tags = (Array.isArray(tagsRaw) ? tagsRaw : tagsRaw ? [tagsRaw] : [])
          .flatMap((t) => String(t).split(","))
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
          .slice(0, MAX_TAGS);

        // The allow-list is checked BEFORE any query is built: an unmatched
        // value is rejected, never interpolated into an order clause (T-42-10).
        const sortByRaw = req.query.sortBy;
        if (sortByRaw !== undefined && !isRunSortColumn(sortByRaw)) {
          return apiError(
            res,
            400,
            "INVALID_INPUT",
            `sortBy must be one of: ${Object.keys(RUN_SORT_COLUMNS).join(", ")}`,
          );
        }
        const sortDirRaw = req.query.sortDir;
        if (sortDirRaw !== undefined && !isSortDir(sortDirRaw)) {
          return apiError(res, 400, "INVALID_INPUT", "sortDir must be 'asc' or 'desc'");
        }

        const result = await storage.listRuns({
          page,
          limit,
          status,
          scenario,
          scenarioId,
          orgId: req.user!.orgId,
          search,
          tags: tags.length > 0 ? tags : undefined,
          sortBy: sortByRaw,
          sortDir: sortDirRaw,
        });
        res.json({ runs: result.runs, total: result.total, page, limit });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/active — returns the active run ID for dashboard polling on mount
  // Returns { runId: string } if a run is in progress, or 404 if none active.
  // CRITICAL: Must be registered BEFORE /api/runs/:id (same reason as /compare).
  app.get(
    "/api/runs/active",
    requireAuth,
    (_req: Request, res: Response) => {
      const activeRunId = runGuard.getActiveRunId();
      if (!activeRunId) {
        return apiError(res, 404, "NO_ACTIVE_RUN", "No run is currently active");
      }
      res.json({ runId: activeRunId });
    },
  );

  // GET /api/runs/last-declared — the operator's own last declared metadata, for
  // prefilling the next run's form (Phase 42 RDECL-04).
  //
  // CRITICAL: Must be registered BEFORE /api/runs/:id (same reason as /compare) —
  // Express otherwise matches the literal "last-declared" as an :id param and the
  // request silently hits the detail handler. Guarded by a route-ordering test in
  // server/routes.lastRun.test.ts.
  //
  // Scoped by user id, not org id: org scope would prefill a teammate's metadata
  // as yours (T-42-11). `label` is deliberately omitted — it is run-specific, and
  // a stale one carried forward would lie in the run list. No prior run answers
  // 200 with `{}`, not 404: a first run is a normal state, and the client renders
  // the prefill control disabled with a hint.
  app.get(
    "/api/runs/last-declared",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const last = await storage.getLastDeclaredMetadataForUser(req.user!.id);
        if (!last) return res.json({});
        const { label: _label, ...prefill } = last;
        res.json(prefill);
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/tags — the distinct normalised tags in use across the caller's
  // org, for the tag input's autocomplete (Phase 42 RDECL-06, D-11).
  //
  // CRITICAL: Must be registered BEFORE /api/runs/:id, same as the route above.
  //
  // Autocomplete — not write-time normalisation alone — is what stops tag drift:
  // normalising still lets two spellings of the same idea diverge. An org with no
  // tagged runs gets an empty array, not a 404.
  app.get(
    "/api/runs/tags",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tags = await storage.listOrgTags(req.user!.orgId);
        res.json({ tags });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/compare?ids=a,b,c — combined endpoint for run comparison view
  //
  // CRITICAL: This route MUST be registered BEFORE /api/runs/:id below.
  // Otherwise Express interprets the literal "compare" as an :id param and the
  // request silently hits the detail handler returning 404 "Run not found".
  // See 14-RESEARCH.md Pitfall #1; integration test "route-not-shadowed" guards this.
  //
  // Returns: { runs: Run[], telemetry: { [id]: { events: object[] } } }
  // - Order in runs[] matches order of ids in the query string (first id is the
  //   default baseline per D-03; D-06 baseline dropdown re-renders client-side).
  // - Duplicate ids are de-duped server-side preserving first occurrence.
  // - Telemetry is streamed via readline + server-side filtered to 4 chart types
  //   (loadRunTelemetry from server/compare.ts).
  // - Per-id orgId check: cross-org reads return 404 NOT_FOUND (not 403) to
  //   avoid leaking existence of runs owned by other orgs (T-14-07, T-14-10).
  app.get(
    "/api/runs/compare",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const idsParam = (req.query.ids as string | undefined)?.trim();
        if (!idsParam) {
          return apiError(res, 400, "INVALID_INPUT", "ids query param is required");
        }

        // Split, trim, drop blanks, de-duplicate preserving order
        const ids = [
          ...new Set(idsParam.split(",").map((s) => s.trim()).filter(Boolean)),
        ];

        if (ids.length < 2) {
          return apiError(res, 400, "TOO_FEW_RUNS", "Comparison requires at least 2 runs");
        }
        if (ids.length > 10) {
          return apiError(res, 400, "TOO_MANY_RUNS", "Comparison supports up to 10 runs");
        }

        // First pass: resolve all runs sequentially-fast (storage.getRun is
        // in-memory or a single DB hit) and enforce org ownership before
        // touching the filesystem. Same envelope for missing AND cross-org
        // to avoid existence leaks.
        const runs: NonNullable<Awaited<ReturnType<typeof storage.getRun>>>[] = [];
        for (const id of ids) {
          const run = await storage.getRun(id);
          if (!run || run.orgId !== req.user!.orgId) {
            return apiError(res, 404, "NOT_FOUND", "Run not found");
          }
          runs.push(run);
        }

        // Second pass: parallel fan-out of telemetry reads with shared
        // AbortController so a client disconnect or wall-clock timeout
        // cancels every in-flight readline at once (HARD-09 / HARD-10).
        const controller = new AbortController();
        const onClose = () => controller.abort();
        req.on("close", onClose);

        // F087: this route also omitted the timeout argument and took the 30 s
        // default. It is the worst place to do that — up to 10 runs are read in
        // parallel under ONE budget, so it had less headroom per file than the
        // single-run routes, not more. Size the budget off the LARGEST
        // participating file: the shared controller means one slow file aborts
        // them all, so the biggest one sets the deadline.
        let largestTelemetryBytes = 0;
        for (const run of runs) {
          if (!run.telemetryPath) continue;
          try {
            largestTelemetryBytes = Math.max(largestTelemetryBytes, statSync(run.telemetryPath).size);
          } catch { /* missing/inaccessible — contributes 0 */ }
        }
        const timeoutMs = selectTelemetryTimeout(largestTelemetryBytes);

        try {
          const telemetryResults = await withTelemetryTimeout(
            controller,
            (signal) =>
              Promise.all(
                runs.map(async (run) =>
                  run.telemetryPath
                    ? loadRunTelemetry(run.telemetryPath, signal)
                    : { events: [] as object[], truncated: false },
                ),
              ),
            timeoutMs,
          );

          const telemetry: Record<string, { events: object[]; truncated: boolean }> = {};
          for (let i = 0; i < runs.length; i++) {
            telemetry[runs[i].id] = telemetryResults[i];
          }

          // If the client disconnected mid-read, don't bother writing the
          // response — the socket is already gone. Express will silently
          // drop the write, but skipping it avoids the headers-already-sent
          // race when the AbortController fired during JSON serialization.
          if (res.writableEnded || req.destroyed) return;
          res.json({ runs, telemetry });
        } catch (err) {
          if (err instanceof Error && err.message === "TELEMETRY_TIMEOUT") {
            return apiError(
              res,
              503,
              "TELEMETRY_TIMEOUT",
              "Telemetry read exceeded time budget",
            );
          }
          if (err instanceof Error && /abort/i.test(err.message)) {
            // Client disconnect — nothing to respond to.
            return;
          }
          throw err;
        } finally {
          req.removeListener("close", onClose);
        }
      } catch (err) {
        next(err);
      }
    },
  );

  // Phase 42 plan 42-10 (D-05): `metadataEditedBy` is a uuid FK, not a
  // display name. Every surface that returns a Run to the client resolves it
  // to the editor's username here, rather than leaking a raw uuid onto the
  // card or making the client do a second round trip.
  async function withEditorUsername(
    run: Run,
  ): Promise<Run & { metadataEditedByUsername: string | null }> {
    if (!run.metadataEditedBy) {
      return { ...run, metadataEditedByUsername: null };
    }
    const editor = await storage.getUser(run.metadataEditedBy);
    return { ...run, metadataEditedByUsername: editor?.username ?? "unknown" };
  }

  // GET /api/runs/:id — run detail
  app.get(
    "/api/runs/:id",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }
        res.json(await withEditorUsername(run));
      } catch (err) {
        next(err);
      }
    },
  );

  // PATCH /api/runs/:id/metadata — revise the nine operator-declared fields on a
  // finished run (Phase 42 RDECL-05). The app's first PATCH route.
  //
  // Registration order is NOT load-bearing here, unlike /api/runs/active and
  // /api/runs/compare: this route differs from GET /api/runs/:id in BOTH method
  // and path depth (a second literal segment), so Express cannot confuse them.
  //
  // The update is built from an explicit allow-list, never from a spread of the
  // request body (T-42-09) — a `status` or `score` key in the body is inert.
  // It writes no edit-trail column: plan 42-10 owns that, behind a human decision.
  app.patch(
    "/api/runs/:id/metadata",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        // 404 and not 403, so cross-org existence never leaks (T-42-08) — the
        // same shape GET and DELETE /api/runs/:id use.
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }

        const parsed = updateRunMetadataSchema.safeParse(req.body);
        if (!parsed.success) {
          return apiError(
            res,
            400,
            "INVALID_INPUT",
            "Run metadata validation failed",
            parsed.error.flatten(),
          );
        }

        // Normalise on WRITE, exactly as POST /api/runs does. Skipping this
        // would let a tag edited here diverge in case from a tag typed at
        // create time, silently breaking the run-list tag filter.
        const declared = normalizeDeclaredMetadata(parsed.data);

        // Only keys the caller actually sent are touched. A scalar the caller
        // sent that trims to empty is a deliberate clear and becomes null.
        const updates: Partial<Run> = {};
        for (const key of ["label", "csmsProduct", "csmsVersion", "environment"] as const) {
          if (parsed.data[key] !== undefined) {
            updates[key] = declared[key] ?? null;
          }
        }
        if (parsed.data.tags !== undefined) {
          updates.tags = declared.tags ?? null;
        }
        if (parsed.data.operatorMetadata !== undefined) {
          updates.operatorMetadata = declared.operatorMetadata ?? null;
        }

        // Phase 42 plan 42-10 (D-05, ratified by the human operator
        // 2026-09-28): stamp the edit trail on every successful update, from
        // the authenticated session ONLY — never from the request body
        // (T-42-43). A 404 or 400 returns before this line, so a rejected
        // PATCH never touches either column.
        updates.metadataEditedAt = new Date();
        updates.metadataEditedBy = req.user!.id;

        const updated = await storage.updateRun(req.params.id, updates);
        if (!updated) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }
        res.json({ ...updated, metadataEditedByUsername: req.user!.username });
      } catch (err) {
        next(err);
      }
    },
  );

  // DELETE /api/runs/:id — delete a completed/failed/cancelled run and its filesystem artifacts
  app.delete(
    "/api/runs/:id",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }
        if (run.status === "running" || run.status === "pending" || run.status === "enrolling") {
          return apiError(res, 409, "RUN_IN_PROGRESS", "Cannot delete an active run — cancel it first");
        }
        const deleted = await storage.deleteRun(req.params.id);
        if (!deleted) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }
        // Best-effort filesystem cleanup — don't fail the request if dir is missing
        const runDir = join(process.cwd(), "runs", req.params.id);
        if (existsSync(runDir)) {
          try { rmSync(runDir, { recursive: true, force: true }); } catch { /**/ }
        }
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/runs — trigger scenario execution (async 202 response)
  app.post(
    "/api/runs",
    requireAuth,
    // requireAuth BEFORE runCreationRateLimiter is intentional — 401s do not consume rate-limit quota;
    // only authenticated hits count against the limit, which reflects real user activity while
    // unauthenticated hits are rejected earlier and cheaply (REVIEWS Divergent Views item 4).
    // Alternative (rate-limit before auth) would count unauthenticated probe traffic, offering
    // defense-in-depth against DDoS but polluting per-IP counters for legitimate shared-NAT users.
    // For an internal tool the auth-first order is preferred.
    runCreationRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // Validate request body
        const parseResult = createRunRequestSchema.safeParse(req.body);
        if (!parseResult.success) {
          return apiError(res, 400, "INVALID_INPUT", "Invalid request body", {
            errors: parseResult.error.flatten(),
          });
        }

        // ── Single-run invariant (F006) ────────────────────────────────────
        // This used to be a bare `runGuard.isActive()` check, with the actual
        // `acquire` happening later inside bridge.startRun. Two `await`s sat
        // between them, so two concurrent POSTs both passed the check, both
        // inserted a run row, and both got 202. The loser's startRun then threw
        // BEFORE its own try block, so the only handler was a `.catch` that
        // console.error'd — leaving a row stuck at status "pending" forever:
        // reconcileZombieRuns only looked at "running", and DELETE refuses
        // "pending". Unreachable and undeletable.
        //
        // Node is single-threaded, so the fix is to make check-and-take atomic
        // by doing it with no `await` in between. `acquire` is synchronous, and
        // the guard is keyed by run id — hence the id is minted HERE and handed
        // to createRun, rather than being read back from the database.
        //
        // Everything after this point MUST release on failure or the guard
        // wedges and every future run 409s — worse than the bug being fixed.
        // Hence `finally` + an explicit ownership flag rather than a `catch`:
        // the scenario-not-found path below `return`s, and a `return` inside a
        // try does not run its catch. Ownership transfers only once startRun
        // has actually been called, and from then on startRun's own `finally`
        // is what releases.
        const runId = randomUUID();
        if (!runGuard.acquire(runId)) {
          return apiError(res, 409, "RUN_IN_PROGRESS", "A run is already in progress", {
            activeRunId: runGuard.getActiveRunId(),
          });
        }
        let guardHandedOff = false;

        try {
        // Resolve scenarioId → yamlContent for DB-backed scenarios.
        // The bridge can consume either a filesystem name or inline YAML; this
        // is the only place that bridges DB storage into that contract.
        const reqData = { ...parseResult.data };
        let scenarioName: string;
        let scenarioYaml: string | undefined;

        if (reqData.scenarioId) {
          const scenarioRecord = await storage.getScenario(reqData.scenarioId);
          // SEC-03: combined null+org check returns 404 (not 403) to prevent existence leaks.
          // "Scenario belongs to another org" previously returned 403 which disclosed existence.
          if (!scenarioRecord || scenarioRecord.orgId !== req.user!.orgId) {
            return apiError(res, 404, "NOT_FOUND", "Scenario not found");
          }
          scenarioName = scenarioRecord.name;
          scenarioYaml = scenarioRecord.yamlContent;
        } else {
          scenarioName = reqData.scenario!;
        }

        // Phase 42 RDECL-01/02/03: normalise the nine declared fields on WRITE.
        // Tags are lowercased/trimmed/deduped here and never at display time
        // (D-11) — `Scale` and `scale` must filter as one tag, and the PATCH
        // path in plan 42-03 calls this same helper for the same reason.
        const declared = normalizeDeclaredMetadata(reqData);

        // Create DB record under the id the guard was already taken with.
        const run = await storage.createRun({
          id: runId,
          scenarioName,
          scenarioId: reqData.scenarioId ?? null,
          vcnCount: reqData.vcnCount ?? 1,
          userId: req.user!.id,
          orgId: req.user!.orgId,
          // Phase 42 RDECL-01/RDECL-02: operator-declared, stored normalised.
          // Never read back as measured evidence by anything downstream.
          label: declared.label ?? null,
          csmsProduct: declared.csmsProduct ?? null,
          csmsVersion: declared.csmsVersion ?? null,
          environment: declared.environment ?? null,
          tags: declared.tags ?? null,
          operatorMetadata: declared.operatorMetadata ?? null,
        });

        // Fire bridge async — DO NOT await (200ms guarantee).
        // startRun re-acquires the same id (a no-op success) and owns the guard
        // from here: its `finally` releases it. Set BEFORE the call so a
        // synchronous throw inside startRun cannot double-release.
        guardHandedOff = true;
        bridge.startRun(run.id, { ...reqData, scenarioYaml, scenarioName }).catch(async (err) => {
          console.error(`Bridge error for run ${run.id}:`, err);
          // F006 layer 2: the row exists and nothing else will ever touch it —
          // startRun can throw before the try block that would have marked it
          // running. Without this the row is stranded at "pending", which
          // reconcile skipped and DELETE refuses.
          try {
            await storage.updateRun(run.id, {
              status: "failed",
              completedAt: new Date(),
              metricsJson: { error: String(err) },
            });
          } catch (updateErr) {
            console.error(`Failed to mark run ${run.id} as failed:`, updateErr);
          }
        });

        // Return 202 immediately
        res.status(202).json({ runId: run.id, status: "pending" });
        } finally {
          // Covers BOTH the thrown paths and the early `return apiError(404)`.
          // Only releases what we still own: once startRun has been called it
          // owns the guard, and releasing here would free a live run.
          if (!guardHandedOff) runGuard.release();
        }
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/runs/:id/cancel — cancel a running run
  app.post(
    "/api/runs/:id/cancel",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }

        // Can only cancel active (pending/enrolling/running) runs
        if (
          run.status !== "pending" &&
          run.status !== "running" &&
          run.status !== "enrolling"
        ) {
          return apiError(
            res,
            409,
            "INVALID_STATUS",
            `Cannot cancel run with status '${run.status}'`,
          );
        }

        const cancelled = runGuard.getActiveRunId() === req.params.id && runGuard.cancel();
        if (!cancelled) {
          // Run exists in DB but is not the active bridge run — mark cancelled directly
          await storage.updateRun(req.params.id, {
            status: "cancelled",
            completedAt: new Date(),
          });
        }

        res.json({ runId: req.params.id, status: "cancelling" });
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/runs/:id/rescore — recompute scorecard from existing run artifacts
  app.post(
    "/api/runs/:id/rescore",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }
        if (run.status !== "completed") {
          return apiError(res, 409, "INVALID_STATUS", "Can only rescore completed runs");
        }
        const outDir = join(process.cwd(), "runs", req.params.id);
        const resolvedScenarioPath = join(outDir, "resolved_scenario.json");
        if (!existsSync(outDir) || !existsSync(resolvedScenarioPath)) {
          return apiError(res, 409, "NO_ARTIFACTS", "Run artifacts not found on disk");
        }
        const resolvedScenario = JSON.parse(readFileSync(resolvedScenarioPath, "utf-8"));
        const scorecard = await computeScorecard(req.params.id, outDir, resolvedScenario);
        const metricsDir = join(outDir, "metrics");
        if (!existsSync(metricsDir)) mkdirSync(metricsDir, { recursive: true });
        writeFileSync(join(metricsDir, "scorecard.json"), JSON.stringify(scorecard, null, 2));
        const summary = scorecard.summary;
        const pass = summary.pass ?? 0;
        const fail = summary.fail ?? 0;
        const score = pass + fail > 0 ? pass / (pass + fail) : null;
        await storage.updateRun(req.params.id, {
          metricsJson: scorecard as unknown as Record<string, unknown>,
          score,
        });
        res.json({ ok: true, overall: scorecard.overall });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/:id/telemetry — read telemetry events with optional filters
  app.get(
    "/api/runs/:id/telemetry",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Run not found");
        }

        // Telemetry only available for completed or failed runs
        if (run.status !== "completed" && run.status !== "failed") {
          return apiError(
            res,
            409,
            "RUN_IN_PROGRESS",
            "Telemetry only available for completed or failed runs",
          );
        }

        if (!run.telemetryPath || !existsSync(run.telemetryPath)) {
          return apiError(res, 404, "NO_TELEMETRY", "No telemetry data for this run");
        }

        // Parse query filters
        const vcnId = req.query.vcnId as string | undefined;
        const eventType = req.query.eventType as string | undefined;

        const filter = (ev: Record<string, unknown>): boolean => {
          if (vcnId && ev.vcn_id !== vcnId) return false;
          if (eventType && ev.event_type !== eventType) return false;
          return true;
        };

        // Wire client-disconnect → AbortController so the readline closes
        // and the file handle releases as soon as the socket dies
        // (HARD-10). The same controller is fired by the wall-clock
        // timeout (HARD-09).
        const controller = new AbortController();
        const onClose = () => controller.abort();
        req.on("close", onClose);

        // F087: this route used to omit the timeout argument and silently take the
        // 30 s default, so a 600 MB run 503'd here while /chart-data got 300 s for
        // the very same file. Same size-adaptive selection as every other
        // telemetry-bound route.
        let telemetrySize = 0;
        try { telemetrySize = statSync(run.telemetryPath!).size; } catch { /* missing/inaccessible — size stays 0, small-file timeout applies */ }
        const timeoutMs = selectTelemetryTimeout(telemetrySize);

        try {
          const result = await withTelemetryTimeout(controller, (signal) =>
            streamTelemetryWithCap(
              run.telemetryPath!,
              filter,
              MAX_TELEMETRY_EVENTS,
              signal,
            ),
            timeoutMs,
          );

          if (res.writableEnded || req.destroyed) return;
          res.json({
            events: result.events,
            total: result.events.length,
            truncated: result.truncated,
          });
        } catch (err) {
          if (err instanceof Error && err.message === "TELEMETRY_TIMEOUT") {
            return apiError(
              res,
              503,
              "TELEMETRY_TIMEOUT",
              "Telemetry read exceeded time budget",
            );
          }
          if (err instanceof Error && /abort/i.test(err.message)) {
            return;
          }
          throw err;
        } finally {
          req.removeListener("close", onClose);
        }
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/:id/chart-data — server-side chart aggregation for run-detail power curves.
  // Streams the full telemetry JSONL in two passes (span detection + bucketing) without
  // the 50k-event cap, returns pre-bucketed PhysicsModel + MeterValues arrays (≤720 points
  // each) ready for Recharts. Handles arbitrarily large telemetry files.
  app.get(
    "/api/runs/:id/chart-data",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        if (run.status !== "completed" && run.status !== "failed") {
          return apiError(res, 409, "RUN_IN_PROGRESS", "Chart data only available for completed or failed runs");
        }

        if (!run.telemetryPath || !existsSync(run.telemetryPath)) {
          return apiError(res, 404, "NO_TELEMETRY", "No telemetry data for this run");
        }

        const maxPoints = Math.min(
          2000,
          Math.max(100, parseInt(req.query.maxPoints as string) || 720),
        );

        const cached = readFleetCache(run.id, maxPoints);
        if (cached) {
          return res.json(cached);
        }

        const controller = new AbortController();
        const onClose = () => controller.abort();
        req.on("close", onClose);

        let telemetrySize = 0;
        try { telemetrySize = statSync(run.telemetryPath!).size; } catch { /* missing/inaccessible — size stays 0, small-file timeout applies */ }
        const timeoutMs = selectTelemetryTimeout(telemetrySize);

        try {
          const result = await withTelemetryTimeout(controller, (signal) =>
            buildChartData(run.telemetryPath!, maxPoints, signal),
            timeoutMs,
          );

          if (res.writableEnded || req.destroyed) return;
          writeFleetCache(run.id, maxPoints, result);
          res.json(result);
        } catch (err) {
          if (err instanceof Error && err.message === "TELEMETRY_TIMEOUT") {
            return apiError(res, 503, "TELEMETRY_TIMEOUT", "Chart data read exceeded time budget");
          }
          if (err instanceof Error && /abort/i.test(err.message)) return;
          throw err;
        } finally {
          req.removeListener("close", onClose);
        }
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/:id/audit-pack — stream audit_pack.zip to browser
  app.get(
    "/api/runs/:id/audit-pack",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        const zipPath = join(process.cwd(), "runs", req.params.id, "audit_pack.zip");
        if (!existsSync(zipPath)) {
          return apiError(res, 404, "NO_AUDIT_PACK", "Audit pack not found for this run");
        }

        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="audit_${req.params.id.slice(0, 8)}.zip"`);
        const { createReadStream } = await import("fs");
        createReadStream(zipPath).pipe(res);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/runs/:id/build-audit-pack — build audit_pack.zip from run artifacts
  app.post(
    "/api/runs/:id/build-audit-pack",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        if (run.status !== "completed" && run.status !== "failed") {
          return apiError(res, 409, "RUN_IN_PROGRESS", "Audit pack can only be built for completed or failed runs");
        }

        const runDir = join(process.cwd(), "runs", req.params.id);
        if (!existsSync(runDir)) {
          return apiError(res, 404, "NO_RUN_DIR", "Run directory not found");
        }

        const manifestPath = join(runDir, "run_manifest.json");
        if (!existsSync(manifestPath)) {
          return apiError(res, 404, "NO_MANIFEST", "Run manifest not found — run may predate audit pack support");
        }

        const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
        const { AuditPackBuilder } = await import("../audit/builder.js");
        const builder = new AuditPackBuilder(runDir);
        await builder.build(manifest);
        const zipPath = await builder.createZip();

        res.json({ ok: true, zipPath });
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /api/audit-packs/verify — AUDIT-07: file-by-file SHA-256 integrity report per D-04/D-05/D-06.
   * Path traversal entries return 400 INVALID_ARCHIVE (D-04, ROADMAP success #4).
   */
  app.post(
    "/api/audit-packs/verify",
    requireAuth,
    fileUploadRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      // Callback-form multer wrapper maps MulterError → structured 400 (SEC-06 FINDING D-2).
      // Direct middleware form (auditUpload.single(...)) passes MulterError to next(err)
      // which reaches the global handler and returns 500 INTERNAL_ERROR — not acceptable.
      auditUpload.single("auditPack")(req, res, (err) => {
        if (err) {
          if (err instanceof multer.MulterError) {
            // F072 — this used to map EVERY MulterError to FILE_TOO_LARGE. multer
            // raises seven different codes; only LIMIT_FILE_SIZE is about size.
            // Telling a caller who sent the wrong field name that their file is
            // too large sends them to debug the wrong thing entirely.
            if (err.code === "LIMIT_FILE_SIZE") {
              return apiError(res, 400, "FILE_TOO_LARGE",
                `File exceeds ${AUDIT_UPLOAD_LIMIT_MB} MB limit`);
            }
            if (err.code === "LIMIT_UNEXPECTED_FILE") {
              return apiError(res, 400, "UNEXPECTED_FIELD",
                `Unexpected upload field '${err.field ?? "?"}' — the file must be sent as 'auditPack'`);
            }
            return apiError(res, 400, "UPLOAD_ERROR", `Upload rejected (${err.code})`);
          }
          if (err instanceof Error && err.message === "Only ZIP files are accepted") {
            return apiError(res, 400, "INVALID_FILE_TYPE", "Only ZIP files are accepted");
          }
          return next(err);
        }
        next();
      });
    },
    async (req: Request, res: Response, next: NextFunction) => {
      const tempDir = req.file?.destination;
      try {
        if (!req.file) return apiError(res, 400, "NO_FILE", "No file uploaded");

        const zipPath = req.file.path;
        const extractDir = join(tempDir!, "extracted");
        mkdirSync(extractDir, { recursive: true });

        // Extract with path traversal rejection inside extractZip()
        await extractZip(zipPath, extractDir);

        // Locate checksums.txt (may be under a subdirectory like audit_pack/)
        const checksumPath = findChecksumFile(extractDir);
        const packRoot = dirname(checksumPath);
        const expectedMap = parseChecksums(readFileSync(checksumPath, "utf-8"));

        // Build file-by-file integrity report (never iterates extracted files — only checksums map entries)
        const files: Array<{ path: string; expected: string; actual: string; match: boolean; size: number }> = [];
        for (const [relpath, expected] of expectedMap.entries()) {
          const actual = await sha256File(join(packRoot, relpath));
          let size = 0;
          try {
            size = statSync(join(packRoot, relpath)).size;
          } catch {
            // Listed in checksums.txt but missing on disk — size unknown, not an error here.
            size = 0;
          }
          files.push({ path: relpath, expected, actual, match: expected === actual, size });
        }

        // Read scenario.yaml only when its integrity row passes (CR-02: withhold on MISMATCH).
        const scenarioIntegrityOk = files.find((f) => f.path === "scenario.yaml")?.match ?? true;
        let yamlContent: string | null = null;
        let yamlHash: string | null = null;
        if (scenarioIntegrityOk) {
          try {
            yamlContent = readFileSync(join(packRoot, "scenario.yaml"), "utf-8");
            yamlHash = sha256(yamlContent);
          } catch {
            // Older packs without scenario.yaml — yamlContent stays null
          }
        }

        // PD-50-14: run_manifest.json facts for the "This pack" panel, and the
        // list of pack files not covered by checksums.txt.
        const pack = readAuditPackFacts(packRoot, files);
        const uncovered = listUncoveredFiles(packRoot, expectedMap);

        res.json({ files, yamlContent, yamlHash, pack, uncovered });
      } catch (err: unknown) {
        if (err instanceof Error && err.message.startsWith("NOT_AUDIT_PACK")) {
          return apiError(res, 400, "NOT_AUDIT_PACK", "This zip has no checksums.txt");
        }
        if (
          err instanceof Error &&
          (err.message.startsWith("INVALID_ARCHIVE") ||
            err.message.includes("invalid relative path"))
        ) {
          return apiError(res, 400, "INVALID_ARCHIVE", "INVALID_ARCHIVE: path traversal detected");
        }
        next(err);
      } finally {
        // D-05: always clean up temp directory (success and error paths)
        if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  // GET /api/runs/:id/chart-data/per-vcn — per-VCN power curves for run detail
  app.get(
    "/api/runs/:id/chart-data/per-vcn",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        if (run.status !== "completed" && run.status !== "failed") {
          return apiError(res, 409, "RUN_IN_PROGRESS", "Per-VCN chart data only available for completed or failed runs");
        }

        if (!run.telemetryPath || !existsSync(run.telemetryPath)) {
          return apiError(res, 404, "NO_TELEMETRY", "No telemetry data for this run");
        }

        const maxPoints = Math.min(3000, Math.max(50, parseInt(req.query.maxPoints as string) || 3000));
        const maxVcns = Math.min(50, Math.max(1, parseInt(req.query.maxVcns as string) || 10));

        // Cache always stores PERVCN_CACHE_MAX_VCNS (50); slice on read to requested count.
        const cachedPerVcn = readPerVcnCache(run.id, maxVcns, maxPoints);
        if (cachedPerVcn) {
          return res.json(cachedPerVcn);
        }

        const controller = new AbortController();
        const onClose = () => controller.abort();
        req.on("close", onClose);

        let telemetrySize = 0;
        try { telemetrySize = statSync(run.telemetryPath!).size; } catch { /* missing/inaccessible — size stays 0, small-file timeout applies */ }
        const timeoutMs = selectTelemetryTimeout(telemetrySize);

        try {
          // Always compute at the ceiling so the cache covers all maxVcns values.
          const result = await withTelemetryTimeout(controller, (signal) =>
            buildPerVcnChartData(run.telemetryPath!, maxPoints, PERVCN_CACHE_MAX_VCNS, signal),
            timeoutMs,
          );

          if (res.writableEnded || req.destroyed) return;
          writePerVcnCache(run.id, maxPoints, result);
          // Slice to the actually-requested count for this response.
          const sliced = maxVcns < result.vcns.length
            ? { vcns: result.vcns.slice(0, maxVcns), series: Object.fromEntries(result.vcns.slice(0, maxVcns).map(id => [id, result.series[id]])), totalVcns: result.totalVcns }
            : result;
          res.json(sliced);
        } catch (err) {
          if (err instanceof Error && err.message === "TELEMETRY_TIMEOUT") {
            return apiError(res, 503, "TELEMETRY_TIMEOUT", "Chart data read exceeded time budget");
          }
          if (err instanceof Error && /abort/i.test(err.message)) return;
          throw err;
        } finally {
          req.removeListener("close", onClose);
        }
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/models — list all 25 canonical EV models with display-ready parameters
  app.get(
    "/api/models",
    requireAuth,
    (_req: Request, res: Response, next: NextFunction) => {
      try {
        const DISPLAY_VOLTAGE_V = 240; // L2-240V assumption for max power display
        const models = CANONICAL_MODEL_NAMES.map((name) => {
          const m = EV_MODELS[name];
          const rampRates = m.ramp_rate_a_per_s;
          const latency = m.response_latency_s;
          const resolution = m.resolution || {};
          return {
            name,
            displayName: name.replace(/_/g, " "),
            capacityKwh: m.capacity_kwh,
            maxChargeA: m.max_charge_a,
            maxPowerKw: Math.round(m.max_charge_a * DISPLAY_VOLTAGE_V / 1000 * 10) / 10,
            rampRateUpAPerS: typeof rampRates === "object" ? rampRates.up : rampRates,
            rampRateDownAPerS: typeof rampRates === "object" ? rampRates.down : rampRates,
            deadBandUpA: resolution.dead_band_a?.up ?? 0,
            deadBandDownA: resolution.dead_band_a?.down ?? 0,
            latencyUpS: typeof latency === "object" ? latency.up : (latency ?? 0),
            latencyDownS: typeof latency === "object" ? latency.down : (latency ?? 0),
          };
        });
        res.json({ models });
      } catch (err) {
        next(err);
      }
    },
  );

  // ===================================================================
  // Scenario DB CRUD Routes
  //
  // NOTE: GET /api/scenarios (without /db) is the existing file-listing
  // route that reads YAML files from disk (scenario/examples/).
  // The /api/scenarios/db routes below are the DB-backed scenario CRUD
  // endpoints for the visual scenario builder. Both coexist intentionally.
  // ===================================================================

  // POST /api/scenarios/seed-templates — seed the templates in TEMPLATES (idempotent)
  // Placed before /db routes to avoid :id param conflict
  app.post(
    "/api/scenarios/seed-templates",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        await seedTemplates(storage, req.user!.orgId, req.user!.id);
        res.json({ message: "Templates seeded" });
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/scenarios — create a new scenario in the DB
  app.post(
    "/api/scenarios/db",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { name, description, yamlContent, tags, runDefaults } = req.body as Record<string, unknown>;

        if (typeof name !== "string" || name.length < 1 || name.length > 100) {
          return apiError(res, 400, "INVALID_INPUT", "name must be 1-100 characters");
        }
        if (typeof yamlContent !== "string" || yamlContent.length === 0) {
          return apiError(res, 400, "INVALID_INPUT", "yamlContent must be a non-empty string");
        }
        // typeof guard above ensures yamlContent is a string — Buffer.byteLength is type-safe here.
        if (Buffer.byteLength(yamlContent, "utf8") > MAX_YAML_BYTES) {
          return apiError(res, 400, "INVALID_INPUT", `yamlContent exceeds maximum size of ${MAX_YAML_BYTES / 1024} KB`);
        }

        let parsedRunDefaults: Record<string, unknown> | undefined;
        if (runDefaults !== undefined && runDefaults !== null) {
          const parsed = runDefaultsSchema.safeParse(runDefaults);
          if (!parsed.success) {
            return apiError(res, 400, "INVALID_INPUT", "runDefaults validation failed", parsed.error.flatten());
          }
          parsedRunDefaults = parsed.data as Record<string, unknown>;
        }

        const scenario = await storage.createScenario({
          name,
          description: typeof description === "string" ? description : undefined,
          yamlContent,
          tags: Array.isArray(tags) ? (tags as string[]) : undefined,
          isTemplate: false,
          orgId: req.user!.orgId,
          userId: req.user!.id,
          runDefaults: parsedRunDefaults,
        });

        res.status(201).json(scenario);
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/scenarios/db — list DB scenarios with filtering
  app.get(
    "/api/scenarios/db",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const isTemplateRaw = req.query.isTemplate as string | undefined;
        const tagsRaw = req.query.tags as string | undefined;
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

        const isTemplate =
          isTemplateRaw === "true" ? true : isTemplateRaw === "false" ? false : undefined;
        const tags = tagsRaw ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined;

        const searchRaw = req.query.search as string | undefined;
        const search = searchRaw?.trim() || undefined;
        const sortByRaw = req.query.sortBy as string | undefined;
        const sortBy = ['updatedAt', 'name', 'vcn_count'].includes(sortByRaw ?? '')
          ? (sortByRaw as 'updatedAt' | 'name' | 'vcn_count')
          : undefined;
        const sortDirRaw = req.query.sortDir as string | undefined;
        const sortDir = sortDirRaw === 'asc' || sortDirRaw === 'desc' ? sortDirRaw : undefined;

        const result = await storage.listScenarios({
          orgId: req.user!.orgId,
          isTemplate,
          tags,
          page,
          limit,
          search,
          sortBy,
          sortDir,
        });

        res.json({ scenarios: result.scenarios, total: result.total });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/scenarios/db/find-by-hash — MUST come before GET /api/scenarios/db/:id (Express first-match).
  /**
   * GET /api/scenarios/db/find-by-hash — AUDIT-08 dedup lookup per D-07.
   * Looks up the stored `yamlHash`; returns { scenarioId, name } or 404 NOT_FOUND.
   *
   * F102: this used to page through up to 1,000 org scenarios and compute
   * sha256 over every one of them — up to 1,000 hashes of documents as large as
   * 512 KB, on every request. The hash is now written on the row at create and
   * update time, so the common case is one indexed lookup.
   *
   * The scan survives as a fallback for rows written before the column existed
   * (`yaml_hash IS NULL`), and it back-fills every row it hashes, so the slow
   * path shrinks with each call and disappears once every row has a hash. Both
   * paths use the same `sha256(yamlContent)`, so they cannot disagree about
   * what matches.
   */
  app.get(
    "/api/scenarios/db/find-by-hash",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const hash = typeof req.query.hash === "string" ? req.query.hash.trim() : "";
        if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
          return apiError(res, 400, "INVALID_INPUT", "hash query param required (64-char hex sha256)");
        }

        // Fast path: the hash is stored on the row. Lowercased because the
        // validator above accepts either case but `sha256()` emits lowercase —
        // an upper-case hash used to miss every time.
        const wantedHash = hash.toLowerCase();
        const indexed = await storage.findScenarioByYamlHash(req.user!.orgId, wantedHash);
        if (indexed) {
          return res.json({ scenarioId: indexed.id, name: indexed.name });
        }

        // Fallback: page through scenarios whose hash was never written, hashing
        // and back-filling as we go. Bounded by the same 1,000-scenario cap as
        // before. A row that already has a hash was covered by the fast path, so
        // re-hashing it would be pure waste — skip it.
        let page = 1;
        const limit = 100;
        const maxPages = 10; // safety cap at 1000 scenarios
        let match: { id: string; name: string } | undefined;

        while (page <= maxPages) {
          const result = await storage.listScenarios({ orgId: req.user!.orgId, page, limit });
          for (const s of result.scenarios) {
            if (s.yamlHash) continue;
            const computed = sha256(s.yamlContent);
            await storage.setScenarioYamlHash(s.id, computed);
            if (!match && computed === wantedHash) match = { id: s.id, name: s.name };
          }
          if (match) return res.json({ scenarioId: match.id, name: match.name });
          if (page * limit >= result.total) break;
          page++;
        }

        return apiError(res, 404, "NOT_FOUND", "No matching scenario");
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/scenarios/db/:id — get a single DB scenario
  app.get(
    "/api/scenarios/db/:id",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const scenario = await storage.getScenario(req.params.id);
        if (!scenario || scenario.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Scenario not found");
        }
        res.json(scenario);
      } catch (err) {
        next(err);
      }
    },
  );

  // PUT /api/scenarios/db/:id — update a DB scenario
  app.put(
    "/api/scenarios/db/:id",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { name, description, yamlContent, tags, runDefaults } = req.body as Record<string, unknown>;

        const updates: Partial<{
          name: string;
          description: string;
          yamlContent: string;
          tags: string[];
          isTemplate: boolean;
          runDefaults: Record<string, unknown> | null;
        }> = {};
        if (typeof name === "string") updates.name = name;
        if (typeof description === "string") updates.description = description;
        if (typeof yamlContent === "string") {
          // typeof guard ensures Buffer.byteLength is type-safe (REVIEWS Codex Plan 05 MEDIUM).
          if (Buffer.byteLength(yamlContent, "utf8") > MAX_YAML_BYTES) {
            return apiError(res, 400, "INVALID_INPUT", `yamlContent exceeds maximum size of ${MAX_YAML_BYTES / 1024} KB`);
          }
          updates.yamlContent = yamlContent;
        }
        if (Array.isArray(tags)) updates.tags = tags as string[];
        if (runDefaults !== undefined) {
          if (runDefaults === null) {
            updates.runDefaults = null;
          } else {
            const parsed = runDefaultsSchema.safeParse(runDefaults);
            if (!parsed.success) {
              return apiError(res, 400, "INVALID_INPUT", "runDefaults validation failed", parsed.error.flatten());
            }
            updates.runDefaults = parsed.data as Record<string, unknown>;
          }
        }

        const existing = await storage.getScenario(req.params.id);
        if (!existing || existing.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Scenario not found");
        }
        const updated = await storage.updateScenario(req.params.id, updates);
        if (!updated) {
          return apiError(res, 404, "NOT_FOUND", "Scenario not found");
        }
        res.json(updated);
      } catch (err) {
        next(err);
      }
    },
  );

  // DELETE /api/scenarios/db/:id — delete a DB scenario
  app.delete(
    "/api/scenarios/db/:id",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const scenario = await storage.getScenario(req.params.id);
        if (!scenario || scenario.orgId !== req.user!.orgId) {
          return apiError(res, 404, "NOT_FOUND", "Scenario not found");
        }
        const deleted = await storage.deleteScenario(req.params.id);
        if (!deleted) {
          return apiError(res, 404, "NOT_FOUND", "Scenario not found");
        }
        res.status(204).send();
      } catch (err: unknown) {
        // Postgres FK violation (23503) or MemStorage equivalent — scenario has runs.
        // drizzle-orm wraps the real pg error in a DrizzleQueryError, which has no
        // .code of its own — the 23503 lives at err.cause.code (same unwrap as
        // index.ts:166), so check both the error itself and its cause.
        const cause = err instanceof Error ? (err.cause ?? err) : err;
        const code = (err as Record<string, unknown>)?.code;
        const causeCode = (cause as Record<string, unknown>)?.code;
        if (code === "23503" || code === "SCENARIO_HAS_RUNS" || causeCode === "23503") {
          return apiError(res, 409, "SCENARIO_HAS_RUNS", "Cannot delete scenario: it has associated runs. Delete the runs first.");
        }
        next(err);
      }
    },
  );

  // POST /api/preview — physics preview for a scenario + EV model config
  app.post(
    "/api/preview",
    // requireAuth BEFORE previewRateLimiter, matching /api/runs at :579 —
    // 401s must not consume a legitimate user's quota.
    requireAuth,
    previewRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { scenario, evModelConfig } = req.body as Record<string, unknown>;

        if (!scenario) {
          return apiError(res, 400, "INVALID_INPUT", "scenario is required");
        }

        let points;
        try {
          points = runPreview(scenario, evModelConfig ?? {});
        } catch (previewErr) {
          const message = previewErr instanceof Error ? previewErr.message : "Preview failed";
          return apiError(res, 400, "PREVIEW_ERROR", message);
        }

        res.json({ points });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/partner-csms-credentials/status?identities=A,B,C — which identities
  // have a stored partner CSMS secret. Booleans only, never the secret.
  app.get(
    "/api/partner-csms-credentials/status",
    requireAuth,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const idsParam = (req.query.identities as string | undefined)?.trim();
        if (!idsParam) {
          return apiError(res, 400, "INVALID_INPUT", "identities query param is required");
        }

        const identities = [
          ...new Set(idsParam.split(",").map((s) => s.trim()).filter(Boolean)),
        ];
        if (identities.length > 500) {
          return apiError(res, 400, "TOO_MANY_IDENTITIES", "Status supports up to 500 identities");
        }

        res.json({ configured: getConfiguredStatus(identities) });
      } catch (err) {
        next(err);
      }
    },
  );

  // PUT /api/partner-csms-credentials/:identity — save the secret for one charge box identity.
  app.put(
    "/api/partner-csms-credentials/:identity",
    requireAuth,
    partnerCsmsCredentialRateLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const { identity } = req.params;
        if (!isValidChargeBoxIdentity(identity)) {
          return apiError(res, 400, "INVALID_INPUT", "Invalid charge box identity");
        }

        const { secret, overwrite } = req.body as Record<string, unknown>;
        const trimmed = typeof secret === "string" ? secret.trim() : "";
        if (trimmed.length === 0) {
          return apiError(res, 400, "INVALID_INPUT", "secret must be a non-empty string");
        }

        // The store has no per-vendor namespace (see partner_csms_credentials.ts) — a
        // scenario for a different CSMS that happens to reuse this identity
        // would share the same entry. Require an explicit overwrite rather than
        // silently clobbering whatever is already there.
        if (hasConfiguredCredential(identity) && overwrite !== true) {
          return apiError(
            res,
            409,
            "CONFIRMATION_REQUIRED",
            "A password is already saved for this identity — it may belong to a different " +
              "scenario or CSMS. Pass overwrite: true to replace it.",
          );
        }

        setCredential(identity, trimmed);
        res.json({ identity, configured: true });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/runs/:id/ai-summary — compute (or return cached) RunAiSummary for AI Analysis tab
  app.get(
    "/api/runs/:id/ai-summary",
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        if (run.status !== "completed" && run.status !== "failed") {
          return apiError(res, 409, "RUN_IN_PROGRESS", "AI summary only available for completed or failed runs");
        }

        // Cache check FIRST — return immediately if valid, before any telemetry I/O
        // `cap_provenance` (F138) is part of the freshness check: a summary cached before F138
        // carries cap numbers with no statement of whether the cap was ever dispatched, so it
        // must be recomputed rather than served.
        const cached = getCachedSummary(req.params.id);
        if (isCachedSummaryFresh(cached)) return res.json(cached);

        if (!run.telemetryPath || !existsSync(run.telemetryPath)) {
          return apiError(res, 404, "NO_TELEMETRY", "No telemetry data for this run");
        }

        // Load scenario description, grid cap, and timeline from resolved_scenario.json
        const scenarioMeta: {
          name: string;
          description: string | null;
          cap_kw: number | null;
          timeline: import("./aiAnalysis.js").ScenarioTimeline | null;
          site_limit_injection_status?: "applied" | "failed" | "not_attempted" | null;
        } = {
          name: run.scenarioName,
          description: null,
          cap_kw: null,
          timeline: null,
          // F138: null = unknown. Overwritten below only if run_manifest.json records an
          // outcome. Never default this to "applied".
          site_limit_injection_status: null,
        };

        // F138: read the recorded injection outcome so the summary can say whether the cap it
        // reports was actually dispatched to Opti-VGI. Absent on runs predating the field.
        const manifestPath = join(process.cwd(), "runs", req.params.id, "run_manifest.json");
        if (existsSync(manifestPath)) {
          try {
            const mf = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
            const status = (mf["site_limit_injection"] as Record<string, unknown> | null | undefined)?.["status"];
            if (status === "applied" || status === "failed" || status === "not_attempted") {
              scenarioMeta.site_limit_injection_status = status;
            }
          } catch { /* unreadable manifest stays unknown */ }
        }
        const resolvedPath = join(process.cwd(), "runs", req.params.id, "resolved_scenario.json");
        if (existsSync(resolvedPath)) {
          try {
            const rs = JSON.parse(readFileSync(resolvedPath, "utf-8")) as Record<string, unknown>;
            scenarioMeta.name = (rs["name"] as string) ?? run.scenarioName;
            const desc = (rs["description"] as string) ?? null;
            scenarioMeta.description = desc;

            // Parse cap_kw from description prose (e.g. "2,520 kW site cap" or "Site cap: 2,520 kW")
            if (desc) {
              const capMatch = desc.match(/([0-9,]+)\s*kW\s*(?:site\s+)?cap|(?:site\s+)?cap[:\s]+([0-9,]+)\s*kW/i);
              if (capMatch) {
                const raw = (capMatch[1] ?? capMatch[2]).replace(/,/g, "");
                const parsed = parseFloat(raw);
                if (!isNaN(parsed) && parsed > 0) scenarioMeta.cap_kw = parsed;
              }
            }

            // Extract scenario timeline from generators + adapter options
            // Read site_limit_schedule from resolved scenario (Phase 31 dynamic caps)
            const rawSiteLimitSchedule = rs["site_limit_schedule"];
            const siteLimitSchedule: Array<{ offset_s: number; kw: number }> | null =
              Array.isArray(rawSiteLimitSchedule)
                ? (rawSiteLimitSchedule as Array<{ offset_s: number; kw: number }>).filter(
                    (s): s is { offset_s: number; kw: number } =>
                      typeof s.offset_s === "number" && typeof s.kw === "number",
                  )
                : null;

            // Derive static cap from dynamic schedule when no prose cap found:
            // use the minimum (most restrictive) step as the representative cap.
            if (scenarioMeta.cap_kw === null && siteLimitSchedule && siteLimitSchedule.length > 0) {
              scenarioMeta.cap_kw = Math.min(...siteLimitSchedule.map((s) => s.kw));
            }

            const tl: import("./aiAnalysis.js").ScenarioTimeline = {
              enroll_window_s: null,
              start_window_s: null,
              stop_window_s: null,
              vcn_count: (rs["vcn_cohort"] as Record<string, unknown> | undefined)?.count as number ?? null,
              peak_uncurtailed_kw: null,
              oversubscription: null,
              meter_values_interval_s: null,
              site_limit_schedule: siteLimitSchedule && siteLimitSchedule.length > 0 ? siteLimitSchedule : null,
            };

            const generators = (rs["generators"] as Array<Record<string, unknown>> | undefined) ?? [];
            for (const gen of generators) {
              if (gen["type"] === "staggered_enroll_all" && Array.isArray(gen["enroll_window_ms"])) {
                tl.enroll_window_s = (gen["enroll_window_ms"] as number[]).map((ms) => ms / 1000) as [number, number];
              }
              if (gen["type"] === "staggered_control_sessions") {
                if (Array.isArray(gen["start_window_ms"])) {
                  tl.start_window_s = (gen["start_window_ms"] as number[]).map((ms) => ms / 1000) as [number, number];
                }
                if (Array.isArray(gen["stop_window_ms"])) {
                  tl.stop_window_s = (gen["stop_window_ms"] as number[]).map((ms) => ms / 1000) as [number, number];
                }
              }
            }

            const adapterOpts = ((rs["adapter"] as Record<string, unknown> | undefined)?.["options"]) as Record<string, unknown> | undefined;
            if (typeof adapterOpts?.["meter_values_interval_s"] === "number") {
              tl.meter_values_interval_s = adapterOpts["meter_values_interval_s"] as number;
            }

            // Compute oversubscription if we have cap + peak uncurtailed
            if (scenarioMeta.cap_kw !== null) {
              // Attempt to parse peak uncurtailed demand from description
              const peakMatch = desc?.match(/(\d[\d,]*)\s*kW(?:\s+peak(?:\s+fleet(?:\s+demand)?)?|\s+(?:fleet\s+)?demand)/i)
                ?? desc?.match(/peaks?\s+at\s+~?([\d,]+)\s*kW/i);
              if (peakMatch) {
                const peak = parseFloat(peakMatch[1].replace(/,/g, ""));
                if (!isNaN(peak) && peak > 0) {
                  tl.peak_uncurtailed_kw = peak;
                  tl.oversubscription = Math.round((peak / scenarioMeta.cap_kw) * 100) / 100;
                }
              }
            }

            scenarioMeta.timeline = tl;
          } catch { /**/ }
        }

        let telemetrySize = 0;
        try { telemetrySize = statSync(run.telemetryPath!).size; } catch { /* size stays 0 */ }
        const timeoutMs = selectTelemetryTimeout(telemetrySize);

        // Run the heavy scan in a worker thread so the main event loop stays responsive
        const { Worker } = await import("worker_threads");
        const { fileURLToPath } = await import("url");
        // F145: from source this is the tsx shim next to this file; from a build it is the
        // standalone worker bundle next to dist/index.js. The old hard-coded shim path did
        // not exist in dist/ at all, so this route always threw in production.
        const workerPath = fileURLToPath(new URL(aiWorkerEntry(IS_BUNDLED), import.meta.url));

        const summary = await new Promise<import("./aiAnalysis.js").RunAiSummary>((resolve, reject) => {
          const worker = new Worker(workerPath, {
            workerData: { runId: req.params.id, telemetryPath: run.telemetryPath!, scenarioMeta },
          });
          const timer = setTimeout(() => {
            void worker.terminate();
            reject(new Error("TELEMETRY_TIMEOUT"));
          }, timeoutMs);
          const onReqClose = () => { clearTimeout(timer); void worker.terminate(); };
          req.on("close", onReqClose);
          worker.on("message", (msg: { ok: boolean; summary?: import("./aiAnalysis.js").RunAiSummary; error?: string }) => {
            clearTimeout(timer);
            req.removeListener("close", onReqClose);
            if (msg.ok && msg.summary) resolve(msg.summary);
            else reject(new Error(msg.error ?? "Worker failed"));
          });
          worker.on("error", (err) => { clearTimeout(timer); req.removeListener("close", onReqClose); reject(err); });
        }).catch((err: unknown) => {
          if (err instanceof Error && err.message === "TELEMETRY_TIMEOUT") {
            apiError(res, 503, "TELEMETRY_TIMEOUT", "AI summary computation exceeded time budget");
            return null;
          }
          throw err;
        });

        if (!summary) return;
        cacheSummary(req.params.id, summary);
        if (res.writableEnded || req.destroyed) return;
        res.json(summary);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/runs/:id/ai-chat — stream Claude response via Argo gateway (SSE)
  app.post(
    "/api/runs/:id/ai-chat",
    // requireAuth BEFORE aiChatRateLimiter, matching /api/runs and /api/preview —
    // 401s must not consume a legitimate user's quota (WR-03).
    requireAuth,
    aiChatRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const run = await storage.getRun(req.params.id);
        if (!run || run.orgId !== req.user!.orgId) return apiError(res, 404, "NOT_FOUND", "Run not found");

        const { messages } = req.body as {
          messages: Array<{ role: "user" | "assistant"; content: string }>;
        };

        if (!Array.isArray(messages) || messages.length === 0) {
          return apiError(res, 400, "INVALID_INPUT", "messages must be a non-empty array");
        }

        // CR-01: the system prompt must never be built from a client-supplied summary — a
        // forged `cap_provenance.verified: true` would let the model claim site-limit
        // compliance that was never dispatched. Re-derive the summary server-side the same
        // way GET /ai-summary does; the client's own copy is never read here, not even as a
        // fallback.
        const cached = getCachedSummary(req.params.id);
        if (!isCachedSummaryFresh(cached)) {
          return apiError(res, 409, "SUMMARY_NOT_READY", "Fetch GET /api/runs/:id/ai-summary first");
        }
        const summary = cached;

        const { default: Anthropic } = await import("@anthropic-ai/sdk");
        const client = new Anthropic({
          // No baseURL default. This used to fall back to an ANL-internal
          // gateway, which published an internal hostname and gave every
          // outside user a default they cannot reach. Omitting the option
          // lets the SDK use the public Anthropic API; set
          // ANTHROPIC_BASE_URL to point at a gateway instead.
          ...(process.env.ANTHROPIC_BASE_URL ? { baseURL: process.env.ANTHROPIC_BASE_URL } : {}),
          apiKey: process.env.ANTHROPIC_API_KEY || (() => { throw new Error("ANTHROPIC_API_KEY is required"); })(),
        });

        const systemPrompt = buildSystemPrompt(summary);

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();

        const stream = client.messages.stream({
          model: "claude-sonnet-4-5-20251022",
          max_tokens: 2048,
          system: systemPrompt,
          messages,
        });

        // Track actual client disconnect via 'close' event, not req.destroyed
        // (req.destroyed is set true by express.json() body parser after reading the body,
        //  even though the TCP connection is still open for the SSE response)
        let clientClosed = false;
        const onClose = () => { clientClosed = true; stream.abort(); };
        req.on("close", onClose);

        try {
          for await (const chunk of stream) {
            if (clientClosed) break;
            if (
              chunk.type === "content_block_delta" &&
              chunk.delta.type === "text_delta"
            ) {
              res.write(`data: ${JSON.stringify({ text: (chunk as any).delta.text })}\n\n`);
            }
          }
          if (!clientClosed) {
            res.write("data: [DONE]\n\n");
          }
        } finally {
          req.removeListener("close", onClose);
          res.end();
        }
      } catch (err) {
        console.error("[ai-chat] stream error:", err);
        if (!res.headersSent) {
          next(err);
        } else {
          try { res.write(`data: ${JSON.stringify({ error: "Stream error" })}\n\n`); res.end(); } catch { /**/ }
        }
      }
    },
  );

  // Apply requireAuth to all remaining /api routes except auth routes
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    // Skip auth check for auth routes (already handled above)
    if (req.path.startsWith("/auth/")) {
      return next();
    }
    return requireAuth(req, res, next);
  });

  return httpServer;
}
