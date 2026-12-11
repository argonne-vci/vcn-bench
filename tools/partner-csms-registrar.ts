// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 43 Plan 04 — partner CSMS registrar: argument, environment and pool contract.
//
// Registers, verifies and archives a fixed pool of pre-registered charge box
// identities in the partner CSMS, capturing the password each one returns so the OCPP
// adapter can present HTTP Basic auth on the WebSocket upgrade.
//
// ⚠ EVERY WRITE THIS TOOL MAKES LANDS IN A PARTNER'S PRODUCTION DATABASE.
// There is no sandbox tenant. A stale organization identifier or a silently
// empty pool costs a partner cleanup work, not just a red test. That is why
// this file fails closed on every ambiguous input before any network call.
//
// This file currently implements the OFFLINE half of the contract only:
// argument parsing, environment resolution, pool generation and atomic writes.
// Reconciliation against the partner CSMS's live charger list and registration itself are
// plan 43-06; teardown is plan 43-07. The `--teardown` and `--confirm` flags are
// parsed here so the contract is stable, but they do nothing yet.
//
// Idempotency contract (D-09, implemented in plan 43-06): idempotency means
// reconciling against `GET /chargers/` — NOT trusting a local pool file. A
// half-finished first run, or a pool file lost on another machine, must never
// cause a re-registration that mints duplicate chargers in the partner's
// production database.
//
// Exit codes (ported verbatim in meaning from tools/internal/optivgi-register-vcns.sh:25-29,
// which VOLT-03 requires this tool to keep):
//   0 = success (all steps passed)
//   1 = bad args / input validation failure / general failure
//   2 = post-registration verification failed
//   3 = idempotency check failed
//
// Security mitigations (43-04-PLAN.md threat register):
//   - T-43-TAMPER-06: the resolved organization and project identifiers are
//     echoed to stderr before any other work, and resolution fails naming EVERY
//     missing variable, so a stale value cannot silently retarget a write.
//   - T-43-DISC-09: charge box identities are DERIVED at run time from a prefix
//     and an index. No identity and no real prefix is a literal in this file.
//   - T-43-DISC-10: the credential store is written with mode 0600.
//   - T-43-INTEG-01: all writes are temp-file + same-directory rename, so a
//     crash mid-write cannot leave a half-written file a later run trusts.
//   - T-43-BLAST-01: a pool shorter than requested throws; it is never topped up.
//
// Decision provenance: D-01, D-06, D-10 and D-12 were PROPOSED by a Chief of
// Staff agent and RATIFIED by the human operator on 2026-09-23. The charge box
// naming scheme (prefix + zero-padded index, pool size 50, prefix supplied by
// PARTNER_CSMS_CBID_PREFIX) was proposed as a plan checkpoint and ratified by the
// human operator on the same date.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { stringify as stringifyYaml } from "yaml";

// ── Exit codes ────────────────────────────────────────────────────────────────

export const EXIT_SUCCESS = 0;
export const EXIT_BAD_ARGS = 1;
export const EXIT_VERIFY_FAILED = 2;
export const EXIT_IDEMPOTENCY_FAILED = 3;

/**
 * An error that carries the process exit code the CLI should terminate with.
 * Thrown rather than exiting directly so every check is unit-testable without
 * spawning a process.
 */
export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = EXIT_BAD_ARGS) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

// ── Environment contract ──────────────────────────────────────────────────────

/**
 * The variables the registrar refuses to run without, in the FIXED order they
 * are reported when missing. The order is part of the contract: an operator
 * fixing several variables should see a message that is diff-stable across runs.
 *
 * `PARTNER_CSMS_CREDENTIALS_FILE` and `PARTNER_CSMS_POOL_FILE` are deliberately absent —
 * D-01 makes both optional overrides of a documented default path.
 */
export const REQUIRED_ENV_VARS = [
  "PARTNER_CSMS_ORG_ID",
  "PARTNER_CSMS_PROJECT_ID",
  "PARTNER_CSMS_ORG_CODE",
  "PARTNER_CSMS_CBID_PREFIX",
] as const;

export type RequiredEnvVar = (typeof REQUIRED_ENV_VARS)[number];

/**
 * The API base URL is NOT in `REQUIRED_ENV_VARS` because `--help`, and every
 * offline branch, must work without it. It is required the moment a network
 * call is about to happen, and `requireApiBaseUrl` is the single gate.
 *
 * ⚠ DO NOT "helpfully" inline a default here. A vendor hostname in this file
 * would be a tracked-file disclosure (SEC-08), and plan 43-02's denylist would
 * fail the suite on it. The base URL is configuration, always.
 */
export const API_BASE_URL_ENV = "PARTNER_CSMS_API_BASE_URL";

/**
 * Found live 2026-10-02: the partner CSMS's device-management endpoints
 * (`/chargers/...`) now require `x-api-key` in addition to the tenant
 * headers. `vendor/private/PARTNER_CSMS_API.md`'s Authentication section (read
 * 2026-09-23) documented these endpoints as org+project headers only — that was
 * wrong, or went stale; confirmed empirically via a live `curl` against
 * `/organizations/{id}/org-code` that 401s without `x-api-key` and succeeds
 * with it. Same offline/online split as `API_BASE_URL_ENV`: not required for
 * `--help` or `--emit-scenarios`, required the moment a network call happens.
 */
export const API_KEY_ENV = "PARTNER_CSMS_API_KEY";

export const DEFAULT_POOL_FILE = "vendor/private/partner-csms-pool.json";
export const DEFAULT_CREDENTIALS_FILE = "vendor/private/csms-credentials.json";
export const DEFAULT_SCENARIOS_DIR = "vendor/private/partner-csms-scenarios";

/** The pinned pool size. VOLT-03 and D-12: 6-VCN and 50-VCN scenarios share it. */
export const DEFAULT_POOL_SIZE = 50;

export interface ResolvedConfig {
  orgId: string;
  projectId: string;
  orgCode: string;
  cbidPrefix: string;
  /** `null` until configured — every network path refuses to run without it. */
  apiBaseUrl: string | null;
  /** `null` until configured — every network path refuses to run without it. */
  apiKey: string | null;
  /** `null` until configured — scenario emission refuses to run without it. */
  ocppUrl: string | null;
  poolFile: string;
  credentialsFile: string;
  scenariosDir: string;
  poolSize: number;
  /**
   * `--limit <n>`, D-01a: a per-invocation brake that registers only the first
   * `n` identities of the LOADED pool. `null` means unlimited — the whole pool
   * is reconciled, byte-identical to pre-`--limit` behaviour. Flag only, no
   * environment-variable fallback: this is a safety brake for one run, not
   * configuration, and an env var that silently limits a production
   * registration would be a footgun.
   */
  limit: number | null;
  dryRun: boolean;
  verifyOnly: boolean;
  teardown: boolean;
  confirm: boolean;
  emitScenarios: boolean;
  help: boolean;
}

/** Flags that take a following value. */
const VALUE_FLAGS = new Set([
  "--org-id",
  "--project-id",
  "--org-code",
  "--cbid-prefix",
  "--api-base-url",
  "--api-key",
  "--ocpp-url",
  "--pool-file",
  "--credentials-file",
  "--scenarios-dir",
  "--limit",
]);

/** Flags that are standalone switches. */
const BOOLEAN_FLAGS = new Set([
  "--dry-run",
  "--verify-only",
  "--teardown",
  "--confirm",
  "--emit-scenarios",
  "--help",
]);

interface ParsedArgs {
  values: Map<string, string>;
  flags: Set<string>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }

    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CliError(`ERROR: ${arg} requires a value`);
      }
      values.set(arg, value);
      i++;
      continue;
    }

    throw new CliError(
      `ERROR: unknown option: ${arg}\n${usage()}`,
    );
  }

  return { values, flags };
}

/**
 * A value counts as present only when it is a string whose `.trim()` is
 * non-empty. An exported-but-blank variable is a MISSING variable, not a valid
 * empty one — `export PARTNER_CSMS_ORG_ID=` must not silently target an empty org.
 */
function present(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Parse `--limit`'s value strictly. Only a bare, positive-integer string is
 * accepted — `Number.parseInt` alone would truncate `2.5` to `2` and coerce
 * `abc` to `NaN` (which a loose `>= 1` check might not catch consistently), so
 * the shape is checked with a regex FIRST. Returns `null` when the flag was
 * not supplied.
 */
function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null;

  if (!/^\d+$/.test(raw)) {
    throw new CliError(
      `ERROR: --limit must be a positive integer, got: "${raw}". ` +
        "A non-integer or negative --limit cannot safely select a pool prefix.",
    );
  }

  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1) {
    throw new CliError(
      `ERROR: --limit must be at least 1, got: ${parsed}. ` +
        "A --limit of 0 would register no chargers and silently report success.",
    );
  }

  return parsed;
}

