#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 44 Plan 01 — partner CSMS run driver.
//
// Drives the ENTIRE Phase 44 evidence chain over HTTP, with no manual step in
// between: auth -> scenario import -> POST /api/runs -> poll to completion ->
// build/retrieve the audit pack -> read telemetry -> report both provenance
// blocks verbatim.
//
// Why HTTP and not `tools/vcn-bench.js run`: the CLI path creates no `runs` row
// and passes neither `measured` nor `operatorDeclared` to the manifest, so it
// cannot satisfy Phase 44's success criterion that both provenance blocks be
// populated (see .planning/phases/44-partner-csms-validation-runs/44-PROVENANCE-4142.md).
// This is documented, intended CLI behaviour — do NOT "fix" the CLI to carry
// provenance; both Phase 44 runs MUST go through `POST /api/runs`.
//
// Fail-loud voice, `CliError` exit-code pattern and flag-parsing shape are
// modelled on tools/partner-csms-registrar.ts so the two tools read as one family.
//
// SEC-08 / disclosure-guard note: this driver refuses an `--out` that resolves
// inside any of the nine disclosure-guard roots (tools/disclosure-guard.test.ts
// ROOTS) and never prints a credential, a real charge box identity, or a real
// CSMS hostname to stdout/stderr. The `--preflight` mode in particular reports
// COUNTS and SCHEMES only — never a key, a secret, or a host.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import yauzl from "yauzl";

import {
  DEFAULT_POOL_FILE,
  DEFAULT_SCENARIOS_DIR,
  readPoolFile,
} from "./partner-csms-registrar.js";
import { loadCredentialStore, resolveCredentialsPath } from "../adapters/ocpp16j/partner_csms_credentials.js";

// ── Exit codes ────────────────────────────────────────────────────────────────

export const EXIT_SUCCESS = 0;
export const EXIT_FAILURE = 1;

/**
 * An error that carries the process exit code the CLI should terminate with.
 * Thrown rather than exiting directly so every check is unit-testable without
 * spawning a process — mirrors tools/partner-csms-registrar.ts's CliError.
 */
export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = EXIT_FAILURE) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

// ── Disclosure-guard boundary ───────────────────────────────────────────────

/**
 * The nine tracked-file scan roots `tools/disclosure-guard.test.ts` enumerates
 * (SEC-08). Duplicated here rather than imported — that file is a `.test.ts`,
 * not a module meant for production import — but MUST stay byte-identical to
 * `tools/disclosure-guard.test.ts`'s `ROOTS` constant.
 */
export const DISCLOSURE_GUARD_ROOTS = [
  "scenarios",
  "docs",
  "tools",
  "server",
  "client",
  "adapters",
  "core",
  "metrics",
  "shared",
] as const;

/**
 * Refuse an `--out` directory that resolves inside a disclosure-guard root.
 * A partner-CSMS-shaped scenario, an audit pack, or a raw telemetry excerpt landing
 * under one of these nine roots is exactly the kind of file the guard exists
 * to catch — better to refuse before the first byte is written than to rely on
 * catching it later.
 */
export function assertOutDirAllowed(outDir: string, cwd: string = process.cwd()): void {
  const resolved = resolve(cwd, outDir);
  for (const root of DISCLOSURE_GUARD_ROOTS) {
    const rootResolved = resolve(cwd, root);
    if (resolved === rootResolved || resolved.startsWith(rootResolved + sep)) {
      throw new CliError(
        `--out "${outDir}" resolves inside "${root}", one of the nine disclosure-guard roots ` +
          "(tools/disclosure-guard.test.ts ROOTS). Refusing: writing a partner-CSMS-shaped scenario, an " +
          "audit pack, or a log excerpt into a tracked directory risks a SEC-08 disclosure. Use a " +
          "path under vendor/private/ or another untracked directory.",
      );
    }
  }
}

// ── applyPhase44Overrides (Task 2) ──────────────────────────────────────────