/**
 * Resolve the registrar's configuration from an environment object and an argv
 * array. Pure: it reads no globals, touches no filesystem, and opens no socket,
 * so every branch is unit-testable without spawning a process or having a `.env`.
 *
 * Precedence is FLAG over ENVIRONMENT VARIABLE, evaluated per-field, so the
 * result never depends on the order the two were supplied in.
 *
 * Order of checks matters and is part of the contract:
 *   1. parse argv (rejects an unknown flag, or a value flag with no value)
 *   2. `--help` short-circuits — it must work with no environment at all
 *   3. `--dry-run` / `--verify-only` mutual exclusion, mirroring
 *      tools/internal/optivgi-register-vcns.sh:96-101, BEFORE any other work
 *   4. required variables, reporting ALL of them together
 */
export function resolveConfig(
  env: Record<string, string | undefined>,
  argv: readonly string[],
): ResolvedConfig {
  const { values, flags } = parseArgs(argv);

  const help = flags.has("--help");
  const dryRun = flags.has("--dry-run");
  const verifyOnly = flags.has("--verify-only");

  // Mirrors the bash precedent's check, and runs before the environment is
  // touched so a conflicting pair of flags is reported as such rather than
  // hidden behind a missing-variable error.
  if (dryRun && verifyOnly) {
    throw new CliError("ERROR: --dry-run and --verify-only are mutually exclusive");
  }

  const teardown = flags.has("--teardown");
  const emitScenarios = flags.has("--emit-scenarios");
  const limit = parseLimit(values.get("--limit"));

  // --limit is a per-invocation safety brake, not a mode, and it does not
  // compose with the two paths that must always see the FULL pinned pool.
  // Checked here, before the environment is touched, so a conflicting pair of
  // flags is reported as such rather than hidden behind a missing-variable
  // error — mirroring the --dry-run / --verify-only check above.
  if (limit !== null && teardown) {
    throw new CliError(
      "ERROR: --limit and --teardown are mutually exclusive. Teardown is pool-only-strict by an " +
        "operator-ratified Phase 43 decision, and a partial teardown would be a different, " +
        "riskier operation than that contract describes.",
    );
  }
  if (limit !== null && emitScenarios) {
    throw new CliError(
      "ERROR: --limit and --emit-scenarios are mutually exclusive. Scenario emission must " +
        "always see the full pinned pool, or the 50-VCN scenario would silently shrink.",
    );
  }

  const flagFor: Record<RequiredEnvVar, string> = {
    PARTNER_CSMS_ORG_ID: "--org-id",
    PARTNER_CSMS_PROJECT_ID: "--project-id",
    PARTNER_CSMS_ORG_CODE: "--org-code",
    PARTNER_CSMS_CBID_PREFIX: "--cbid-prefix",
  };

  const resolved = {} as Record<RequiredEnvVar, string>;
  const missing: string[] = [];

  // Collect ALL missing variables rather than failing on the first: an operator
  // fixing four variables one round-trip at a time is the avoidable cost here.
  for (const name of REQUIRED_ENV_VARS) {
    const value = present(values.get(flagFor[name])) ?? present(env[name]);
    if (value === null) {
      missing.push(`  ${name}  (or ${flagFor[name]})`);
      continue;
    }
    resolved[name] = value;
  }

  if (!help && missing.length > 0) {
    throw new CliError(
      `ERROR: missing required configuration:\n${missing.join("\n")}\n\n` +
        "Set them in the environment, or pass the matching flag. " +
        "A variable set to an empty or whitespace-only string counts as missing.\n" +
        "See .env.example for the PARTNER_CSMS_* block.",
    );
  }

  return {
    orgId: resolved.PARTNER_CSMS_ORG_ID ?? "",
    projectId: resolved.PARTNER_CSMS_PROJECT_ID ?? "",
    orgCode: resolved.PARTNER_CSMS_ORG_CODE ?? "",
    cbidPrefix: resolved.PARTNER_CSMS_CBID_PREFIX ?? "",
    apiBaseUrl:
      present(values.get("--api-base-url")) ?? present(env[API_BASE_URL_ENV]) ?? null,
    apiKey: present(values.get("--api-key")) ?? present(env[API_KEY_ENV]) ?? null,
    ocppUrl: present(values.get("--ocpp-url")) ?? present(env[OCPP_URL_ENV]) ?? null,
    poolFile:
      present(values.get("--pool-file")) ??
      present(env.PARTNER_CSMS_POOL_FILE) ??
      DEFAULT_POOL_FILE,
    credentialsFile:
      present(values.get("--credentials-file")) ??
      present(env.PARTNER_CSMS_CREDENTIALS_FILE) ??
      DEFAULT_CREDENTIALS_FILE,
    scenariosDir:
      present(values.get("--scenarios-dir")) ??
      present(env.PARTNER_CSMS_SCENARIOS_DIR) ??
      DEFAULT_SCENARIOS_DIR,
    poolSize: DEFAULT_POOL_SIZE,
    limit,
    dryRun,
    verifyOnly,
    teardown,
    confirm: flags.has("--confirm"),
    emitScenarios,
    help,
  };
}

// ── Pool generation ───────────────────────────────────────────────────────────

/** Width of the zero-padded index suffix, matching the shipped adapter convention. */
const INDEX_PAD_WIDTH = 3;

/**
 * Generate the pinned charge box identity pool.
 *
 * The naming rule — proposed as a plan checkpoint and ratified by the human
 * operator on 2026-09-23 — is the resolved prefix, an underscore, and the
 * 1-based index zero-padded to three digits. It deliberately matches the shape
 * `OcppMessaging.getChargeBoxIdentity` already produces from `cbid_prefix`
 * (adapters/ocpp16j/ocpp_messaging.ts:219), so a partner sees the same naming
 * convention the rest of the platform uses.
 *
 * Identities are DERIVED here, never stored as literals: by SEC-08 a real
 * identity in a tracked file is a disclosure, and this file is tracked.
 *
 * Deterministic — two calls with the same arguments return deep-equal arrays,
 * and the first N of a larger pool are exactly the pool of size N, which is
 * what lets D-12's 6-VCN scenario draw from the same 50-identity pool without
 * registering an extra charger.
 */
export function generatePool(prefix: string, size: number): string[] {
  const cleanPrefix = present(prefix);
  if (cleanPrefix === null) {
    throw new CliError(
      "ERROR: cannot generate a charge box identity pool with an empty prefix. " +
        "Set PARTNER_CSMS_CBID_PREFIX (or pass --cbid-prefix).",
    );
  }

  if (!Number.isInteger(size)) {
    throw new CliError(`ERROR: pool size must be an integer, got: ${size}`);
  }
  if (size < 1) {
    throw new CliError(
      `ERROR: pool size must be at least 1, got: ${size}. ` +
        "An empty pool would register no chargers and silently report success.",
    );
  }

  const pool: string[] = [];
  for (let i = 1; i <= size; i++) {
    pool.push(`${cleanPrefix}_${String(i).padStart(INDEX_PAD_WIDTH, "0")}`);
  }
  return pool;
}

/** Validate the on-disk shape of a pool file, throwing with the path named. */
function parsePoolFile(path: string, raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliError(
      `ERROR: pool file ${path} is not valid JSON: ${(err as Error).message}`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new CliError(
      `ERROR: pool file ${path} must contain a JSON array of charge box identities, got ${typeof parsed}`,
    );
  }

  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new CliError(
        `ERROR: pool file ${path} contains a non-string or empty identity: ${JSON.stringify(entry)}`,
      );
    }
  }

  const pool = parsed as string[];
  if (new Set(pool).size !== pool.length) {
    throw new CliError(
      `ERROR: pool file ${path} contains duplicate charge box identities. ` +
        "Two VCNs sharing an identity would collide on the CSMS.",
    );
  }

  return pool;
}

/**
 * Read a pool file exactly as it stands, with NO expected-size check.
 *
 * Teardown uses this rather than `loadOrGeneratePool` on purpose. The ratified
 * `pool-only-strict` contract says the target set is "the identities in the
 * pool file" — however many that is. Applying the registrar's expected-size
 * check here would make a pool of any other size impossible to tear down,
 * which is the opposite of the safety property the check exists for: refusing
 * to EXTEND a short pool protects against minting duplicates, and nothing about
 * that argument applies to removing what is already there.
 */
export function readPoolFile(path: string): string[] {
  return parsePoolFile(path, readFileSync(path, "utf8"));
}