/** NA split-phase 240 V is the project default; see server/bridge.ts VALID_NOMINAL_VOLTAGES. */
const VALID_NOMINAL_VOLTAGES = new Set([120, 208, 240, 277, 480]);

export interface ApplyPhase44OverridesOptions {
  /**
   * D-05 session window. Default 600000 (10 min, the 6-VCN smoke run); pass
   * 1800000 for the 50-VCN run.
   */
  sessionWindowMs?: number;
  /** File path or name used only in thrown/logged messages — never the scenario content. */
  fileLabel: string;
}

/**
 * The three Phase 44 overrides applied to an emitted partner CSMS scenario document,
 * and nothing else (43-RESEARCH.md Pitfall 1: do NOT also set `per_vcn_id_tag`
 * "for consistency" — that is out of scope here).
 *
 * Does not mutate `doc` — returns a new document via `structuredClone`.
 *
 * @throws CliError when `model.nominal_voltage_v` is not one of the five legal
 *   NA/EU split-phase voltages, or when the timeline is missing the
 *   `control.session.start` / `control.session.stop` entries the D-05 rewrite
 *   needs. Never repairs a bad value — a wrong voltage in an emitted scenario
 *   is a registrar bug to report, not a thing to paper over.
 */
export function applyPhase44Overrides(doc: unknown, opts: ApplyPhase44OverridesOptions): Record<string, any> {
  const sessionWindowMs = opts.sessionWindowMs ?? 600_000;
  const source = doc as Record<string, any>;
  const next: Record<string, any> = structuredClone(source);

  const voltage = next?.model?.nominal_voltage_v;
  if (typeof voltage !== "number" || !VALID_NOMINAL_VOLTAGES.has(voltage)) {
    throw new CliError(
      `applyPhase44Overrides: ${opts.fileLabel} has model.nominal_voltage_v = ${JSON.stringify(voltage)}, ` +
        "which is not one of 120, 208, 240, 277, 480. NA split-phase 240 V is the project default; " +
        "refusing to silently correct a bad emitted scenario — report it as a registrar bug instead.",
    );
  }

  if (!next.adapter || typeof next.adapter !== "object") next.adapter = {};
  if (!next.adapter.options || typeof next.adapter.options !== "object") next.adapter.options = {};
  // D-07: only this key is set. `per_vcn_id_tag` is left exactly as found —
  // absent stays absent, present keeps its existing value untouched.
  next.adapter.options.skip_scp_wait = true;

  if (!Array.isArray(next.timeline)) {
    throw new CliError(`applyPhase44Overrides: ${opts.fileLabel} has no timeline array to rewrite.`);
  }
  const startEntry = next.timeline.find((e: any) => e && e.action === "control.session.start");
  const stopEntry = next.timeline.find((e: any) => e && e.action === "control.session.stop");
  const unenrollEntry = next.timeline.find((e: any) => e && e.action === "program.unenroll");
  if (!startEntry || !stopEntry) {
    throw new CliError(
      `applyPhase44Overrides: ${opts.fileLabel}'s timeline is missing control.session.start or ` +
        "control.session.stop — cannot apply the D-05 session-window rewrite.",
    );
  }
  stopEntry.offset_ms = startEntry.offset_ms + sessionWindowMs;
  if (unenrollEntry) {
    unenrollEntry.offset_ms = stopEntry.offset_ms + 30_000;
  }

  // vcn_cohort.enroll_window_ms, cbid_overrides, auth and csms_url are
  // deliberately untouched — applyPhase44Overrides changes exactly three
  // things (skip_scp_wait, the session window, and nothing else silently).

  return next;
}

// ── HTTP plumbing ────────────────────────────────────────────────────────────

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "(response body unreadable)";
  }
}