/**
 * Return the pinned pool, generating and persisting it on first use.
 *
 * A pool file SHORTER than the requested size is a hard error naming both
 * numbers, never a top-up. A partially-registered pool being silently extended
 * is how duplicate chargers get minted in a partner's production database
 * (T-43-BLAST-01) — the operator must reconcile deliberately instead.
 */
export function loadOrGeneratePool(
  path: string,
  prefix: string,
  size: number,
  opts: { persist?: boolean } = {},
): string[] {
  if (existsSync(path)) {
    const pool = parsePoolFile(path, readFileSync(path, "utf8"));

    if (pool.length < size) {
      throw new CliError(
        `ERROR: pool file ${path} holds ${pool.length} identities but ${size} were requested. ` +
          `Refusing to extend a partially-registered pool from ${pool.length} to ${size} — ` +
          "that is how duplicate chargers get minted in a partner's production database. " +
          "Reconcile against the live charger list, or move the pool file aside deliberately.",
      );
    }

    return pool;
  }

  const pool = generatePool(prefix, size);
  // `persist: false` is how --dry-run keeps its promise to write NOTHING —
  // not the credential store, and not the pool file either.
  if (opts.persist !== false) {
    atomicWrite(path, (tmpPath) => writeFileSync(tmpPath, `${JSON.stringify(pool, null, 2)}\n`));
  }
  return pool;
}

/**
 * Read the per-VCN credential store, or `null` when it does not exist.
 *
 * Absent and malformed are different answers: absent is a legitimate state
 * before the first run, while a corrupt store is an input error the operator
 * must look at rather than something to silently overwrite.
 */
export function loadCredentialStore(path: string): Record<string, string> | null {
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(
      `ERROR: credential store ${path} is not valid JSON: ${(err as Error).message}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      `ERROR: credential store ${path} must hold a JSON object keyed by charge box identity.`,
    );
  }

  for (const [identity, secret] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof secret !== "string" || secret === "") {
      throw new CliError(
        `ERROR: credential store ${path} holds a missing or non-string secret for ${identity}.`,
      );
    }
  }

  return parsed as Record<string, string>;
}

/**
 * Merge newly captured secrets over whatever the store already holds and write
 * the whole map atomically.
 *
 * Merging, not replacing: a run that resumes after an abort captures only the
 * remainder, and clobbering the store with just those would strand the secrets
 * of the chargers the earlier run really created.
 */
export function persistSecrets(path: string, secrets: Record<string, string>): void {
  if (Object.keys(secrets).length === 0) return;
  const existing = loadCredentialStore(path) ?? {};
  writeCredentialStore(path, { ...existing, ...secrets });
}

// ── Atomic writes ─────────────────────────────────────────────────────────────

/**
 * Write to `dest` atomically: stage into a temp file in the SAME directory,
 * then `renameSync` into place. Ported from the bash precedent's
 * `mktemp` + trap + `mv` (tools/internal/optivgi-register-vcns.sh:359-386).
 *
 * The temp file must be a sibling: a rename ACROSS filesystems is not atomic,
 * so staging in `/tmp` and renaming into `vendor/private/` would reintroduce
 * exactly the half-written-file failure this exists to prevent.
 *
 * Exported for reuse by plans 43-06 and 43-07.
 *
 * @param mode Optional permission bits, applied to the temp file BEFORE the
 *             rename so the destination is never briefly world-readable.
 */
export function atomicWrite(
  dest: string,
  write: (tmpPath: string) => void,
  opts: { mode?: number } = {},
): void {
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true });

  const tmpPath = join(dir, `.tmp-${basename(dest)}-${process.pid}-${randomBytes(6).toString("hex")}`);

  try {
    write(tmpPath);
    if (opts.mode !== undefined) chmodSync(tmpPath, opts.mode);
    renameSync(tmpPath, dest);
  } finally {
    // A successful rename leaves nothing here; a failure must not leave a
    // half-written sibling that a later glob or a later run could pick up.
    rmSync(tmpPath, { force: true });
  }
}

/** Convenience wrapper: atomically write a UTF-8 string. */
export function atomicWriteFile(dest: string, contents: string, opts: { mode?: number } = {}): void {
  atomicWrite(dest, (tmpPath) => writeFileSync(tmpPath, contents), opts);
}

/**
 * Write the per-VCN credential store (D-01): a flat
 * `{ "<charge_box_id>": "<password>" }` map, atomically, with mode 0600.
 *
 * The mode is new here, not copied — the bash precedent does not chmod its
 * `.env`. This file holds every password the partner CSMS generated for our pool, so a
 * world-readable copy on a shared machine is a real disclosure (T-43-DISC-10).
 */
export function writeCredentialStore(dest: string, credentials: Record<string, string>): void {
  atomicWriteFile(dest, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
}

// ── REST client (plan 43-06 Task 1) ──────────────────────────────────────────
//
// Every response is validated in the `validateSiteLimitSchedule` house style
// (server/bridge.ts): throw on the FIRST structural problem, name the operation
// and the bad field, never fall through to a permissive default. An
// unparseable or unexpected response is NEVER read as "no chargers exist" —
// that misreading is exactly how 50 duplicate chargers get minted in a
// partner's production database.
//
// No retry path exists anywhere in this section. 43-RESEARCH.md Open Question 3
// records that no rate limit is documented for the vendor's production
// endpoint; a silent retry on a WRITE is how duplicates get minted, so any
// non-2xx is a hard stop the operator must look at.
//
// Nothing here logs a secret, a full response body, or a resolved URL.

/**
 * The subset of `fetch` this tool uses. Injected everywhere so no test can
 * reach the network, and so the caller — not this module — decides what a
 * request actually does.
 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<Response>;

/** Collection path, appended to the configured base URL. A path, never a host. */
export const CHARGERS_PATH = "/csms/v2/chargers/";

/** Protocols the base URL may use. Written without a scheme literal on purpose. */
const ALLOWED_PROTOCOLS = ["http:", "https:"];

/**
 * Envelope keys that would mean the list is PARTIAL. Presence of any of them
 * aborts the run (T-43-BLAST-03): a truncated list makes an already-registered
 * charger look absent, and the reconcile then mints a duplicate. Fail closed —
 * `43-RESEARCH.md` Open Question 2 leaves pagination unconfirmed until the
 * first real run.
 */
const PAGINATION_FIELDS = [
  "next",
  "next_page",
  "nextPage",
  "next_cursor",
  "nextCursor",
  "cursor",
  "page",
  "pages",
  "total_pages",
  "totalPages",
  "has_more",
  "hasMore",
  "offset",
  "limit",
];

/**
 * Resolve the configured API base URL, or refuse to run.
 *
 * This is the only place a network path may obtain a base URL, and there is no
 * fallback value by design (see `API_BASE_URL_ENV`).
 */
export function requireApiBaseUrl(config: ResolvedConfig): string {
  const raw = config.apiBaseUrl;
  if (raw === null || raw.trim() === "") {
    throw new CliError(
      `ERROR: ${API_BASE_URL_ENV} is not set (or pass --api-base-url <url>). ` +
        "The registrar has no built-in endpoint: a vendor hostname in a tracked " +
        "file is a disclosure (SEC-08), so the endpoint must always be supplied " +
        "by configuration.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new CliError(
      `ERROR: ${API_BASE_URL_ENV} is not a valid absolute URL. ` +
        "Supply the API origin, with a scheme.",
    );
  }

  if (!ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
    throw new CliError(
      `ERROR: ${API_BASE_URL_ENV} must use one of ${ALLOWED_PROTOCOLS.join(", ")} — ` +
        `got protocol "${parsed.protocol}".`,
    );
  }

  // Trailing slashes stripped so path joining below is unambiguous.
  return raw.trim().replace(/\/+$/, "");
}

function chargersUrl(baseUrl: string, suffix = ""): string {
  return `${baseUrl}${CHARGERS_PATH}${suffix}`;
}

/**
 * Resolve the configured API key, or refuse to run. Mirrors `requireApiBaseUrl`:
 * no built-in default, required only once a network call is about to happen.
 */
export function requireApiKey(config: ResolvedConfig): string {
  const raw = config.apiKey;
  if (raw === null || raw.trim() === "") {
    throw new CliError(
      `ERROR: ${API_KEY_ENV} is not set (or pass --api-key <key>). ` +
        "The partner CSMS's device-management endpoints require x-api-key as of 2026-10-02 (confirmed live); " +
        "see the comment above API_KEY_ENV.",
    );
  }
  return raw.trim();
}

function tenantHeaders(config: ResolvedConfig): Record<string, string> {
  return {
    "x-organization-id": config.orgId,
    "x-project-id": config.projectId,
    "x-api-key": requireApiKey(config),
  };
}

/**
 * Turn a non-2xx status into an abort. `429` is called out by name because it
 * is the one status an operator is most likely to want to retry by hand, and
 * the one this tool must never retry by itself.
 */
function assertOkStatus(response: Response, operation: string): void {
  if (response.status === 429) {
    throw new CliError(
      `ERROR: ${operation}: the endpoint returned 429 — rate limited. ` +
        "This tool never retries a request against a partner's production system; " +
        "a silent retry on a write is how duplicate chargers get minted. " +
        "Re-run deliberately once the limit has cleared: the reconcile step makes " +
        "a second run safe.",
    );
  }
  if (!response.ok) {
    throw new CliError(
      `ERROR: ${operation}: the endpoint returned HTTP ${response.status}. Aborting without retrying.`,
    );
  }
}

/**
 * Parse and shape-check a response envelope. The raw body is never included in
 * an error message — it can carry a secret (T-43-DISC-13).
 */
async function parseEnvelope(
  response: Response,
  operation: string,
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw new CliError(`ERROR: ${operation}: the response body could not be read: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(
      `ERROR: ${operation}: the response body is not valid JSON (${text.length} bytes). ` +
        "The body is deliberately not echoed — it may carry a secret.",
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      `ERROR: ${operation}: the response body is not a JSON object envelope.`,
    );
  }

  const envelope = parsed as Record<string, unknown>;
  if (envelope.success === false) {
    const message = typeof envelope.message === "string" ? envelope.message : "(no message field)";
    throw new CliError(`ERROR: ${operation}: the endpoint reported failure: ${message}`);
  }

  return envelope;
}

/**
 * List the charge box identities that already exist remotely.
 *
 * ⚠ ASSUMPTION, recorded deliberately (43-RESEARCH.md Open Question 2): the
 * list is returned COMPLETE and UNPAGINATED at the expected scale of at most a
 * few hundred chargers. That assumption is not confirmed against the vendor and
 * stays open until the first real run, so this function aborts rather than
 * reconciling against a list that advertises more pages.
 *
 * The returned set is the ONLY authority for "already registered" (D-09 —
 * proposed by a Chief of Staff agent, ratified by the human operator on
 * 2026-09-23). The local pool file says what our fleet IS; it never says what
 * EXISTS remotely.
 */
export async function listChargers(
  config: ResolvedConfig,
  fetchImpl: FetchLike,
): Promise<Set<string>> {
  const operation = "list chargers";
  const baseUrl = requireApiBaseUrl(config);

  const response = await fetchImpl(chargersUrl(baseUrl), {
    method: "GET",
    headers: { ...tenantHeaders(config), accept: "application/json" },
  });

  assertOkStatus(response, operation);
  const envelope = await parseEnvelope(response, operation);

  for (const field of PAGINATION_FIELDS) {
    if (field in envelope) {
      throw new CliError(
        `ERROR: ${operation}: the response envelope carries the field "${field}", which suggests the ` +
          "list is paginated. Refusing to reconcile against a possibly-truncated list: a charger " +
          "that exists but is missing from a truncated page would be created a second time in a " +
          "partner's production database. Teach this tool to page before re-running.",
      );
    }
  }

  const chargeBoxes = envelope.charge_boxes;
  if (!Array.isArray(chargeBoxes)) {
    throw new CliError(
      `ERROR: ${operation}: the response envelope has no "charge_boxes" array ` +
        `(got ${chargeBoxes === undefined ? "nothing" : typeof chargeBoxes}). ` +
        "An unreadable list is NOT an empty list — aborting rather than treating every " +
        "identity as absent.",
    );
  }

  const identities = new Set<string>();
  for (const entry of chargeBoxes) {
    if (typeof entry !== "object" || entry === null) {
      throw new CliError(
        `ERROR: ${operation}: a charge_boxes entry is not an object, so its "charge_box_id" cannot be read.`,
      );
    }
    const raw = (entry as Record<string, unknown>).charge_box_id;
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new CliError(
        `ERROR: ${operation}: a charge_boxes entry has a missing, non-string or empty "charge_box_id".`,
      );
    }
    identities.add(raw.trim());
  }

  return identities;
}

/**
 * Create ONE charger and return the secret the endpoint generated for it.
 *
 * ⚠ This writes a durable record to a partner's PRODUCTION database.
 *
 * 43-RESEARCH.md Open Question 1 leaves the create envelope's exact shape
 * unconfirmed, so the secret extraction is an explicit type check that throws
 * and names the identity. The failure this prevents is silent: storing
 * `undefined` for all 50 identities, then discovering it as 50 rejected
 * WebSocket upgrades against a partner's production endpoint.
 */
export async function createCharger(
  config: ResolvedConfig,
  identity: string,
  fetchImpl: FetchLike,
): Promise<string> {
  const operation = `create charger ${identity}`;
  const baseUrl = requireApiBaseUrl(config);

  const response = await fetchImpl(chargersUrl(baseUrl), {
    method: "POST",
    headers: {
      ...tenantHeaders(config),
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ charge_box_id: identity }),
  });

  assertOkStatus(response, operation);
  const envelope = await parseEnvelope(response, operation);

  const secret = envelope.password;
  if (typeof secret !== "string") {
    throw new CliError(
      `ERROR: ${operation}: the create response carries no string "password" field ` +
        `(got ${secret === undefined ? "nothing" : typeof secret}). The charger may now EXIST ` +
        "remotely with a secret this run never captured — check it by hand before re-running. " +
        "Refusing to record a non-string secret.",
    );
  }
  if (secret.trim() === "") {
    throw new CliError(
      `ERROR: ${operation}: the create response carries an EMPTY "password". ` +
        "Refusing to record an empty secret.",
    );
  }

  return secret;
}

// ── Reconcile and register (plan 43-06 Task 2) ───────────────────────────────

export interface ReconcileResult {
  /** Pool identities the remote system already had. */
  alreadyPresent: number;
  /** Pool identities this run created. Zero on a dry run. */
  created: number;
  /** Secrets captured by this run, keyed by charge box identity. */
  secrets: Record<string, string>;
  /** Dry run only: the identities that WOULD be created, in pool order. */
  wouldCreate: string[];
}

/**
 * Thrown when a create fails part-way through. It carries the secrets already
 * captured so the caller can persist them BEFORE exiting non-zero.
 *
 * Why this exists (T-43-INTEG-03): a run that dies at identity 12 has really
 * created 12 chargers in a partner's production database. Discarding their
 * secrets would leave 12 records that are neither usable nor cleanly
 * removable.
 */
export class PartialRegistrationError extends CliError {
  readonly secrets: Record<string, string>;
  readonly alreadyPresent: number;
  readonly created: number;

  constructor(
    message: string,
    detail: { secrets: Record<string, string>; alreadyPresent: number; created: number },
  ) {
    super(message);
    this.name = "PartialRegistrationError";
    this.secrets = detail.secrets;
    this.alreadyPresent = detail.alreadyPresent;
    this.created = detail.created;
  }
}

/**
 * Ask the remote system what exists, then create ONLY the pool identities it
 * does not have.
 *
 * D-09 — proposed by a Chief of Staff agent, ratified by the human operator on
 * 2026-09-23 — is the whole design: idempotency comes from the remote list, NOT
 * from the local pool file. The pool file says what our fleet IS; the remote
 * list says what EXISTS, and only the second may decide whether to create.
 *
 * ⚠ SCOPE: the only identities this function may ever act on are members of
 * `pool`. Remote chargers outside the pool are not counted, not named and never
 * touched — the pool is a small subset of a partner's production fleet
 * (T-43-BLAST-04). Do NOT add a flag, branch or helper that operates on the
 * full remote list.
 *
 * Sequential by contract, never `Promise.all`: 43-RESEARCH.md Open Question 3
 * leaves the endpoint's rate limit undocumented, so a 50-wide burst against a
 * partner's production system is an unnecessary risk — and pool-order
 * sequencing is also what makes the summary reproducible.
 */
export async function reconcileAndRegister(
  config: ResolvedConfig,
  pool: readonly string[],
  fetchImpl: FetchLike,
  opts: { dryRun?: boolean } = {},
): Promise<ReconcileResult> {
  const remote = await listChargers(config, fetchImpl);

  // Membership is tested pool-side only. `remote` is never iterated, which is
  // the structural reason a non-pool charger cannot be reached from here.
  const absent = pool.filter((identity) => !remote.has(identity));
  const alreadyPresent = pool.length - absent.length;

  if (opts.dryRun === true) {
    return { alreadyPresent, created: 0, secrets: {}, wouldCreate: absent };
  }

  const secrets: Record<string, string> = {};
  let created = 0;

  for (const identity of absent) {
    try {
      secrets[identity] = await createCharger(config, identity, fetchImpl);
    } catch (err) {
      throw new PartialRegistrationError(
        `${(err as Error).message}\n` +
          `ERROR: registration aborted after ${created} of ${absent.length} creates. ` +
          "The secrets captured so far are being written before exit; re-run to " +
          "reconcile against the remote list and create only the remainder.",
        { secrets, alreadyPresent, created },
      );
    }
    created++;
  }

  return { alreadyPresent, created, secrets, wouldCreate: [] };
}