/**
 * `POST /api/scenarios/db` — import a (post-override) partner CSMS scenario YAML as
 * a user-owned DB row. `isTemplate: false` is hardcoded by the route, so the
 * boot-time template upsert (which would rewrite `csms_url` to
 * `SEED_CSMS_URL`) never touches it.
 *
 * NOTE: the route path is `/api/scenarios/db`, not `/api/scenarios` — the
 * latter is `GET`-only (lists filesystem YAML under `scenario/examples/`).
 * `server/routes.ts` carries a stale comment reading "POST /api/scenarios —
 * create a new scenario in the DB" directly above the real `/api/scenarios/db`
 * registration; this function uses the real path.
 *
 * @returns the created scenario's DB id.
 */
export async function importScenario(
  baseUrl: string,
  token: string,
  params: { name: string; description?: string; yamlContent: string; tags?: string[] },
  fetchImpl: FetchLike,
): Promise<string> {
  const res = await fetchImpl(`${baseUrl}/api/scenarios/db`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const text = await safeReadText(res);
    throw new CliError(
      `Scenario import failed: POST /api/scenarios/db returned HTTP ${res.status}. ${text}`,
    );
  }
  const body = (await res.json()) as { id?: string };
  if (!body.id) {
    throw new CliError("Scenario import failed: response had no id");
  }
  return body.id;
}

/**
 * Poll `GET /api/runs/:id` on `intervalMs` until a terminal status
 * (`completed` | `failed` | `cancelled`) or `opts.durationMs` elapses.
 *
 * D-03: aborts IMMEDIATELY and throws, naming the status code, on any HTTP 429
 * or 5xx from the poll itself — never retries, never keeps polling for extra
 * signal.
 *
 * `now`/`sleep` are injectable so tests never depend on a real timer.
 */