// ── Verify only (plan 43-06 Task 3) ──────────────────────────────────────────

export interface VerificationReport {
  /** Pool identities the remote system does not have. Sorted. */
  missingRemote: string[];
  /** Pool identities with no secret in the local store. Sorted. */
  missingCredential: string[];
  /** Pool identities that are both present remotely and hold a stored secret. */
  verified: number;
}

/**
 * Read-only verification of the pinned pool.
 *
 * The two failure classes are reported SEPARATELY because they have different
 * remedies: an identity the remote system lacks needs a registration run, while
 * an identity that exists remotely but has no local secret needs the secret
 * recovered or the charger recreated — and conflating them sends the operator
 * down the wrong path.
 *
 * Both lists are sorted so the output is diff-stable between runs.
 */
export async function verifyRegistration(
  config: ResolvedConfig,
  pool: readonly string[],
  store: Record<string, string> | null,
  fetchImpl: FetchLike,
): Promise<VerificationReport> {
  const remote = await listChargers(config, fetchImpl);
  const secrets = store ?? {};

  const missingRemote: string[] = [];
  const missingCredential: string[] = [];
  let verified = 0;

  for (const identity of pool) {
    const presentRemotely = remote.has(identity);
    const hasSecret = typeof secrets[identity] === "string" && secrets[identity] !== "";

    if (!presentRemotely) missingRemote.push(identity);
    // Reported only for identities that DO exist remotely: an identity absent
    // from both is one problem, not two.
    else if (!hasSecret) missingCredential.push(identity);
    else verified++;
  }

  missingRemote.sort();
  missingCredential.sort();
  return { missingRemote, missingCredential, verified };
}

// ── Teardown (plan 43-07 Task 3) ─────────────────────────────────────────────
//
// ⚠⚠ THIS IS THE MOST DANGEROUS CODE IN THIS FILE. `--teardown --confirm`
// archives records in a PARTNER'S PRODUCTION DATABASE. The vendor documents the
// operation as a soft delete with a restore counterpart, but THIS PROJECT HAS
// NEVER EXERCISED RESTORE, so the reversibility is documentation, not evidence.
// D-08 forbids leaning on it.
//
// THE RATIFIED CONTRACT — `pool-only-strict`. Proposed as a plan checkpoint and
// RATIFIED by the human operator on 2026-09-24:
//
//   The ONLY identities that may ever be archived are those read from the pool
//   file this tool itself wrote. There is no prefix match, no "archive the
//   remote list", no "every charger in the organization" — not behind a flag,
//   not behind a second confirmation. A lost pool file makes teardown
//   IMPOSSIBLE rather than dangerous; the operator then cleans up by hand in
//   the partner's console, and the error message must say so rather than
//   offering a fallback.
//
//   The restore endpoint must NOT be invoked, probed or relied on. The operator
//   explicitly rejected an archive-then-restore probe against production.
//
// ⚠ DO NOT add a flag, branch, environment variable or helper that widens the
// target set. The remote list is used ONLY as a pool-side membership filter,
// exactly as `reconcileAndRegister` does: `remote` is never iterated, which is
// the structural reason a non-pool charger cannot be reached from here.

/** Collection sub-path for a single charger. A path, never a host. */
function chargerUrl(baseUrl: string, identity: string): string {
  return `${baseUrl}${CHARGERS_PATH}${encodeURIComponent(identity)}`;
}

/**
 * Archive ONE charger.
 *
 * ⚠ This removes a record from a partner's PRODUCTION database.
 *
 * The vendor reference documents no response body for this endpoint and this
 * project has never exercised it, so the shape is an OPEN QUESTION handled with
 * a fail-loud guard rather than an assumption:
 *   - an empty body (the 204 a soft delete most plausibly returns) is success;
 *   - a non-empty body must be a JSON object envelope that does not report
 *     failure, or this throws.
 * Treating an unrecognised body as success would report records as archived
 * that are still live in the partner's system.
 */
export async function archiveCharger(
  config: ResolvedConfig,
  identity: string,
  fetchImpl: FetchLike,
): Promise<void> {
  const operation = `archive charger ${identity}`;
  const baseUrl = requireApiBaseUrl(config);

  const response = await fetchImpl(chargerUrl(baseUrl, identity), {
    method: "DELETE",
    headers: { ...tenantHeaders(config), accept: "application/json" },
  });

  assertOkStatus(response, operation);

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw new CliError(
      `ERROR: ${operation}: the response body could not be read: ${(err as Error).message}. ` +
        "The charger may or may not have been archived — check it by hand before re-running.",
    );
  }

  // An empty body is the expected success shape for a soft delete.
  if (text.trim() === "") return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(
      `ERROR: ${operation}: the response body is neither empty nor valid JSON (${text.length} bytes). ` +
        "This endpoint's response shape is unconfirmed against the vendor, so an unrecognised " +
        "body is treated as a failure rather than assumed to be a success. The body is " +
        "deliberately not echoed — it may carry a secret.",
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      `ERROR: ${operation}: the response body is not a JSON object envelope. ` +
        "Refusing to assume an unrecognised shape means success.",
    );
  }

  const envelope = parsed as Record<string, unknown>;
  if (envelope.success === false) {
    const message = typeof envelope.message === "string" ? envelope.message : "(no message field)";
    throw new CliError(`ERROR: ${operation}: the endpoint reported failure: ${message}`);
  }
}

export interface TeardownReport {
  /** Pool identities that still exist remotely, in POOL order. */
  targeted: string[];
  /** Identities archived by this run, in the order they were archived. */
  archived: string[];
  /** Pool identities already absent remotely — nothing to do for these. */
  alreadyAbsent: number;
}

/**
 * Thrown when an archive fails part-way. Carries what was already archived so
 * the caller can report exactly how far the run got before exiting non-zero.
 */
export class PartialTeardownError extends CliError {
  readonly archived: string[];
  readonly targeted: string[];

  constructor(message: string, detail: { archived: string[]; targeted: string[] }) {
    super(message);
    this.name = "PartialTeardownError";
    this.archived = detail.archived;
    this.targeted = detail.targeted;
  }
}

/**
 * Compute the target set and, only with `confirm`, archive it.
 *
 * The target set is `pool ∩ remote`: a SUBSET of the pool, always. Reconciling
 * against the remote list is what makes an interrupted teardown resumable —
 * a re-run naturally targets only what is still there — and it cannot widen the
 * blast radius, because membership is tested pool-side and `remote` is never
 * iterated.
 *
 * Sequential and never `Promise.all`: a 50-wide burst of DELETEs against a
 * partner's production system is an unnecessary risk, and ordered archiving is
 * what leaves a readable record of how far an interrupted run got. A failed
 * archive is NEVER retried.
 */
export async function teardown(
  config: ResolvedConfig,
  pool: readonly string[],
  fetchImpl: FetchLike,
  opts: { confirm?: boolean } = {},
): Promise<TeardownReport> {
  const remote = await listChargers(config, fetchImpl);

  const targeted = pool.filter((identity) => remote.has(identity));
  const alreadyAbsent = pool.length - targeted.length;

  if (opts.confirm !== true) {
    return { targeted, archived: [], alreadyAbsent };
  }

  const archived: string[] = [];
  for (const identity of targeted) {
    try {
      await archiveCharger(config, identity, fetchImpl);
    } catch (err) {
      throw new PartialTeardownError(
        `${(err as Error).message}\n` +
          `ERROR: teardown aborted after archiving ${archived.length} of ${targeted.length}. ` +
          "Not retrying. Re-run to reconcile against the remote list and archive only the " +
          "remainder.",
        { archived, targeted },
      );
    }
    archived.push(identity);
  }

  return { targeted, archived, alreadyAbsent };
}

// ── Scenario emission (plan 43-07 Task 1) ────────────────────────────────────
//
// D-11, D-12 and D-13 — PROPOSED by a Chief of Staff agent and RATIFIED by the
// human operator on 2026-09-23.
//
// Why the registrar emits the scenarios rather than a human writing them:
// default charge box identities are seed-derived, so a new run seed would mint
// brand-new chargers in a partner's production database on every run (VOLT-05).
// Generating the scenarios from the same pool the registrar registered is what
// makes it structurally impossible for the two to drift (D-11).
//
// ⚠ THESE FILES ARE NOT SAFE TO TRACK. Each carries 50 real charge box
// identities and the configured live endpoint — both of which SEC-08 forbids in
// a tracked file, and `scenarios/` is one of the nine roots plan 43-02's guard
// scans. The default output directory is under the untracked `vendor/private/`
// tree for exactly that reason; do not "tidy" it into `scenarios/`.
//
// ⚠ THE OFF-BY-ONE. The pool is 1-based in its NAMES — the first identity's
// suffix is `001` — while `cbid_overrides` keys are 0-based, because
// `getChargeBoxIdentity` reads `cbid_overrides[vcn_<index>]` and VCN indices
// start at zero (adapters/ocpp16j/ocpp_messaging.ts:214). Key `vcn_N`
// therefore carries pool ARRAY element N, whose NAME suffix is N+1. Shifting
// this by one in either direction silently points a VCN at the wrong
// registered charger, which is why the suite pins both the relative mapping
// and the absolute first/last anchors.

/** The OCPP endpoint the emitted scenarios connect to. Configuration only. */
export const OCPP_URL_ENV = "PARTNER_CSMS_OCPP_URL";

/** WebSocket protocols the OCPP endpoint may use. No scheme literal in source. */
const ALLOWED_OCPP_PROTOCOLS = ["ws:", "wss:"];

export interface ScenarioSpec {
  /** File name written into the output directory. */
  fileName: string;
  /** The scenario's own `name:` key. */
  scenarioName: string;
  /** How many pool identities it draws, from the front. */
  vcnCount: number;
  /** Human-facing `description:` body. */
  description: string;
}

/**
 * The two scenarios, in emission order. D-12: the 6-VCN scenario draws the
 * FIRST SIX of the same pinned 50 the 50-VCN scenario draws in full, so the two
 * fleets touch exactly and never diverge — no seventh charger is ever
 * registered just to run the smoke test.
 */
export const SCENARIO_SPECS: readonly ScenarioSpec[] = [
  {
    fileName: "partner-csms-smoke-6vcn.yaml",
    scenarioName: "partner_csms_smoke_6vcn",
    vcnCount: 6,
    description:
      "Partner CSMS smoke test — 6 VCNs pinned to the first six identities of the registered " +
      "pool. Generated by tools/partner-csms-registrar.ts; do not hand-edit and do not commit.",
  },
  {
    fileName: "partner-csms-fleet-50vcn.yaml",
    scenarioName: "partner_csms_fleet_50vcn",
    vcnCount: 50,
    description:
      "Partner CSMS fleet run — all 50 registered identities. Generated by " +
      "tools/partner-csms-registrar.ts; do not hand-edit and do not commit.",
  },
] as const;

/** Nominal voltage. NA L2 split-phase — a bare 230 in an A→kW path is a regression. */
const SCENARIO_VOLTAGE_V = 240;

/**
 * Resolve the configured OCPP endpoint, or refuse.
 *
 * Mirrors `requireApiBaseUrl`: there is deliberately NO built-in default,
 * because a vendor hostname in this tracked file is a disclosure (SEC-08).
 */
export function requireOcppUrl(config: ResolvedConfig): string {
  const raw = config.ocppUrl;
  if (raw === null || raw.trim() === "") {
    throw new CliError(
      `ERROR: ${OCPP_URL_ENV} is not set (or pass --ocpp-url <url>). ` +
        "The emitted scenarios need the OCPP endpoint the fleet connects to, and " +
        "this tool has no built-in one: a vendor hostname in a tracked file is a " +
        "disclosure (SEC-08).",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new CliError(
      `ERROR: ${OCPP_URL_ENV} is not a valid absolute URL. Supply the OCPP origin, with a scheme.`,
    );
  }

  if (!ALLOWED_OCPP_PROTOCOLS.includes(parsed.protocol)) {
    throw new CliError(
      `ERROR: ${OCPP_URL_ENV} must use one of ${ALLOWED_OCPP_PROTOCOLS.join(", ")} — ` +
        `got protocol "${parsed.protocol}". A non-WebSocket scheme would never connect.`,
    );
  }

  return raw.trim().replace(/\/+$/, "");
}

/**
 * The `csms_url` the emitted scenarios carry: the configured OCPP origin,
 * used AS-IS. The adapter appends `/<charge_box_id>` itself.
 *
 * `PARTNER_CSMS_OCPP_URL` is the partner CSMS's own `onboarding_url` value
 * (`vendor/private/PARTNER_CSMS_API.md`: `GET /org` → `{ org_code, onboarding_url }`,
 * where the onboarding URL's path is the org-code segment itself) — it
 * ALREADY contains the org-code path segment. See that doc for the exact
 * scheme-qualified form; it is deliberately not reproduced here (SEC-08 — a
 * scheme-qualified vendor-hostname literal in a tracked file is a disclosure).
 *
 * BUG (found live 2026-10-20, see `vendor/private/partner-csms-findings-raw.md` and
 * `.planning/phases/44-partner-csms-validation-runs/44-04-PLAN.md`): this function
 * used to append `PARTNER_CSMS_ORG_CODE` a SECOND time
 * (`` `${base}/${code}` ``), producing a duplicated org-code segment
 * (`.../{org_code}/{org_code}`). The partner CSMS's own edge gateway 404s that path
 * before the OCPP/auth layer is ever reached — confirmed via a direct
 * WebSocket diagnostic: the exact duplicated-segment URL got HTTP 404, and the
 * identical identity/credential against the de-duplicated URL opened
 * successfully. The partner CSMS was never at fault; this was a misreading of what
 * `PARTNER_CSMS_OCPP_URL` already contains.
 *
 * `PARTNER_CSMS_ORG_CODE` is no longer read here. It remains a required env var
 * for now — this is a narrow fix of the URL-building bug, not a broader
 * config cleanup.
 */
function scenarioCsmsUrl(config: ResolvedConfig): string {
  return requireOcppUrl(config);
}

/**
 * Build one scenario's YAML text. Pure — it writes nothing, so a caller can
 * validate every scenario BEFORE the first byte reaches disk.
 *
 * Deterministic by construction: indices ascend, object keys are written in a
 * fixed literal order, and nothing time-, seed- or run-dependent appears. Byte
 * identical re-emission is what makes "run twice with different seeds, connect
 * with identical identities" a checkable claim rather than an intention.
 */
export function buildScenarioYaml(
  pool: readonly string[],
  config: ResolvedConfig,
  spec: ScenarioSpec,
): string {
  const overrides: Record<string, string> = {};
  for (let index = 0; index < spec.vcnCount; index++) {
    // Key index is 0-based, pool element index is 0-based, the NAME suffix is
    // 1-based. See the off-by-one note at the top of this section.
    overrides[`vcn_${index}`] = pool[index];
  }

  const doc = {
    name: spec.scenarioName,
    version: "1.0.0",
    description: spec.description,
    adapter: {
      type: "ocpp16j",
      options: {
        // The endpoint is configuration, never a literal (SEC-08).
        csms_url: scenarioCsmsUrl(config),
        // D-02/D-03: HTTP Basic on the WebSocket upgrade. The secret itself
        // stays in the credential store — VOLT-02 is the requirement that the
        // scenario and the secrets never meet, so nothing secret is written here.
        auth: "basic",
        // The pinned pool rides the mechanism that already shipped end to end.
        // No `cbid_prefix` fallback is emitted: every VCN index in the cohort
        // has an explicit override, so a fallback could only ever mask a bug.
        cbid_overrides: overrides,
        voltage_v: SCENARIO_VOLTAGE_V,
        phases: 1,
        meter_values_interval_s: 10,
        charge_point_vendor: "VCN-BENCH",
        charge_point_model: "VCN-Sim",
        // D-20 (explicitly confirmed by the human operator): `per_vcn_id_tag`
        // and `skip_scp_wait` are NOT emitted. Phase 44 (VRUN-03) sets them
        // from observed partner behaviour; copying them across from the
        // neighbouring CitrineOS template is 43-RESEARCH.md Pitfall 1.
      },
    },
    vcn_cohort: {
      count: spec.vcnCount,
      // Fire the whole cohort at once; the adapter's handshake semaphore is
      // the throttle, and a stagger would defeat it.
      enroll_window_ms: 0,
    },
    model: {
      nominal_voltage_v: SCENARIO_VOLTAGE_V,
    },
    timeline: [
      { offset_ms: 0, action: "program.enroll", target: "all" },
      { offset_ms: 30000, action: "control.session.start", target: "all" },
      { offset_ms: 60000, action: "control.session.stop", target: "all" },
      { offset_ms: 90000, action: "program.unenroll", target: "all" },
    ],
  };

  return stringifyYaml(doc, { lineWidth: 0 });
}

/**
 * Validate the pool against every scenario, then write both files atomically.
 *
 * Validation happens for ALL scenarios before ANY write. A partially emitted
 * pair is worse than none: the short file would still be importable, and
 * importing it would connect an under-sized fleet against a partner's
 * production system (T-43-INTEG-04).
 *
 * @returns the written paths, in `SCENARIO_SPECS` order.
 */
export function emitScenarios(
  pool: readonly string[],
  config: ResolvedConfig,
  outDir: string,
): string[] {
  if (pool.length === 0) {
    throw new CliError(
      "ERROR: cannot emit scenarios from an empty pool. An empty pool would produce " +
        "scenarios with no VCN and report success.",
    );
  }

  // Build everything in memory first, so a refusal or a build-time throw cannot
  // leave one of the two files on disk.
  const staged: Array<{ path: string; text: string }> = [];
  for (const spec of SCENARIO_SPECS) {
    if (pool.length < spec.vcnCount) {
      throw new CliError(
        `ERROR: ${spec.fileName} needs ${spec.vcnCount} charge box identities but the pool holds ` +
          `${pool.length}. Refusing to emit a short scenario: it would still be importable, and ` +
          "importing it would connect an under-sized fleet against a partner's production system. " +
          "Register the full pool first.",
      );
    }
    staged.push({ path: join(outDir, spec.fileName), text: buildScenarioYaml(pool, config, spec) });
  }

  for (const { path, text } of staged) atomicWriteFile(path, text);
  return staged.map((s) => s.path);
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function usage(): string {
  return `Usage: npx tsx tools/partner-csms-registrar.ts [options]

Registers and verifies the pinned pool of ${DEFAULT_POOL_SIZE} charge box identities in the partner CSMS.
EVERY WRITE LANDS IN A PARTNER'S PRODUCTION DATABASE — there is no sandbox tenant.

Required configuration (environment variable, or the matching flag):
  PARTNER_CSMS_ORG_ID           --org-id <id>          Partner CSMS organization identifier
  PARTNER_CSMS_PROJECT_ID       --project-id <id>      Partner CSMS project identifier
  PARTNER_CSMS_ORG_CODE         --org-code <code>      Org code used in the OCPP URL path
  PARTNER_CSMS_CBID_PREFIX      --cbid-prefix <p>      Prefix the pool's identities derive from

Required for any network path (there is deliberately NO built-in default):
  ${API_BASE_URL_ENV}   --api-base-url <url>   Origin of the device-management API
  ${API_KEY_ENV}        --api-key <key>        Partner CSMS API key (x-api-key header)

Required to emit scenarios (also no built-in default):
  ${OCPP_URL_ENV}      --ocpp-url <url>       WebSocket origin the fleet connects to (ws or wss scheme)

Optional:
  PARTNER_CSMS_POOL_FILE      --pool-file <path>         Default: ${DEFAULT_POOL_FILE}
  PARTNER_CSMS_CREDENTIALS_FILE --credentials-file <path>  Default: ${DEFAULT_CREDENTIALS_FILE}
  PARTNER_CSMS_SCENARIOS_DIR    --scenarios-dir <path>     Default: ${DEFAULT_SCENARIOS_DIR}

Flags:
  --dry-run          Print what would be done; make no write. Mutually exclusive with --verify-only.
  --verify-only      Run only the post-registration verification gate.
  --emit-scenarios   Regenerate the two scenario files from the pool and exit. No network.
  --limit <n>        Register only the first <n> identities of the pool (a prefix slice).
                     Limits how many identities are REGISTERED, never how many are
                     generated — the pool file is still minted at ${DEFAULT_POOL_SIZE}.
                     Rejected together with --teardown or --emit-scenarios.
  --teardown         Archive the pool's chargers. DRY RUN unless --confirm is also given.
                     Only identities read from the pool file are ever targeted.
  --confirm          Authorize --teardown to actually archive. COMMAND LINE ONLY —
                     no environment variable or config key can substitute for it.
  --help             Print this message and exit 0.

Exit codes:
  0 = success (all steps passed)
  1 = bad args / input validation failure / general failure
  2 = post-registration verification failed
  3 = idempotency check failed
`;
}

/**
 * Everything `main` touches that a test needs to control. Output is injected
 * rather than written directly so a test can assert on the exact bytes of the
 * machine-readable stdout summary without spawning a process.
 */
export interface MainDeps {
  fetchImpl?: FetchLike;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: MainDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text));
  // Bound lazily so importing this module never captures a patched global.
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));

  let config: ResolvedConfig;

  try {
    config = resolveConfig(env, argv);
  } catch (err) {
    if (err instanceof CliError) {
      stderr(`${err.message}\n`);
      return err.exitCode;
    }
    throw err;
  }

  if (config.help) {
    // --help goes to stdout by Unix convention so `--help | less` works. Every
    // other human-facing line goes to stderr, keeping stdout for the
    // machine-readable summary a caller may want to pipe.
    stdout(usage());
    return EXIT_SUCCESS;
  }

  // T-43-TAMPER-06: show the operator which tenant is about to be written to,
  // BEFORE any other work. Identifiers only — never a secret, never a hostname.
  stderr(
    `[partner-csms-registrar] target organization: ${config.orgId}\n` +
      `[partner-csms-registrar] target project:      ${config.projectId}\n`,
  );

  try {
    if (config.teardown) return await runTeardown(config, fetchImpl, stdout, stderr);
    if (config.emitScenarios) return runEmitScenarios(config, stdout, stderr);
    return config.verifyOnly
      ? await runVerifyOnly(config, fetchImpl, stdout, stderr)
      : await runRegistrar(config, fetchImpl, stdout, stderr);
  } catch (err) {
    if (err instanceof CliError) {
      stderr(`${err.message}\n`);
      return err.exitCode;
    }
    throw err;
  }
}