export async function pollRunToCompletion(
  baseUrl: string,
  token: string,
  runId: string,
  opts: {
    fetchImpl: FetchLike;
    durationMs: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<Record<string, unknown>> {
  const intervalMs = opts.intervalMs ?? 5_000;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const TERMINAL = new Set(["completed", "failed", "cancelled"]);
  const deadline = now() + opts.durationMs;

  for (;;) {
    const res = await opts.fetchImpl(`${baseUrl}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 429 || res.status >= 500) {
      throw new CliError(
        `Run poll aborted (D-03): GET /api/runs/${runId} returned HTTP ${res.status}. ` +
          "Not retrying and not polling further.",
      );
    }
    if (!res.ok) {
      throw new CliError(`Run poll failed: GET /api/runs/${runId} returned HTTP ${res.status}.`);
    }

    const body = (await res.json()) as Record<string, unknown>;
    if (TERMINAL.has(body.status as string)) return body;

    if (now() >= deadline) {
      throw new CliError(
        `Run poll timed out after ${opts.durationMs}ms waiting for run ${runId} to reach a ` +
          `terminal state (last observed status: ${JSON.stringify(body.status)}).`,
      );
    }
    await sleep(intervalMs);
  }
}

/**
 * Count `SetChargingProfile` dispatches observed in a run's telemetry:
 * events whose `event_type` is `adapter.msg_received` and whose
 * `payload.action` is `SetChargingProfile` (adapters/ocpp16j/ocpp_messaging.ts,
 * `EventTypes.ADAPTER_MSG_RECEIVED`).
 *
 * Zero is a valid result, never an error — the caller prints it and exits 0.
 */
export function countScpDispatches(events: readonly Record<string, unknown>[]): number {
  let count = 0;
  for (const ev of events) {
    if (ev?.event_type !== "adapter.msg_received") continue;
    const payload = ev.payload as Record<string, unknown> | undefined;
    if (payload && payload.action === "SetChargingProfile") count++;
  }
  return count;
}

// ── Audit pack zip reading ───────────────────────────────────────────────────

export interface AuditPackContents {
  runManifest: Record<string, unknown>;
  hasScorecard: boolean;
}

/**
 * Read `run_manifest.json` (and note whether `metrics/scorecard.json` is
 * present) out of a downloaded `audit_pack_<runId>.zip`, without extracting
 * the whole archive to disk. Uses `yauzl`, an existing project dependency —
 * no new package installed (threat T-44-SC).
 */
export async function readAuditPackZip(zipPath: string): Promise<AuditPackContents> {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error("yauzl.open returned no zipfile"));
      let manifestBuf: Buffer | null = null;
      let hasScorecard = false;

      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        if (entry.fileName.endsWith("run_manifest.json")) {
          zipfile.openReadStream(entry, (streamErr, stream) => {
            if (streamErr || !stream) return reject(streamErr ?? new Error("no stream"));
            const chunks: Buffer[] = [];
            stream.on("data", (chunk: Buffer) => chunks.push(chunk));
            stream.on("end", () => {
              manifestBuf = Buffer.concat(chunks);
              zipfile.readEntry();
            });
            stream.on("error", reject);
          });
          return;
        }
        if (entry.fileName.endsWith("metrics/scorecard.json")) {
          hasScorecard = true;
        }
        zipfile.readEntry();
      });
      zipfile.on("error", reject);
      zipfile.on("end", () => {
        if (!manifestBuf) {
          reject(new Error(`run_manifest.json not found inside ${zipPath}`));
          return;
        }
        try {
          const runManifest = JSON.parse((manifestBuf as Buffer).toString("utf-8")) as Record<string, unknown>;
          resolvePromise({ runManifest, hasScorecard });
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
  });
}

// ── Task 3: --preflight over the real emitted partner CSMS scenarios ────────

export interface ScenarioPreflightContext {
  /** The pinned pool, in array order (`pool[i]` is the identity for `vcn_i`). */
  poolIdentities?: readonly string[] | null;
  /** Charge-box-identity -> secret. Never logged. */
  credentialStore?: Readonly<Record<string, string>> | null;
}

export interface ScenarioPreflightResult {
  ok: boolean;
  /** Human-readable, names the field and observed value/count — never a host, identity or secret. */
  failures: string[];
  identityCount: number;
  credentialsChecked: number;
  credentialsMissing: number;
}

/**
 * Read-only field-level check over one emitted partner CSMS scenario document
 * (`tools/partner-csms-registrar.ts` lines ~1296-1352 is the shape this mirrors).
 * Touches no network. Never prints a hostname, a charge box identity, or a
 * secret — only counts, key names (`vcn_0`, ...), and schemes.
 */
export function checkScenarioPreflight(
  doc: unknown,
  fileLabel: string,
  context: ScenarioPreflightContext = {},
): ScenarioPreflightResult {
  const d = doc as Record<string, any>;
  const failures: string[] = [];

  const nominalVoltage = d?.model?.nominal_voltage_v;
  if (nominalVoltage !== 240) {
    failures.push(
      `${fileLabel}: model.nominal_voltage_v expected 240, got ${JSON.stringify(nominalVoltage)}`,
    );
  }

  const optionsVoltage = d?.adapter?.options?.voltage_v;
  if (optionsVoltage !== 240) {
    failures.push(
      `${fileLabel}: adapter.options.voltage_v expected 240, got ${JSON.stringify(optionsVoltage)}`,
    );
  }

  const auth = d?.adapter?.options?.auth;
  if (auth !== "basic") {
    failures.push(`${fileLabel}: adapter.options.auth expected "basic", got ${JSON.stringify(auth)}`);
  }

  const overrides: Record<string, string> | undefined =
    d?.adapter?.options?.cbid_overrides && typeof d.adapter.options.cbid_overrides === "object"
      ? d.adapter.options.cbid_overrides
      : undefined;
  const overrideKeys = overrides ? Object.keys(overrides) : [];
  const identityCount = overrideKeys.length;
  const expectedCount = d?.vcn_cohort?.count;

  if (typeof expectedCount !== "number" || identityCount !== expectedCount) {
    failures.push(
      `${fileLabel}: adapter.options.cbid_overrides has ${identityCount} keys but vcn_cohort.count ` +
        `is ${JSON.stringify(expectedCount)} — a shortfall of ` +
        `${typeof expectedCount === "number" ? expectedCount - identityCount : "unknown"}`,
    );
  } else if (overrides) {
    for (let i = 0; i < expectedCount; i++) {
      const key = `vcn_${i}`;
      if (!(key in overrides)) {
        failures.push(`${fileLabel}: adapter.options.cbid_overrides is missing key "${key}"`);
      }
    }
  }

  if (context.poolIdentities && overrides && typeof expectedCount === "number") {
    for (let i = 0; i < expectedCount; i++) {
      const key = `vcn_${i}`;
      if (overrides[key] !== context.poolIdentities[i]) {
        failures.push(
          `${fileLabel}: adapter.options.cbid_overrides["${key}"] does not match pool entry ${i} ` +
            "(1-based identity names carry pool array index + 1; see the off-by-one note in " +
            "tools/partner-csms-registrar.ts)",
        );
      }
    }
  }

  let csmsScheme: string | null = null;
  const csmsUrl = d?.adapter?.options?.csms_url;
  if (typeof csmsUrl === "string") {
    try {
      csmsScheme = new URL(csmsUrl).protocol;
    } catch {
      csmsScheme = null;
    }
  }
  if (csmsScheme !== "wss:") {
    failures.push(
      `${fileLabel}: adapter.options.csms_url scheme expected "wss:", got ` +
        `${JSON.stringify(csmsScheme)} (host is never printed)`,
    );
  }

  let credentialsChecked = 0;
  let credentialsMissing = 0;
  if (context.credentialStore && overrides) {
    for (const key of overrideKeys) {
      const identity = overrides[key];
      credentialsChecked++;
      const secret = context.credentialStore[identity];
      if (typeof secret !== "string" || secret.length === 0) credentialsMissing++;
    }
    if (credentialsMissing > 0) {
      failures.push(
        `${fileLabel}: ${credentialsMissing} of ${credentialsChecked} charge box identities have no ` +
          "usable secret in the credential store (identities not named here)",
      );
    }
  }

  return { ok: failures.length === 0, failures, identityCount, credentialsChecked, credentialsMissing };
}

/**
 * The two real emitted scenarios `--preflight` checks, and how many identities
 * each is expected to carry (mirrors `tools/partner-csms-registrar.ts`'s
 * `SCENARIO_SPECS`).
 */
const PREFLIGHT_FILES = [
  { fileName: "partner-csms-smoke-6vcn.yaml", expectedCount: 6 },
  { fileName: "partner-csms-fleet-50vcn.yaml", expectedCount: 50 },
] as const;

async function runPreflightCli(
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  let poolIdentities: string[] | null = null;
  if (existsSync(DEFAULT_POOL_FILE)) {
    try {
      poolIdentities = readPoolFile(DEFAULT_POOL_FILE);
    } catch (err) {
      stderr(`[partner-csms-run-driver] could not read pool file: ${(err as Error).message}\n`);
    }
  } else {
    stderr(
      `[partner-csms-run-driver] pool file ${DEFAULT_POOL_FILE} does not exist — skipping the pool-mapping ` +
        "check for both scenarios (identity count/name shape is still checked).\n",
    );
  }

  let credentialStore: Readonly<Record<string, string>> | null = null;
  const credentialsPath = resolveCredentialsPath();
  try {
    credentialStore = loadCredentialStore(credentialsPath);
  } catch (err) {
    stderr(
      `[partner-csms-run-driver] could not load the credential store at ${credentialsPath}: ` +
        `${(err as Error).message} — skipping the credential-coverage check.\n`,
    );
  }
  void env; // reserved for future env-driven overrides; not needed today

  let anyFail = false;
  for (const spec of PREFLIGHT_FILES) {
    const filePath = join(DEFAULT_SCENARIOS_DIR, spec.fileName);
    if (!existsSync(filePath)) {
      stderr(`[partner-csms-run-driver] preflight: ${filePath} does not exist — cannot check.\n`);
      anyFail = true;
      continue;
    }
    let doc: unknown;
    try {
      doc = parseYaml(readFileSync(filePath, "utf-8"));
    } catch (err) {
      stderr(`[partner-csms-run-driver] preflight: ${filePath} is not valid YAML: ${(err as Error).message}\n`);
      anyFail = true;
      continue;
    }
    const result = checkScenarioPreflight(doc, spec.fileName, { poolIdentities, credentialStore });
    if (result.ok) {
      stdout(
        `[partner-csms-run-driver] ${spec.fileName}: OK — nominal_voltage_v: 240, ${result.identityCount} ` +
          `identities, credentials checked: ${result.credentialsChecked}\n`,
      );
    } else {
      anyFail = true;
      for (const failure of result.failures) stderr(`[partner-csms-run-driver] PREFLIGHT FAIL: ${failure}\n`);
    }
  }

  return anyFail ? EXIT_FAILURE : EXIT_SUCCESS;
}

// ── Task 1: the run-driving CLI ─────────────────────────────────────────────

interface DriverConfig {
  baseUrl: string;
  scenarioFile: string;
  outDir: string;
  label?: string;
  csmsProduct?: string;
  csmsVersion?: string;
  environment?: string;
  seed?: number;
  concurrency: number;
  sessionWindowMs: number;
  importOnly: boolean;
}

const VALUE_FLAGS = new Set([
  "--base-url",
  "--scenario-file",
  "--label",
  "--csms-product",
  "--csms-version",
  "--environment",
  "--seed",
  "--concurrency",
  "--session-window-ms",
  "--out",
]);

const BOOLEAN_FLAGS = new Set(["--import-only", "--preflight", "--help"]);

interface ParsedArgs {
  values: Map<string, string>;
  flags: Set<string>;
}

function usage(): string {
  return `Usage: partner-csms-run-driver.ts --base-url <url> --scenario-file <path> --out <dir> [options]

Drives auth -> scenario import -> POST /api/runs -> poll -> audit pack ->
telemetry over HTTP, against whatever CSMS the scenario's own
adapter.options.csms_url names.

Required:
  --base-url <url>          VCN-BENCH server base URL (e.g. http://localhost:5099)
  --scenario-file <path>    Path to a partner-CSMS-shaped scenario YAML
  --out <dir>               Directory to write the retrieved audit pack to
                             (must NOT resolve inside a disclosure-guard root)

Options:
  --label <text>
  --csms-product <text>
  --csms-version <text>
  --environment <text>
  --seed <n>
  --concurrency <n>         Default 1
  --session-window-ms <n>   Default 600000 (10 min); pass 1800000 for 50-VCN
  --import-only             Stop after importing the scenario
  --preflight                Read-only field check over the two real emitted
                             partner CSMS scenarios (touches no network)
  --help                    Show this message

Credentials: ADMIN_USER / ADMIN_PASSWORD are read from the environment. Never
pass them as flags — a flag value can end up in a process list or shell history.
`;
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
    throw new CliError(`ERROR: unknown option: ${arg}\n${usage()}`);
  }

  return { values, flags };
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliError(`ERROR: ${flag} must be a positive integer, got "${raw}"`);
  }
  const n = Number.parseInt(raw, 10);
  if (n <= 0) {
    throw new CliError(`ERROR: ${flag} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function resolveDriverConfig(parsed: ParsedArgs): DriverConfig {
  const baseUrl = parsed.values.get("--base-url");
  const scenarioFile = parsed.values.get("--scenario-file");
  const outDir = parsed.values.get("--out");
  if (!baseUrl) throw new CliError("ERROR: --base-url is required");
  if (!scenarioFile) throw new CliError("ERROR: --scenario-file is required");
  if (!outDir) throw new CliError("ERROR: --out is required");

  const sessionWindowMsRaw = parsed.values.get("--session-window-ms");
  const sessionWindowMs =
    sessionWindowMsRaw !== undefined ? parsePositiveInt("--session-window-ms", sessionWindowMsRaw) : 600_000;

  const concurrencyRaw = parsed.values.get("--concurrency");
  const concurrency = concurrencyRaw !== undefined ? parsePositiveInt("--concurrency", concurrencyRaw) : 1;

  const seedRaw = parsed.values.get("--seed");
  const seed = seedRaw !== undefined ? Number.parseInt(seedRaw, 10) : undefined;
  if (seedRaw !== undefined && Number.isNaN(seed)) {
    throw new CliError(`ERROR: --seed must be an integer, got "${seedRaw}"`);
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    scenarioFile,
    outDir,
    label: parsed.values.get("--label"),
    csmsProduct: parsed.values.get("--csms-product"),
    csmsVersion: parsed.values.get("--csms-version"),
    environment: parsed.values.get("--environment"),
    seed,
    concurrency,
    sessionWindowMs,
    importOnly: parsed.flags.has("--import-only"),
  };
}

async function runDriver(
  config: DriverConfig,
  fetchImpl: FetchLike,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  assertOutDirAllowed(config.outDir);
  mkdirSync(config.outDir, { recursive: true });

  const adminUser = env.ADMIN_USER;
  const adminPassword = env.ADMIN_PASSWORD;
  if (!adminUser || !adminPassword) {
    throw new CliError(
      "ADMIN_USER and ADMIN_PASSWORD must both be set in the environment (see .env.example). " +
        "Never pass credentials as flags.",
    );
  }

  stderr(`[partner-csms-run-driver] logging in as ${adminUser}\n`);
  const loginRes = await fetchImpl(`${config.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: adminUser, password: adminPassword }),
  });
  if (!loginRes.ok) {
    throw new CliError(`Login failed: POST /api/auth/login returned HTTP ${loginRes.status}.`);
  }
  const loginBody = (await loginRes.json()) as { token?: string };
  const token = loginBody.token;
  if (!token) throw new CliError("Login response had no token");

  const rawYaml = readFileSync(config.scenarioFile, "utf-8");
  const parsedDoc = parseYaml(rawYaml);
  const overriddenDoc = applyPhase44Overrides(parsedDoc, {
    sessionWindowMs: config.sessionWindowMs,
    fileLabel: config.scenarioFile,
  });
  const overriddenYaml = stringifyYaml(overriddenDoc, { lineWidth: 0 });

  const scenarioId = await importScenario(
    config.baseUrl,
    token,
    {
      name: typeof overriddenDoc.name === "string" ? overriddenDoc.name : "partner-csms-run-driver-scenario",
      description:
        typeof overriddenDoc.description === "string" ? overriddenDoc.description : undefined,
      yamlContent: overriddenYaml,
      tags: ["phase-44", "partner-csms-validation"],
    },
    fetchImpl,
  );
  stdout(`[partner-csms-run-driver] imported scenario ${scenarioId}\n`);

  if (config.importOnly) {
    stdout("[partner-csms-run-driver] --import-only: stopping after scenario import.\n");
    return EXIT_SUCCESS;
  }

  const csmsUrl = overriddenDoc?.adapter?.options?.csms_url;

  const createBody: Record<string, unknown> = {
    scenarioId,
    csmsUrl,
    concurrency: config.concurrency,
  };
  if (config.seed !== undefined) createBody.seed = config.seed;
  if (config.label) createBody.label = config.label;
  if (config.csmsProduct) createBody.csmsProduct = config.csmsProduct;
  if (config.csmsVersion) createBody.csmsVersion = config.csmsVersion;
  if (config.environment) createBody.environment = config.environment;

  const createRes = await fetchImpl(`${config.baseUrl}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(createBody),
  });
  if (createRes.status === 409) {
    const body = (await createRes.json().catch(() => null)) as
      | { error?: { details?: { activeRunId?: string } } }
      | null;
    const activeRunId = body?.error?.details?.activeRunId ?? "unknown";
    throw new CliError(
      `POST /api/runs returned 409 RUN_IN_PROGRESS — another run (${activeRunId}) is already ` +
        "active. Not retrying, not queuing.",
    );
  }
  if (!createRes.ok) {
    const text = await safeReadText(createRes);
    throw new CliError(`POST /api/runs failed with HTTP ${createRes.status}. ${text}`);
  }
  const createJson = (await createRes.json()) as { runId: string };
  const runId = createJson.runId;
  stdout(`[partner-csms-run-driver] run created: ${runId}\n`);

  const finalRun = await pollRunToCompletion(config.baseUrl, token, runId, {
    fetchImpl,
    durationMs: config.sessionWindowMs + 10 * 60 * 1000,
  });
  stdout(`[partner-csms-run-driver] run ${runId} reached terminal status: ${finalRun.status}\n`);

  const buildRes = await fetchImpl(`${config.baseUrl}/api/runs/${runId}/build-audit-pack`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!buildRes.ok) {
    const text = await safeReadText(buildRes);
    throw new CliError(`build-audit-pack failed with HTTP ${buildRes.status}. ${text}`);
  }

  const packRes = await fetchImpl(`${config.baseUrl}/api/runs/${runId}/audit-pack`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!packRes.ok) {
    throw new CliError(`audit-pack retrieval failed with HTTP ${packRes.status}`);
  }
  const packBuffer = Buffer.from(await packRes.arrayBuffer());
  const packPath = join(config.outDir, `audit_pack_${runId}.zip`);
  writeFileSync(packPath, packBuffer);
  stdout(`[partner-csms-run-driver] audit pack written to ${packPath}\n`);

  const telemetryRes = await fetchImpl(`${config.baseUrl}/api/runs/${runId}/telemetry`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!telemetryRes.ok) {
    throw new CliError(`telemetry retrieval failed with HTTP ${telemetryRes.status}`);
  }
  const telemetryBody = (await telemetryRes.json()) as { events?: Record<string, unknown>[] };
  const scpCount = countScpDispatches(telemetryBody.events ?? []);
  stdout(`[partner-csms-run-driver] SetChargingProfile dispatch count: ${scpCount}\n`);

  const { runManifest, hasScorecard } = await readAuditPackZip(packPath);
  const manifest = runManifest as Record<string, any>;
  stdout(`[partner-csms-run-driver] execution.status: ${JSON.stringify(manifest?.execution?.status)}\n`);
  stdout(`[partner-csms-run-driver] measured: ${JSON.stringify(manifest?.measured)}\n`);
  stdout(`[partner-csms-run-driver] operator_declared: ${JSON.stringify(manifest?.operator_declared)}\n`);
  stdout(
    `[partner-csms-run-driver] site_limit_injection.status: ` +
      `${JSON.stringify(manifest?.site_limit_injection?.status ?? null)}\n`,
  );
  stdout(`[partner-csms-run-driver] metrics/scorecard.json present in pack: ${hasScorecard}\n`);

  return EXIT_SUCCESS;
}

// ── main ─────────────────────────────────────────────────────────────────────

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
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof CliError) {
      stderr(`${err.message}\n`);
      return err.exitCode;
    }
    throw err;
  }

  if (parsed.flags.has("--help")) {
    stdout(usage());
    return EXIT_SUCCESS;
  }

  try {
    if (parsed.flags.has("--preflight")) {
      return await runPreflightCli(env, stdout, stderr);
    }
    const config = resolveDriverConfig(parsed);
    return await runDriver(config, fetchImpl, env, stdout, stderr);
  } catch (err) {
    if (err instanceof CliError) {
      stderr(`${err.message}\n`);
      return err.exitCode;
    }
    stderr(`[partner-csms-run-driver] unexpected error: ${(err as Error).message}\n`);
    return EXIT_FAILURE;
  }
}

// Run only when invoked directly, so importing this module in a test is inert.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main(process.argv.slice(2), process.env));
}