/**
 * The registration path: resolve the endpoint, load the pinned pool, reconcile
 * against the remote list, create the remainder, and persist the secrets.
 *
 * Exactly ONE machine-readable line reaches stdout —
 * `<N> already present, <M> created` — with no timestamp, duration or
 * identifier, so two runs over the same remote state are byte-identical.
 * Everything else is stderr.
 */
async function runRegistrar(
  config: ResolvedConfig,
  fetchImpl: FetchLike,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  // Before anything else, so a missing endpoint is never mistaken for a
  // reconcile that found nothing.
  requireApiBaseUrl(config);

  const pool = loadOrGeneratePool(config.poolFile, config.cbidPrefix, config.poolSize, {
    persist: !config.dryRun,
  });

  // D-01a: `--limit` slices the LOADED pool, here and only here. `poolSize`
  // above stays pinned at DEFAULT_POOL_SIZE, so the pool FILE is always 50
  // identities regardless of --limit — only the set handed to
  // `reconcileAndRegister` shrinks. Scenario emission below deliberately keeps
  // using the full `pool`, never `registerPool`, so D-11/D-12 hold no matter
  // what --limit was passed.
  let registerPool: readonly string[] = pool;
  if (config.limit !== null) {
    if (config.limit > pool.length) {
      throw new CliError(
        `ERROR: --limit ${config.limit} exceeds the pinned pool size ${pool.length}. Refusing to ` +
          "clamp — a silently clamped --limit could mint chargers the operator did not ask for. " +
          "Re-run with a --limit at or below the pool size.",
      );
    }
    registerPool = pool.slice(0, config.limit);
    stderr(
      `[partner-csms-registrar] --limit ${config.limit}: registering the first ${config.limit} of ` +
        `${pool.length} pinned identities\n`,
    );
  }

  if (config.dryRun) {
    const plan = await reconcileAndRegister(config, registerPool, fetchImpl, { dryRun: true });
    for (const identity of plan.wouldCreate) {
      stderr(`[partner-csms-registrar] would create: ${identity}\n`);
    }
    // Deliberately NOT the success summary's wording: an unperformed step must
    // never be readable as a performed one.
    stdout(
      `DRY RUN: ${plan.alreadyPresent} already present, ${plan.wouldCreate.length} would be created\n`,
    );
    return EXIT_SUCCESS;
  }

  let result: ReconcileResult;
  try {
    result = await reconcileAndRegister(config, registerPool, fetchImpl);
  } catch (err) {
    if (err instanceof PartialRegistrationError) {
      // The chargers behind these secrets EXIST remotely. Persist before exit.
      persistSecrets(config.credentialsFile, err.secrets);
      stderr(
        `[partner-csms-registrar] wrote ${Object.keys(err.secrets).length} captured secret(s) to ` +
          `${config.credentialsFile} before aborting.\n`,
      );
    }
    throw err;
  }

  persistSecrets(config.credentialsFile, result.secrets);

  // D-11: emit from the same pool that was just registered, so the scenarios
  // and the pool cannot drift. Emission is deliberately AFTER persistSecrets —
  // the secrets are the irreplaceable artifact of a real run, and the scenarios
  // can always be regenerated with `--emit-scenarios`.
  //
  // A missing OCPP endpoint is reported, NOT thrown. By this line the chargers
  // already exist in a partner's production database and their secrets are
  // already on disk; turning a local configuration gap into a non-zero exit
  // would report a completed registration as a failed one, and the remedy is a
  // single offline re-run of `--emit-scenarios`.
  if (config.ocppUrl === null) {
    stderr(
      `[partner-csms-registrar] registration succeeded, but ${OCPP_URL_ENV} is not set, so no ` +
        "scenarios were emitted. Set it and re-run with --emit-scenarios; no further write " +
        "to the partner's system is involved.\n",
    );
  } else {
    for (const path of emitScenarios(pool, config, config.scenariosDir)) {
      stderr(`[partner-csms-registrar] wrote scenario: ${path}\n`);
    }
  }

  stdout(`${result.alreadyPresent} already present, ${result.created} created\n`);
  return EXIT_SUCCESS;
}

/**
 * The `--teardown` path. Dry by DEFAULT: without `--confirm` it prints the
 * exact identity list and the tenant it would modify, issues no write, and
 * exits `0`.
 *
 * `--confirm` is read from `config.confirm`, which `resolveConfig` populates
 * from argv flags ONLY. There is deliberately no environment variable, config
 * key or auto-approve mode that can satisfy this gate — an auto-advance setting
 * elsewhere in the toolchain must not be able to reach a decision that deletes
 * a partner's production records.
 */
async function runTeardown(
  config: ResolvedConfig,
  fetchImpl: FetchLike,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  requireApiBaseUrl(config);

  // Checked BEFORE any request, including the read-only list: with no pool
  // there is no legitimate target set, and asking the remote what exists is the
  // first step down the pattern-match path the ratified contract forbids.
  if (!existsSync(config.poolFile)) {
    throw new CliError(
      `ERROR: pool file ${config.poolFile} does not exist, so there is nothing this tool may ` +
        "archive. The pool file is the ONLY record of which chargers this tool created, and it " +
        "is the only permitted target set. Refusing to fall back to any other way of choosing " +
        "what to archive: every alternative would put a partner's own chargers at risk. " +
        "Recover the pool file, or remove the chargers by hand from the partner's console.",
      EXIT_BAD_ARGS,
    );
  }

  const pool = readPoolFile(config.poolFile);

  let report: TeardownReport;
  try {
    report = await teardown(config, pool, fetchImpl, { confirm: config.confirm });
  } catch (err) {
    if (err instanceof PartialTeardownError) {
      // These records are really gone from the partner's system. Naming them
      // is what makes an interrupted run auditable.
      for (const identity of err.archived) stderr(`[partner-csms-registrar] archived: ${identity}\n`);
      stderr(
        `[partner-csms-registrar] ${err.archived.length} of ${err.targeted.length} archived before the ` +
          "failure below. Re-running is safe: it reconciles against the remote list and targets " +
          "only the remainder.\n",
      );
    }
    throw err;
  }

  if (!config.confirm) {
    // Print the tenant alongside the list, matching the destructive EC2
    // script's precedent of showing the target before acting.
    stderr(
      "[partner-csms-registrar] DRY RUN — no request that changes anything was sent.\n" +
        `[partner-csms-registrar] would archive ${report.targeted.length} charger(s) in ` +
        `organization ${config.orgId}, project ${config.projectId}:\n`,
    );
    // Sorted for a diff-stable, scannable list. Archiving itself runs in POOL
    // order; the two differ whenever the pool file is not already ascending.
    for (const identity of [...report.targeted].sort()) stderr(`  ${identity}\n`);
    if (report.alreadyAbsent > 0) {
      stderr(
        `[partner-csms-registrar] ${report.alreadyAbsent} pool identity/identities are already absent ` +
          "remotely and are not targeted.\n",
      );
    }
    stderr(
      "[partner-csms-registrar] Re-run with --confirm to archive them. --confirm is accepted from the " +
        "command line ONLY; no environment variable or config key can authorize this.\n",
    );
    stdout(`DRY RUN: ${report.targeted.length} would be archived, ${report.alreadyAbsent} already absent\n`);
    return EXIT_SUCCESS;
  }

  for (const identity of report.archived) stderr(`[partner-csms-registrar] archived: ${identity}\n`);
  stdout(`${report.archived.length} archived, ${report.alreadyAbsent} already absent\n`);
  return EXIT_SUCCESS;
}

/**
 * The `--emit-scenarios` path: regenerate both scenario files from the pool,
 * with no network call of any kind.
 *
 * It refuses an absent pool file for the same reason `--verify-only` does: a
 * pool this tool invented is not a pool that was registered, and emitting
 * scenarios for identities that exist nowhere would produce two importable
 * files whose every WebSocket upgrade is rejected.
 */
function runEmitScenarios(
  config: ResolvedConfig,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): number {
  if (!existsSync(config.poolFile)) {
    throw new CliError(
      `ERROR: pool file ${config.poolFile} does not exist, so there is nothing to emit from. ` +
        "Refusing to generate one: a pool this tool invented is not a pool that was registered.",
      EXIT_BAD_ARGS,
    );
  }

  const pool = loadOrGeneratePool(config.poolFile, config.cbidPrefix, config.poolSize, {
    persist: false,
  });

  const written = emitScenarios(pool, config, config.scenariosDir);
  for (const path of written) stderr(`[partner-csms-registrar] wrote scenario: ${path}\n`);
  stdout(`${written.length} scenarios emitted\n`);
  return EXIT_SUCCESS;
}

/**
 * The `--verify-only` path: read the remote list, read the local store, report.
 * It writes nothing — not the credential store, and not the pool file, which it
 * refuses to generate because a pool it invented is not a pool to verify.
 *
 * Exit codes follow the bash precedent (tools/internal/optivgi-register-vcns.sh:25-29):
 * `2` is a verification failure, `1` is a bad argument or a missing input. An
 * absent credential store is a VERIFICATION failure — the registration did not
 * fully complete — while an absent pool file is an input error, because without
 * it there is no question to ask.
 */
async function runVerifyOnly(
  config: ResolvedConfig,
  fetchImpl: FetchLike,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  requireApiBaseUrl(config);

  if (!existsSync(config.poolFile)) {
    throw new CliError(
      `ERROR: pool file ${config.poolFile} does not exist, so there is nothing to verify. ` +
        "Refusing to generate one: a pool this tool invented is not a pool that was registered.",
      EXIT_BAD_ARGS,
    );
  }

  const pool = loadOrGeneratePool(config.poolFile, config.cbidPrefix, config.poolSize, {
    persist: false,
  });

  const store = loadCredentialStore(config.credentialsFile);
  const storeAbsent = store === null;

  const report = await verifyRegistration(config, pool, store, fetchImpl);

  if (storeAbsent) {
    stderr(
      `[partner-csms-registrar] the credential store ${config.credentialsFile} does not exist. ` +
        "Every pool identity therefore has no stored secret. This is a VERIFICATION failure " +
        "(exit 2), not an argument error: registration did not fully complete.\n",
    );
  }

  if (report.missingRemote.length > 0) {
    stderr(
      `[partner-csms-registrar] ${report.missingRemote.length} pool identity/identities are ` +
        "absent from the remote system — a registration run is needed:\n",
    );
    for (const identity of report.missingRemote) stderr(`  ${identity}\n`);
  }

  if (report.missingCredential.length > 0) {
    stderr(
      `[partner-csms-registrar] ${report.missingCredential.length} pool identity/identities exist ` +
        "remotely but have no stored secret — the secret must be recovered or the charger " +
        "recreated:\n",
    );
    for (const identity of report.missingCredential) stderr(`  ${identity}\n`);
  }

  if (report.missingRemote.length > 0 || report.missingCredential.length > 0) {
    return EXIT_VERIFY_FAILED;
  }

  stdout(`${report.verified} of ${pool.length} verified: present remotely and holding a stored secret\n`);
  return EXIT_SUCCESS;
}

// No self-invocation here. This is a LIBRARY module — server/partnerCsmsCredentials.ts
// imports loadCredentialStore/persistSecrets from it and is bundled into
// dist/index.js. A `fileURLToPath(import.meta.url) === process.argv[1]` guard
// placed in this file would break under that bundling: esbuild collapses every
// module into one output file, so import.meta.url resolves to the BUNDLE's own
// URL for code originally from this file too, making the guard true the moment
// someone runs `node dist/index.js` — silently running this tool's main() as a
// side effect of starting the server. See tools/partner-csms-registrar-cli.ts, the
// actual CLI entrypoint, which is never imported by anything and so can never
// be bundled in.
