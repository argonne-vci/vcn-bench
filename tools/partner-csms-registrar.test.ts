// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 43 Plan 04 — Vitest coverage for tools/partner-csms-registrar.ts
//
// Exercises the registrar's argument, environment and pool contract — everything
// that must be correct BEFORE the tool is allowed to talk to a partner's
// production system.
//
// All tests run OFFLINE and with NO `.env`:
//   - `resolveConfig` is a pure function; every env case injects a plain object
//     and never touches the real `process.env`.
//   - Exit-code cases use `spawnSync` against the CLI with a scrubbed env.
//   - A `fetch` spy that throws on invocation guards every failure path.
//
// SEC-08 note: no real charge box identity and no real prefix may appear in this
// file. The fixture prefix below is generated at run time precisely so that it
// cannot be a literal.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { randomBytes } from "node:crypto";
import { parse as parseYaml } from "yaml";
// scenario/validator.js is JS with no .d.ts shim, and deliberately stays that
// way: adding one makes the matching @ts-expect-error at server/bridge.ts:31
// redundant, and `npm run check` fails on an unused directive. server/ is out
// of scope for this plan, so this file suppresses locally, exactly as bridge.ts
// does. The directive must touch the import line — a comment between them makes
// it suppress the comment instead, and then it reports as unused.
// @ts-expect-error — JS module without type declarations
import { validateScenario } from "../scenario/validator.js";

import {
  emitScenarios,
  SCENARIO_SPECS,
  resolveConfig,
  generatePool,
  loadOrGeneratePool,
  atomicWrite,
  writeCredentialStore,
  listChargers,
  createCharger,
  main,
  REQUIRED_ENV_VARS,
  CliError,
  type ResolvedConfig,
  type FetchLike,
} from "./partner-csms-registrar.js";

const SCRIPT_PATH = resolve(process.cwd(), "tools/partner-csms-registrar-cli.ts");

// Generated per run so it can never be a literal in a tracked file (SEC-08).
const FIXTURE_PREFIX = `FIXTUREPFX${randomBytes(4).toString("hex").toUpperCase()}`;

/** A complete, valid env — individual tests delete keys from a copy of this. */
function validEnv(): Record<string, string> {
  return {
    PARTNER_CSMS_ORG_ID: "org-fixture",
    PARTNER_CSMS_PROJECT_ID: "proj-fixture",
    PARTNER_CSMS_ORG_CODE: "code-fixture",
    PARTNER_CSMS_CBID_PREFIX: FIXTURE_PREFIX,
  };
}

/** Env for a spawned CLI with every PARTNER_CSMS_* key stripped. */
function scrubbedProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PARTNER_CSMS_")) delete env[key];
  }
  return env;
}

function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("npx", ["tsx", SCRIPT_PATH, ...args], {
    encoding: "utf8",
    env: { ...scrubbedProcessEnv(), ...extraEnv },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

// ── Task 2: environment resolution and argument contract ─────────────────────

describe("partner-csms-registrar — required environment resolution", () => {
  // A fetch spy that throws guards every case in this block: none of these
  // paths may reach the network. Restored in afterEach.
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = (() => {
      throw new Error("network access attempted during an offline test");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("missing env: no variables and no flags names every required variable in fixed order", () => {
    let message = "";
    try {
      resolveConfig({}, []);
      throw new Error("resolveConfig must throw when every required variable is missing");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      message = (err as Error).message;
    }

    // Fixed order makes the message diff-stable across runs.
    const positions = REQUIRED_ENV_VARS.map((name) => message.indexOf(name));
    expect(positions.every((p) => p >= 0), `all names present in: ${message}`).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(REQUIRED_ENV_VARS[0]).toBe("PARTNER_CSMS_ORG_ID");
    expect(REQUIRED_ENV_VARS[1]).toBe("PARTNER_CSMS_PROJECT_ID");
    expect(REQUIRED_ENV_VARS[2]).toBe("PARTNER_CSMS_ORG_CODE");
  });

  it("missing env: one set, the rest missing names exactly the missing ones", () => {
    const env = validEnv();
    delete (env as Record<string, string | undefined>).PARTNER_CSMS_PROJECT_ID;
    delete (env as Record<string, string | undefined>).PARTNER_CSMS_ORG_CODE;

    expect(() => resolveConfig(env, [])).toThrow(/PARTNER_CSMS_PROJECT_ID/);
    try {
      resolveConfig(env, []);
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toMatch(/PARTNER_CSMS_PROJECT_ID/);
      expect(message).toMatch(/PARTNER_CSMS_ORG_CODE/);
      // The one that IS set must not be reported as missing.
      expect(message).not.toMatch(/PARTNER_CSMS_ORG_ID/);
    }
  });

  it("missing env: an empty-string variable is treated as missing, not as a valid empty value", () => {
    const env = { ...validEnv(), PARTNER_CSMS_ORG_CODE: "" };
    expect(() => resolveConfig(env, [])).toThrow(/PARTNER_CSMS_ORG_CODE/);
  });

  it("missing env: a whitespace-only variable is treated as missing", () => {
    const env = { ...validEnv(), PARTNER_CSMS_ORG_CODE: "   " };
    expect(() => resolveConfig(env, [])).toThrow(/PARTNER_CSMS_ORG_CODE/);
  });

  it("resolves every required variable when all are present", () => {
    const config = resolveConfig(validEnv(), []);
    expect(config.orgId).toBe("org-fixture");
    expect(config.projectId).toBe("proj-fixture");
    expect(config.orgCode).toBe("code-fixture");
    expect(config.cbidPrefix).toBe(FIXTURE_PREFIX);
  });

  it("trims surrounding whitespace from a resolved value", () => {
    const config = resolveConfig({ ...validEnv(), PARTNER_CSMS_ORG_ID: "  org-fixture  " }, []);
    expect(config.orgId).toBe("org-fixture");
  });

  it("a flag beats an environment variable, and the result does not depend on argv order", () => {
    const env = validEnv();
    const a = resolveConfig(env, ["--org-id", "org-from-flag", "--project-id", "proj-from-flag"]);
    const b = resolveConfig(env, ["--project-id", "proj-from-flag", "--org-id", "org-from-flag"]);

    expect(a.orgId).toBe("org-from-flag");
    expect(a.projectId).toBe("proj-from-flag");
    // Deterministic: the opposite argv order resolves identically.
    expect(b).toEqual(a);
  });

  it("resolves optional file paths to documented defaults when unset", () => {
    const config = resolveConfig(validEnv(), []);
    expect(config.poolFile).toMatch(/partner-csms-pool\.json$/);
    expect(config.credentialsFile).toMatch(/csms-credentials\.json$/);
  });
});

describe("partner-csms-registrar — argument contract", () => {
  it("dry-run and verify-only together are rejected, naming both flags", () => {
    try {
      resolveConfig(validEnv(), ["--dry-run", "--verify-only"]);
      throw new Error("combining --dry-run and --verify-only must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as Error).message).toMatch(/--dry-run/);
      expect((err as Error).message).toMatch(/--verify-only/);
    }
  });

  it("dry-run and verify-only are rejected before the required variables are even checked", () => {
    // Empty env: if the mutual-exclusion check did not run first, this would
    // fail with a missing-variable message instead.
    expect(() => resolveConfig({}, ["--dry-run", "--verify-only"])).toThrow(/--verify-only/);
  });

  it("an unknown flag is rejected, naming the flag", () => {
    try {
      resolveConfig(validEnv(), ["--not-a-real-flag"]);
      throw new Error("an unknown flag must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as Error).message).toMatch(/--not-a-real-flag/);
    }
  });

  it("a value-taking flag with no value is rejected", () => {
    expect(() => resolveConfig(validEnv(), ["--org-id"])).toThrow(/--org-id/);
  });

  it("parses the teardown and confirm flags (behaviour lands in plan 43-07)", () => {
    const config = resolveConfig(validEnv(), ["--teardown", "--confirm"]);
    expect(config.teardown).toBe(true);
    expect(config.confirm).toBe(true);
  });

  it("help short-circuits before any required-variable check", () => {
    const config = resolveConfig({}, ["--help"]);
    expect(config.help).toBe(true);
  });

  it("--limit: absent resolves to null", () => {
    const config = resolveConfig(validEnv(), []);
    expect(config.limit).toBeNull();
  });

  it("--limit: a valid value resolves to a number", () => {
    const config = resolveConfig(validEnv(), ["--limit", "6"]);
    expect(config.limit).toBe(6);
  });

  it("--limit: has no environment-variable fallback — only the flag is honoured", () => {
    const config = resolveConfig({ ...validEnv(), PARTNER_CSMS_LIMIT: "6" } as Record<string, string>, []);
    expect(config.limit).toBeNull();
  });

  it.each(["0", "-1", "2.5", "abc"])("--limit %s is rejected, naming --limit and the value", (bad) => {
    try {
      resolveConfig(validEnv(), ["--limit", bad]);
      throw new Error(`--limit ${bad} must throw`);
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as Error).message).toMatch(/--limit/);
      expect((err as Error).message).toContain(bad);
    }
  });

  it("--limit as the last argument with no value throws the value-taking-flag error, naming --limit", () => {
    expect(() => resolveConfig(validEnv(), ["--limit"])).toThrow(/--limit/);
  });

  it("--limit combined with --teardown is rejected, naming both flags", () => {
    try {
      resolveConfig(validEnv(), ["--limit", "6", "--teardown"]);
      throw new Error("--limit with --teardown must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as Error).message).toMatch(/--limit/);
      expect((err as Error).message).toMatch(/--teardown/);
    }
  });

  it("--limit combined with --emit-scenarios is rejected, naming both flags", () => {
    try {
      resolveConfig(validEnv(), ["--limit", "6", "--emit-scenarios"]);
      throw new Error("--limit with --emit-scenarios must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as Error).message).toMatch(/--limit/);
      expect((err as Error).message).toMatch(/--emit-scenarios/);
    }
  });

  it("--limit is allowed together with --dry-run", () => {
    const config = resolveConfig(validEnv(), ["--limit", "6", "--dry-run"]);
    expect(config.limit).toBe(6);
    expect(config.dryRun).toBe(true);
  });

  it("--limit is allowed together with --verify-only", () => {
    const config = resolveConfig(validEnv(), ["--limit", "6", "--verify-only"]);
    expect(config.limit).toBe(6);
    expect(config.verifyOnly).toBe(true);
  });
});

describe("partner-csms-registrar — CLI exit codes", () => {
  it(
    "dry-run plus verify-only exits 1 with both flag names on stderr",
    () => {
      const result = runCli(["--dry-run", "--verify-only"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/--dry-run/);
      expect(result.stderr).toMatch(/--verify-only/);
    },
    60_000,
  );

  it(
    "no required variables exits 1 and names them",
    () => {
      const result = runCli([]);
      expect(result.status).toBe(1);
      for (const name of REQUIRED_ENV_VARS) {
        expect(result.stderr).toContain(name);
      }
    },
    60_000,
  );

  it(
    "help exits 0 and documents all four exit codes",
    () => {
      const result = runCli(["--help"]);
      expect(result.status).toBe(0);
      const combined = result.stdout + result.stderr;
      expect(combined).toMatch(/0\s*=\s*success/);
      expect(combined).toMatch(/1\s*=\s*bad args/);
      expect(combined).toMatch(/2\s*=\s*.*verification failed/);
      expect(combined).toMatch(/3\s*=\s*idempotency check failed/);
    },
    60_000,
  );

  it(
    "help documents --limit",
    () => {
      const result = runCli(["--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--limit");
    },
    60_000,
  );

  it(
    "echoes the resolved organization and project identifiers to stderr before any work",
    () => {
      const result = runCli(["--dry-run"], {
        PARTNER_CSMS_ORG_ID: "org-fixture",
        PARTNER_CSMS_PROJECT_ID: "proj-fixture",
        PARTNER_CSMS_ORG_CODE: "code-fixture",
        PARTNER_CSMS_CBID_PREFIX: FIXTURE_PREFIX,
      });
      expect(result.stderr).toContain("org-fixture");
      expect(result.stderr).toContain("proj-fixture");
    },
    60_000,
  );
});

// ── Task 3: pool generation and atomic writes ────────────────────────────────

describe("partner-csms-registrar — pool generation", () => {
  it("pool: generates exactly the requested number of distinct identities, deterministically", () => {
    const first = generatePool(FIXTURE_PREFIX, 50);
    const second = generatePool(FIXTURE_PREFIX, 50);

    expect(first).toHaveLength(50);
    expect(new Set(first).size).toBe(50);
    expect(second).toEqual(first);
  });

  it("pool: identities are zero-padded to three digits and ascend from 001", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    expect(pool[0]).toBe(`${FIXTURE_PREFIX}_001`);
    expect(pool[5]).toBe(`${FIXTURE_PREFIX}_006`);
    expect(pool[49]).toBe(`${FIXTURE_PREFIX}_050`);
  });

  it("pool: the first six identities of the 50-pool are the 6-VCN scenario's pool (D-12)", () => {
    const fifty = generatePool(FIXTURE_PREFIX, 50);
    const six = generatePool(FIXTURE_PREFIX, 6);
    expect(fifty.slice(0, 6)).toEqual(six);
  });

  it("pool: the staged 6-then-44 registration sequence is idempotent offline, and matches D-12's pinning (D-01a)", async () => {
    // A dedicated sentinel prefix, obviously fake, isolated from FIXTURE_PREFIX
    // so this simulation's identities can never be mistaken for a real one
    // (SEC-08) even outside this test file.
    const stagePrefix = `TESTPREFIX${randomBytes(4).toString("hex").toUpperCase()}`;
    const stagePool = generatePool(stagePrefix, 50);

    const sandbox = mkdtempSync(join(tmpdir(), "partner-csms-registrar-test-"));
    try {
      const poolPath = join(sandbox, "partner-csms-pool.json");
      const credentialsPath = join(sandbox, "partner-csms-credentials.json");
      const argv = [
        "--pool-file",
        poolPath,
        "--credentials-file",
        credentialsPath,
        "--cbid-prefix",
        stagePrefix,
      ];
      const env = envWithBaseUrl();
      const fake = fakeSequentialRemote([]);

      // Stage 1: --limit 6 against an empty remote creates exactly the first
      // six pool identities — byte-identical to what the 6-VCN scenario's
      // cbid_overrides pins. cbid_overrides[vcn_N] === pool[N] with no shift
      // (see the off-by-one guard in the scenario-yaml suite), so "the first
      // six of the pool" and "what the 6-VCN scenario registers" are the same
      // assertion.
      const stage1 = await runMain([...argv, "--limit", "6"], env, fake.rec.fetchImpl);
      expect(stage1.code).toBe(0);
      expect(fake.createdOrder).toEqual(stagePool.slice(0, 6));
      expect(fake.createdOrder).toEqual(generatePool(stagePrefix, 6));

      // Stage 2: the SAME remote (now holding the 6 stage 1 created), no
      // --limit -> the remaining 44 are created, none of them a repeat.
      const stage2 = await runMain(argv, env, fake.rec.fetchImpl);
      expect(stage2.code).toBe(0);
      expect(stage2.stdout).toBe("6 already present, 44 created\n");
      const stage2Creates = fake.createdOrder.slice(6);
      expect(stage2Creates).toHaveLength(44);
      for (const id of stagePool.slice(0, 6)) {
        expect(stage2Creates, `${id} from stage 1 must never be recreated in stage 2`).not.toContain(id);
      }

      // Stage 3 (idempotency): run the stage-2 invocation again against a
      // remote now holding all 50 -> nothing more is created.
      const stage3 = await runMain(argv, env, fake.rec.fetchImpl);
      expect(stage3.code).toBe(0);
      expect(stage3.stdout).toBe("50 already present, 0 created\n");
      expect(fake.createAttempts).toHaveLength(50); // unchanged since stage 2

      // Creates are issued in pool order across the whole run, and the
      // recorder never observed two in flight at once — the existing
      // "never Promise.all" contract is not quietly broken by the --limit
      // slice, which is what makes Open Question 3's rate-limit observation
      // meaningful.
      expect(fake.createdOrder).toEqual(stagePool);
      expect(fake.createAttempts).toEqual(stagePool);
      expect(fake.maxConcurrent).toBe(1);

      // The pool FILE is still 50 identities, never shrunk by --limit.
      const persisted = JSON.parse(readFileSync(poolPath, "utf8"));
      expect(persisted).toHaveLength(50);
      expect(persisted).toEqual(stagePool);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("pool: a size of 0 throws naming the shortfall", () => {
    expect(() => generatePool(FIXTURE_PREFIX, 0)).toThrow(/0/);
  });

  it("pool: a negative or non-integer size throws", () => {
    expect(() => generatePool(FIXTURE_PREFIX, -1)).toThrow();
    expect(() => generatePool(FIXTURE_PREFIX, 2.5)).toThrow();
  });

  it("pool: an empty prefix throws rather than minting identities with no prefix", () => {
    expect(() => generatePool("", 50)).toThrow();
    expect(() => generatePool("   ", 50)).toThrow();
  });
});

describe("partner-csms-registrar — pool file persistence", () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-registrar-test-"));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("pool: generates and writes the pool when the file is absent", () => {
    const poolPath = join(sandbox, "nested", "partner-csms-pool.json");
    const pool = loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50);

    expect(pool).toEqual(generatePool(FIXTURE_PREFIX, 50));
    expect(existsSync(poolPath)).toBe(true);
    expect(JSON.parse(readFileSync(poolPath, "utf8"))).toEqual(pool);
  });

  it("pool: returns the existing pool when the file is present and well-formed", () => {
    const poolPath = join(sandbox, "partner-csms-pool.json");
    const existing = generatePool(FIXTURE_PREFIX, 50);
    writeFileSync(poolPath, JSON.stringify(existing));

    expect(loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50)).toEqual(existing);
  });

  it("pool: a short existing pool throws naming both numbers rather than topping it up", () => {
    const poolPath = join(sandbox, "partner-csms-pool.json");
    writeFileSync(poolPath, JSON.stringify(generatePool(FIXTURE_PREFIX, 6)));

    let message = "";
    try {
      loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50);
      throw new Error("a short pool must throw");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/\b6\b/);
    expect(message).toMatch(/\b50\b/);

    // And it must NOT have been silently extended on disk.
    expect(JSON.parse(readFileSync(poolPath, "utf8"))).toHaveLength(6);
  });

  it("pool: a malformed pool file throws naming the path", () => {
    const poolPath = join(sandbox, "partner-csms-pool.json");
    writeFileSync(poolPath, "not json");
    expect(() => loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50)).toThrow(poolPath);
  });

  it("pool: a pool file that is valid JSON but not an array of strings throws naming the path", () => {
    const poolPath = join(sandbox, "partner-csms-pool.json");
    writeFileSync(poolPath, JSON.stringify({ not: "an array" }));
    expect(() => loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50)).toThrow(poolPath);

    writeFileSync(poolPath, JSON.stringify(["ok", 42]));
    expect(() => loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50)).toThrow(poolPath);
  });

  it("pool: a pool file with duplicate identities throws", () => {
    const poolPath = join(sandbox, "partner-csms-pool.json");
    const dupes = generatePool(FIXTURE_PREFIX, 50);
    dupes[49] = dupes[0];
    writeFileSync(poolPath, JSON.stringify(dupes));
    expect(() => loadOrGeneratePool(poolPath, FIXTURE_PREFIX, 50)).toThrow(/duplicate/i);
  });
});

describe("partner-csms-registrar — atomic writes", () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-registrar-test-"));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("leaves the destination's prior content intact when the write callback throws", () => {
    const dest = join(sandbox, "pool.json");
    writeFileSync(dest, "ORIGINAL");

    // The callback WRITES the temp file and only then throws. Throwing before
    // writing would make the cleanup assertion below vacuous — verified by
    // mutation testing: with an early throw, deleting the helper's cleanup
    // entirely still left this test green. This reproduces the real failure
    // (a crash part-way through a write) rather than its easy cousin.
    let tmpSeen = "";
    expect(() =>
      atomicWrite(dest, (tmpPath) => {
        tmpSeen = tmpPath;
        writeFileSync(tmpPath, "HALF-WRITTEN");
        throw new Error("boom");
      }),
    ).toThrow(/boom/);

    expect(readFileSync(dest, "utf8")).toBe("ORIGINAL");
    expect(tmpSeen, "the callback must have been handed a temp path").not.toBe("");
    expect(existsSync(tmpSeen), "the staged temp file must be cleaned up").toBe(false);
    // No temp sibling may survive a failed write.
    expect(readdirSync(sandbox).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
  });

  it("stages into a sibling of the destination, so the rename cannot cross filesystems", () => {
    const dest = join(sandbox, "pool.json");
    let tmpSeen = "";
    atomicWrite(dest, (tmpPath) => {
      tmpSeen = tmpPath;
      writeFileSync(tmpPath, "NEW");
    });
    // A rename across filesystems is not atomic, so the temp file must live in
    // the destination's own directory — never in os.tmpdir().
    expect(resolve(tmpSeen, "..")).toBe(resolve(dest, ".."));
  });

  it("leaves no temp sibling behind on a successful write", () => {
    const dest = join(sandbox, "pool.json");
    atomicWrite(dest, (tmpPath) => writeFileSync(tmpPath, "NEW"));

    expect(readFileSync(dest, "utf8")).toBe("NEW");
    expect(readdirSync(sandbox).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
  });

  it("creates the destination directory when it does not exist", () => {
    const dest = join(sandbox, "a", "b", "pool.json");
    atomicWrite(dest, (tmpPath) => writeFileSync(tmpPath, "NEW"));
    expect(readFileSync(dest, "utf8")).toBe("NEW");
  });

  it("writes the credential store with mode 0600", () => {
    const dest = join(sandbox, "partner-csms-credentials.json");
    writeCredentialStore(dest, { [`${FIXTURE_PREFIX}_001`]: "fixture-password" });

    expect(statSync(dest).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({
      [`${FIXTURE_PREFIX}_001`]: "fixture-password",
    });
  });

  it("never widens the credential store's mode on rewrite", () => {
    const dest = join(sandbox, "partner-csms-credentials.json");
    writeCredentialStore(dest, { [`${FIXTURE_PREFIX}_001`]: "a" });
    writeCredentialStore(dest, { [`${FIXTURE_PREFIX}_001`]: "b" });
    expect(statSync(dest).mode & 0o777).toBe(0o600);
  });
});

// ── Plan 43-06 shared harness: a recorded, offline `fetchImpl` ───────────────
//
// Every network-shaped test below drives an INJECTED `fetchImpl`. In addition,
// each block replaces the real `globalThis.fetch` with a thrower, so a code
// path that forgets to use the injected client fails the suite instead of
// reaching a partner's production endpoint. That is the plan's
// "no test reaches the network" gate, asserted rather than assumed.

/** Not a real host: `.invalid` is reserved by RFC 2606 and never resolves. */
const FIXTURE_BASE_URL = "http://registrar.test.invalid";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

interface Recorder {
  fetchImpl: FetchLike;
  calls: RecordedCall[];
  /** Calls whose method mutates remote state. */
  writes: RecordedCall[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Wrap a handler so every request is recorded before the reply is produced. */
function recorder(handler: (call: RecordedCall) => Response | Promise<Response>): Recorder {
  const calls: RecordedCall[] = [];
  const rec: Recorder = {
    calls,
    get writes() {
      return calls.filter((c) => c.method !== "GET" && c.method !== "HEAD");
    },
    fetchImpl: async (url, init) => {
      const call: RecordedCall = {
        url,
        method: (init?.method ?? "GET").toUpperCase(),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : undefined,
      };
      calls.push(call);
      return handler(call);
    },
  };
  return rec;
}

/** A fetchImpl that fails the test if it is ever called. */
function neverCalled(): Recorder {
  return recorder(() => {
    throw new Error("fetchImpl must not be called on this path");
  });
}

function envWithBaseUrl(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...validEnv(),
    PARTNER_CSMS_API_BASE_URL: FIXTURE_BASE_URL,
    PARTNER_CSMS_API_KEY: "vb_fixture-key",
    ...extra,
  };
}

function configWith(extraEnv: Record<string, string> = {}, argv: string[] = []): ResolvedConfig {
  return resolveConfig(envWithBaseUrl(extraEnv), argv);
}

/** The vendor's list envelope, built from identities. */
function listEnvelope(identities: readonly string[], extra: Record<string, unknown> = {}) {
  return {
    success: true,
    message: "ok",
    charge_boxes: identities.map((id) => ({ charge_box_id: id })),
    ...extra,
  };
}

/** Replace the real fetch with a thrower for the lifetime of a describe block. */
function forbidRealFetch(): void {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (() => {
      throw new Error("network access attempted during an offline test");
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

// ── Task 1: typed REST client with fail-closed response validation ───────────

describe("partner-csms-registrar — REST client: list response validation", () => {
  forbidRealFetch();

  it("client: returns the set of remote identities from a well-formed envelope", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 3);
    const rec = recorder(() => jsonResponse(listEnvelope(pool)));

    const remote = await listChargers(configWith(), rec.fetchImpl);

    expect(remote).toBeInstanceOf(Set);
    expect([...remote].sort()).toEqual([...pool].sort());
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].method).toBe("GET");
    expect(rec.calls[0].url.startsWith(FIXTURE_BASE_URL)).toBe(true);
    expect(rec.calls[0].headers["x-organization-id"]).toBe("org-fixture");
    expect(rec.calls[0].headers["x-project-id"]).toBe("proj-fixture");
  });

  it("client: returns an empty set for an empty remote list, without throwing", async () => {
    const rec = recorder(() => jsonResponse(listEnvelope([])));
    const remote = await listChargers(configWith(), rec.fetchImpl);
    expect(remote.size).toBe(0);
  });

  it("response: a 500 aborts naming the status and the operation, and does not return", async () => {
    const rec = recorder(() => jsonResponse({ success: false }, 500));
    let returned: unknown = "NOT-THROWN";
    try {
      returned = await listChargers(configWith(), rec.fetchImpl);
      throw new Error("listChargers must throw on a 500");
    } catch (err) {
      expect((err as Error).message).toMatch(/500/);
      expect((err as Error).message).toMatch(/list/i);
    }
    expect(returned).toBe("NOT-THROWN");
  });

  it("response: an envelope reporting failure aborts naming the returned message", async () => {
    const rec = recorder(() => jsonResponse({ success: false, message: "tenant suspended", charge_boxes: [] }));
    await expect(listChargers(configWith(), rec.fetchImpl)).rejects.toThrow(/tenant suspended/);
  });

  it("response: a body that is not JSON aborts naming the operation", async () => {
    const rec = recorder(() => new Response("<html>gateway</html>", { status: 200 }));
    await expect(listChargers(configWith(), rec.fetchImpl)).rejects.toThrow(/list/i);
  });

  it("response: a missing or non-array charger list aborts rather than reading as empty", async () => {
    for (const body of [{ success: true }, { success: true, charge_boxes: {} }, { success: true, charge_boxes: "x" }]) {
      const rec = recorder(() => jsonResponse(body));
      await expect(listChargers(configWith(), rec.fetchImpl), JSON.stringify(body)).rejects.toThrow(
        /charge_boxes/,
      );
    }
  });

  it("response: a charger entry with a missing, non-string or empty identity aborts", async () => {
    for (const entry of [{}, { charge_box_id: 42 }, { charge_box_id: "" }, { charge_box_id: "   " }, null]) {
      const rec = recorder(() => jsonResponse({ success: true, charge_boxes: [entry] }));
      await expect(listChargers(configWith(), rec.fetchImpl), JSON.stringify(entry)).rejects.toThrow(
        /charge_box_id/,
      );
    }
  });

  it("response: a list envelope carrying a pagination cursor aborts naming the field", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 2);
    for (const field of ["next", "next_page", "next_cursor", "cursor", "has_more", "total_pages"]) {
      const rec = recorder(() => jsonResponse(listEnvelope(pool, { [field]: "whatever" })));
      await expect(listChargers(configWith(), rec.fetchImpl), field).rejects.toThrow(
        new RegExp(field),
      );
    }
  });

  it("response: a 429 on the list aborts naming rate limiting and is not retried", async () => {
    const rec = recorder(() => jsonResponse({ success: false }, 429));
    await expect(listChargers(configWith(), rec.fetchImpl)).rejects.toThrow(/rate limit/i);
    expect(rec.calls).toHaveLength(1);
  });
});

describe("partner-csms-registrar — REST client: create response validation", () => {
  forbidRealFetch();

  it("client: returns the secret and posts the requested identity exactly once", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: true, password: "fixture-secret" }));

    const secret = await createCharger(configWith(), identity, rec.fetchImpl);

    expect(secret).toBe("fixture-secret");
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0].method).toBe("POST");
    expect(JSON.parse(rec.calls[0].body ?? "{}")).toMatchObject({ charge_box_id: identity });
  });

  it("response: a create reply with no secret field aborts naming the identity", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: true }));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(identity);
  });

  it("response: a create reply whose secret is the number 123 aborts", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: true, password: 123 }));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(identity);
  });

  it("response: a create reply whose secret is an empty string aborts", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: true, password: "" }));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(identity);
  });

  it("response: a 429 on a create aborts naming rate limiting after exactly one call — no retry", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: false, message: "slow down" }, 429));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(/rate limit/i);
    expect(rec.calls).toHaveLength(1);
  });

  it("response: a 500 on a create aborts naming the status and the identity, once", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: false }, 500));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(/500/);
    expect(rec.calls).toHaveLength(1);
  });

  it("response: a create envelope reporting failure aborts, and the secret is never stored", async () => {
    const [identity] = generatePool(FIXTURE_PREFIX, 1);
    const rec = recorder(() => jsonResponse({ success: false, message: "duplicate", password: "leaked" }));
    await expect(createCharger(configWith(), identity, rec.fetchImpl)).rejects.toThrow(/duplicate/);
  });
});

describe("partner-csms-registrar — the base URL is configuration, never a source literal", () => {
  forbidRealFetch();

  it("client: with no base URL configured the tool exits 1 and never calls fetch", async () => {
    const rec = neverCalled();
    const stderr: string[] = [];
    const env = validEnv(); // deliberately WITHOUT PARTNER_CSMS_API_BASE_URL

    const code = await main([], env, { fetchImpl: rec.fetchImpl, stderr: (s) => stderr.push(s) });

    expect(code).toBe(1);
    expect(stderr.join("")).toMatch(/PARTNER_CSMS_API_BASE_URL/);
    expect(rec.calls).toHaveLength(0);
  });

  it("client: a base URL that is not an http(s) URL is rejected before any call", async () => {
    const rec = neverCalled();
    const stderr: string[] = [];
    const code = await main([], envWithBaseUrl({ PARTNER_CSMS_API_BASE_URL: "not-a-url" }), {
      fetchImpl: rec.fetchImpl,
      stderr: (s) => stderr.push(s),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toMatch(/PARTNER_CSMS_API_BASE_URL/);
    expect(rec.calls).toHaveLength(0);
  });

  it("client: the --api-base-url flag overrides the environment variable", async () => {
    const config = configWith({}, ["--api-base-url", "http://flag.test.invalid"]);
    expect(config.apiBaseUrl).toBe("http://flag.test.invalid");
  });

  it("client: the registrar source carries no scheme-qualified URL literal", () => {
    const src = readFileSync(resolve(process.cwd(), "tools/partner-csms-registrar.ts"), "utf8");
    // Assembled rather than written contiguously so this assertion is not
    // itself a hit when the guard is pointed at the test file.
    for (const scheme of ["https", "wss", "http", "ws"]) {
      expect(src, `${scheme} literal in tools/partner-csms-registrar.ts`).not.toContain(`${scheme}:` + "//");
    }
  });
});

// ── Task 2: reconcile-then-create ────────────────────────────────────────────

interface FakeRemote {
  rec: Recorder;
  /** Identities the fake currently holds. */
  remote: Set<string>;
  /** Identities passed to a create call, in the order they were requested. */
  createdOrder: string[];
  /** Create calls attempted, including the one that failed. */
  createAttempts: string[];
}

/**
 * A stand-in for the remote system: it holds a mutable identity set, answers
 * the list call from it, and adds on create. This is what makes an idempotency
 * test honest — the second run sees the state the first run really produced,
 * rather than a hand-written "and now pretend they all exist" fixture.
 */
function fakeRemote(initial: readonly string[] = [], opts: { failOnCreateNumber?: number } = {}): FakeRemote {
  const remote = new Set(initial);
  const createdOrder: string[] = [];
  const createAttempts: string[] = [];

  const rec = recorder((call) => {
    if (call.method === "GET") return jsonResponse(listEnvelope([...remote]));

    const identity = String(JSON.parse(call.body ?? "{}").charge_box_id);
    createAttempts.push(identity);
    if (opts.failOnCreateNumber !== undefined && createAttempts.length === opts.failOnCreateNumber) {
      // The remote does NOT gain the identity: this models a create that was
      // rejected, not one that succeeded and lost its reply.
      return jsonResponse({ success: false, message: "upstream refused" }, 500);
    }
    remote.add(identity);
    createdOrder.push(identity);
    return jsonResponse({ success: true, password: `secret-for-${identity}` });
  });

  return { rec, remote, createdOrder, createAttempts };
}

/**
 * Like `fakeRemote`, but each create is delayed one tick and tracks the
 * highest number of creates ever in flight at once. `maxConcurrent === 1`
 * after a run is the offline proof that `reconcileAndRegister`'s sequential,
 * never-`Promise.all` contract (43-RESEARCH.md Open Question 3) survives the
 * `--limit` slice this plan adds.
 */
function fakeSequentialRemote(initial: readonly string[] = []) {
  const remote = new Set(initial);
  const createdOrder: string[] = [];
  const createAttempts: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const rec = recorder(async (call) => {
    if (call.method === "GET") return jsonResponse(listEnvelope([...remote]));

    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));

    const identity = String(JSON.parse(call.body ?? "{}").charge_box_id);
    createAttempts.push(identity);
    remote.add(identity);
    createdOrder.push(identity);
    inFlight--;
    return jsonResponse({ success: true, password: `secret-for-${identity}` });
  });

  return {
    rec,
    remote,
    createdOrder,
    createAttempts,
    get maxConcurrent() {
      return maxConcurrent;
    },
  };
}

interface RunOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

async function runMain(argv: string[], env: Record<string, string>, fetchImpl: FetchLike): Promise<RunOutcome> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, env, {
    fetchImpl,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

describe("partner-csms-registrar — reconcile against the remote list, then create only what is absent", () => {
  forbidRealFetch();

  let sandbox: string;
  let poolPath: string;
  let credentialsPath: string;
  let argv: string[];

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-registrar-test-"));
    poolPath = join(sandbox, "partner-csms-pool.json");
    credentialsPath = join(sandbox, "partner-csms-credentials.json");
    argv = ["--pool-file", poolPath, "--credentials-file", credentialsPath];
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("reconcile: an empty remote yields 50 creates in pool order and the documented summary", async () => {
    const fake = fakeRemote([]);
    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("0 already present, 50 created\n");
    expect(fake.createdOrder).toEqual(generatePool(FIXTURE_PREFIX, 50));
    // Exactly one list call, and it came first.
    expect(fake.rec.calls.filter((c) => c.method === "GET")).toHaveLength(1);
    expect(fake.rec.calls[0].method).toBe("GET");
  });

  it("idempotent: a second run over the remote state the first produced creates nothing", async () => {
    const fake = fakeRemote([]);
    const first = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);
    expect(first.code).toBe(0);

    const createsAfterFirst = fake.createAttempts.length;
    const second = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(second.code).toBe(0);
    expect(second.stdout).toBe("50 already present, 0 created\n");
    expect(fake.createAttempts.length - createsAfterFirst).toBe(0);
  });

  it("idempotent: two runs over the SAME remote state produce byte-identical stdout", async () => {
    const fake = fakeRemote(generatePool(FIXTURE_PREFIX, 50));
    const a = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);
    const b = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(a.stdout).toBe(b.stdout);
    expect(a.stdout).toBe("50 already present, 0 created\n");
    expect(fake.createAttempts).toEqual([]);
  });

  it("reconcile: with 20 of the 50 already present, exactly the 30 absent are created, in pool order", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    // A deliberately scattered subset, so "the 30 absent" cannot be satisfied
    // by a lucky slice.
    const presentIndices = [0, 3, 4, 7, 11, 12, 17, 19, 22, 25, 28, 30, 33, 36, 38, 41, 44, 46, 47, 49];
    const present = presentIndices.map((i) => pool[i]);
    expect(present).toHaveLength(20);
    const fake = fakeRemote(present);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("20 already present, 30 created\n");
    expect(fake.createdOrder).toEqual(pool.filter((id) => !present.includes(id)));
  });

  it("reconcile: an identity present both remotely and in the pool is counted once, not twice", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const fake = fakeRemote(pool.slice(0, 7));
    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    const match = run.stdout.match(/^(\d+) already present, (\d+) created\n$/);
    expect(match, run.stdout).not.toBeNull();
    expect(Number(match?.[1]) + Number(match?.[2])).toBe(pool.length);
  });

  it("reconcile: remote chargers outside the pool are never created, counted or named", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const strangers = generatePool(`OTHERFLEET${randomBytes(3).toString("hex").toUpperCase()}`, 12);
    const fake = fakeRemote([...strangers, ...pool.slice(0, 5)]);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("5 already present, 45 created\n");
    for (const stranger of strangers) {
      expect(fake.createAttempts, "a stranger must never be a create target").not.toContain(stranger);
      expect(run.stdout + run.stderr, "a stranger must never be named in the output").not.toContain(stranger);
      expect(fake.rec.writes.some((c) => (c.body ?? "").includes(stranger))).toBe(false);
    }
    // No request of any kind targeted a per-charger path.
    expect(fake.rec.writes.every((c) => c.method === "POST")).toBe(true);
  });

  it("reconcile: a create failing at the 13th of 50 exits non-zero and PERSISTS the 12 captured secrets", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const fake = fakeRemote([], { failOnCreateNumber: 13 });

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).not.toBe(0);
    expect(existsSync(credentialsPath), "the captured secrets must survive the abort").toBe(true);
    const store = JSON.parse(readFileSync(credentialsPath, "utf8"));
    expect(Object.keys(store)).toHaveLength(12);
    expect(Object.keys(store)).toEqual(pool.slice(0, 12));
    // And the failure is reported, never swallowed into a success summary.
    expect(run.stdout).not.toMatch(/already present/);

    // The next run reconciles against the remote state that really exists and
    // creates ONLY the remainder — no duplicate for the 12 already made.
    const resumed = await runMain(argv, envWithBaseUrl(), fakeResume(fake).rec.fetchImpl);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toBe("12 already present, 38 created\n");
    const finalStore = JSON.parse(readFileSync(credentialsPath, "utf8"));
    expect(Object.keys(finalStore)).toHaveLength(50);
    expect(Object.keys(finalStore).sort()).toEqual([...pool].sort());
  });

  it("store: the credential store is written with mode 0600", async () => {
    const fake = fakeRemote([]);
    await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);
    expect(statSync(credentialsPath).mode & 0o777).toBe(0o600);
  });

  it("dry-run: one list call, zero creates, the would-create identities printed, and NOTHING written", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const fake = fakeRemote(pool.slice(0, 4));

    const run = await runMain([...argv, "--dry-run"], envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(fake.rec.calls).toHaveLength(1);
    expect(fake.rec.calls[0].method).toBe("GET");
    expect(fake.createAttempts).toEqual([]);
    // Every identity it WOULD create is named, and no already-present one is.
    const printed = run.stdout + run.stderr;
    for (const id of pool.slice(4)) expect(printed, `${id} must be listed`).toContain(id);
    // Writes nothing: not the credential store, not the pool file.
    expect(existsSync(credentialsPath)).toBe(false);
    expect(existsSync(poolPath)).toBe(false);
    expect(readdirSync(sandbox)).toEqual([]);
    // And it must not be mistakable for a completed registration.
    expect(printed).toMatch(/dry run/i);
  });

  it("--limit 6: registers at most the first 6 pool identities and none beyond the sixth", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const fake = fakeRemote([]);

    const run = await runMain([...argv, "--limit", "6"], envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(fake.createdOrder).toHaveLength(6);
    expect(fake.createdOrder).toEqual(pool.slice(0, 6));
    for (const stranger of pool.slice(6)) {
      expect(fake.createAttempts, `${stranger} must never be created`).not.toContain(stranger);
      for (const write of fake.rec.writes) {
        expect(write.body ?? "", `${stranger} must never appear in a create body`).not.toContain(stranger);
        expect(write.url, `${stranger} must never appear in a create URL`).not.toContain(stranger);
      }
    }

    // The pool FILE is still minted at 50 — --limit never shrinks it.
    const persisted = JSON.parse(readFileSync(poolPath, "utf8"));
    expect(persisted).toHaveLength(50);
    expect(persisted).toEqual(pool);
  });

  it("--limit absent behaves byte-identically to today — the whole pool is reconciled", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const withoutLimit = fakeRemote([]);
    const runWithout = await runMain(argv, envWithBaseUrl(), withoutLimit.rec.fetchImpl);

    expect(runWithout.code).toBe(0);
    expect(runWithout.stdout).toBe("0 already present, 50 created\n");
    expect(withoutLimit.createdOrder).toEqual(pool);
  });

  it("--limit 60 against a 50-identity pool throws at registration time, naming both numbers, before any create", async () => {
    const fake = fakeRemote([]);
    const run = await runMain([...argv, "--limit", "60"], envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).not.toBe(0);
    expect(run.stderr).toMatch(/\b60\b/);
    expect(run.stderr).toMatch(/\b50\b/);
    expect(fake.createAttempts).toEqual([]);
  });
});

/**
 * A fresh recorder over the SAME remote set, for a follow-up run. Sharing the
 * set is the point: the resumed run must see the 12 chargers the aborted run
 * really created.
 */
function fakeResume(previous: FakeRemote): FakeRemote {
  const remote = previous.remote;
  const createdOrder: string[] = [];
  const createAttempts: string[] = [];
  const rec = recorder((call) => {
    if (call.method === "GET") return jsonResponse(listEnvelope([...remote]));
    const identity = String(JSON.parse(call.body ?? "{}").charge_box_id);
    createAttempts.push(identity);
    remote.add(identity);
    createdOrder.push(identity);
    return jsonResponse({ success: true, password: `secret-for-${identity}` });
  });
  return { rec, remote, createdOrder, createAttempts };
}

// ── Task 3: --verify-only ────────────────────────────────────────────────────

describe("partner-csms-registrar — verify-only is read-only and reports two failure classes", () => {
  forbidRealFetch();

  const POOL_SIZE = 50;
  let sandbox: string;
  let poolPath: string;
  let credentialsPath: string;
  let argv: string[];
  let pool: string[];

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-registrar-test-"));
    poolPath = join(sandbox, "partner-csms-pool.json");
    credentialsPath = join(sandbox, "partner-csms-credentials.json");
    argv = ["--verify-only", "--pool-file", poolPath, "--credentials-file", credentialsPath];
    pool = generatePool(FIXTURE_PREFIX, POOL_SIZE);
    writeFileSync(poolPath, JSON.stringify(pool, null, 2));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function seedStore(identities: readonly string[]): void {
    writeCredentialStore(
      credentialsPath,
      Object.fromEntries(identities.map((id) => [id, `secret-for-${id}`])),
    );
  }

  it("verify-only: a fully registered pool with every secret stored exits 0", async () => {
    seedStore(pool);
    const fake = fakeRemote(pool);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).toContain(String(POOL_SIZE));
  });

  it("verify-only: three identities absent remotely exit 2 and are all listed, sorted", async () => {
    seedStore(pool);
    const absent = [pool[2], pool[30], pool[47]];
    const fake = fakeRemote(pool.filter((id) => !absent.includes(id)));

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(2);
    const printed = run.stdout + run.stderr;
    for (const id of absent) expect(printed, `${id} must be listed`).toContain(id);
    // Diff-stable: the listed order is sorted.
    const positions = [...absent].sort().map((id) => printed.indexOf(id));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("verify-only: the absent list is sorted even when the POOL FILE is not", async () => {
    // Without this case the sorted assertion above is vacuous: a generated pool
    // is already ascending, so "pool order" and "sorted" are the same list and
    // deleting the sort would not turn anything red. This pool file is
    // deliberately scrambled so the two orders differ.
    const absent = [pool[2], pool[30], pool[47]];
    const rest = pool.filter((id) => !absent.includes(id));
    writeFileSync(poolPath, JSON.stringify([pool[47], pool[30], pool[2], ...rest], null, 2));
    seedStore(pool);
    const fake = fakeRemote(rest);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(2);
    const printed = run.stdout + run.stderr;
    const positions = absent.map((id) => printed.indexOf(id));
    expect(positions.every((p) => p > -1)).toBe(true);
    expect(positions, "reported in ascending identity order, not pool-file order").toEqual(
      [...positions].sort((a, b) => a - b),
    );
  });

  it("verify-only: an identity present remotely but with no stored secret is a DISTINCT failure class", async () => {
    const orphan = pool[11];
    seedStore(pool.filter((id) => id !== orphan));
    const fake = fakeRemote(pool);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(2);
    const printed = run.stdout + run.stderr;
    expect(printed).toContain(orphan);
    // The two classes have different remedies, so they must be reported apart:
    // the orphan appears under the missing-secret heading, not the absent one.
    const remoteHeading = printed.indexOf("absent from the remote system");
    const secretHeading = printed.indexOf("no stored secret");
    expect(secretHeading, "a missing-secret heading must exist").toBeGreaterThan(-1);
    expect(printed.indexOf(orphan)).toBeGreaterThan(secretHeading);
    if (remoteHeading > -1) {
      // If both headings exist the orphan must not be under the remote one.
      expect(printed.slice(remoteHeading, secretHeading)).not.toContain(orphan);
    }
  });

  it("verify-only: issues no write request of any kind", async () => {
    seedStore(pool);
    const fake = fakeRemote(pool.slice(0, 10)); // failing case, still read-only

    await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(fake.rec.writes).toEqual([]);
    expect(fake.createAttempts).toEqual([]);
    expect(fake.rec.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("verify-only: the sandbox directory listing is identical before and after", async () => {
    seedStore(pool);
    const fake = fakeRemote(pool.slice(0, 3));

    const before = readdirSync(sandbox).sort();
    await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);
    const after = readdirSync(sandbox).sort();

    expect(after).toEqual(before);
    // The pool file itself must be untouched, byte for byte.
    expect(JSON.parse(readFileSync(poolPath, "utf8"))).toEqual(pool);
  });

  it("verify-only: an absent credential store exits 2 naming the path — a verification failure, not a bad argument", async () => {
    const fake = fakeRemote(pool);
    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(2);
    expect(run.stdout + run.stderr).toContain(credentialsPath);
  });

  it("verify-only: an absent pool file exits 1 naming the path, and never generates one", async () => {
    rmSync(poolPath);
    const fake = fakeRemote(pool);

    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(1);
    expect(run.stdout + run.stderr).toContain(poolPath);
    expect(existsSync(poolPath), "verify-only must never create the pool it verifies").toBe(false);
    expect(fake.rec.calls).toEqual([]);
  });

  it("verify-only: prints no secret", async () => {
    seedStore(pool);
    const fake = fakeRemote(pool.slice(0, 10));
    const run = await runMain(argv, envWithBaseUrl(), fake.rec.fetchImpl);
    expect(run.stdout + run.stderr).not.toContain("secret-for-");
  });
});

// ── SEC-08: identities are derived, never literal ────────────────────────────

describe("partner-csms-registrar — SEC-08 source hygiene", () => {
  const SOURCES = ["tools/partner-csms-registrar.ts", "tools/partner-csms-registrar.test.ts"];

  it("neither source file contains the fixture prefix used by the other tests", () => {
    for (const file of SOURCES) {
      const src = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(src, `${file} must not contain a literal pool prefix`).not.toContain(FIXTURE_PREFIX);
    }
  });

  it("neither source file contains a hardcoded charge-box-identity-shaped literal", () => {
    // Anything matching `<UPPERCASE-ALNUM>_<three digits>` is the shape this
    // tool generates. A literal of that shape in a tracked file would be a real
    // fleet identity, which SEC-08 forbids — identities must be derived at run
    // time from the prefix and the index.
    const CBID_SHAPE = /\b[A-Z][A-Z0-9]{2,}_\d{3}\b/g;
    for (const file of SOURCES) {
      const src = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(Array.from(src.matchAll(CBID_SHAPE)).map((m) => m[0]), file).toEqual([]);
    }
  });
});

// ── Plan 43-07 Task 1: scenario yaml emission ────────────────────────────────
//
// Every test here writes into a `mkdtemp` sandbox and drives an injected
// `fetchImpl`. Nothing on this path may reach the network OR a real path: the
// emitter is the step that bakes 50 real production identities and a live
// endpoint into a file, so a test that saw a real directory would be writing
// that file somewhere nobody expected.

const FIXTURE_OCPP_URL = "wss://ocpp.registrar.test.invalid";

/** Env that satisfies both the REST and the OCPP endpoint gates. */
function envWithOcppUrl(extra: Record<string, string> = {}): Record<string, string> {
  return { ...envWithBaseUrl(), PARTNER_CSMS_OCPP_URL: FIXTURE_OCPP_URL, ...extra };
}

describe("partner-csms-registrar — scenario yaml emission", () => {
  forbidRealFetch();

  let sandbox: string;
  let outDir: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-emit-"));
    outDir = join(sandbox, "scenarios-out");
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function cfg(extraEnv: Record<string, string> = {}): ResolvedConfig {
    return resolveConfig(envWithOcppUrl(extraEnv), []);
  }

  /** Parse an emitted file into a plain object. */
  function parseEmitted(path: string): Record<string, unknown> {
    return parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
  }

  function overridesOf(doc: Record<string, unknown>): Record<string, string> {
    const adapter = doc.adapter as Record<string, unknown>;
    const options = adapter.options as Record<string, unknown>;
    return options.cbid_overrides as Record<string, string>;
  }

  it("scenario yaml: writes exactly the two declared scenario files into the output directory", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);

    expect(written).toHaveLength(2);
    for (const path of written) expect(existsSync(path)).toBe(true);
    expect(readdirSync(outDir).sort()).toEqual(SCENARIO_SPECS.map((s) => s.fileName).sort());
  });

  it("scenario yaml: the 6-VCN identities are exactly the first six of the 50-VCN identities", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const [smallPath, largePath] = emitScenarios(pool, cfg(), outDir);

    const small = Object.values(overridesOf(parseEmitted(smallPath)));
    const large = Object.values(overridesOf(parseEmitted(largePath)));

    expect(small).toHaveLength(6);
    expect(large).toHaveLength(50);
    expect(small).toEqual(large.slice(0, 6));
  });

  it("scenario yaml: cbid_overrides keys are vcn_0..vcn_N in ascending order in both files", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);

    for (const path of written) {
      const keys = Object.keys(overridesOf(parseEmitted(path)));
      expect(keys).toEqual(keys.map((_unused, i) => `vcn_${i}`));
    }
  });

  // THE OFF-BY-ONE GUARD. The pool is 1-based in its NAMES (suffix `_001`
  // first) while `cbid_overrides` keys are 0-based (`vcn_0` first), so key
  // `vcn_N` must carry pool ARRAY element N — whose name suffix is N+1. Both
  // halves below are asserted deliberately: the first fails if the mapping
  // shifts in either direction, the second pins the absolute anchors so a
  // uniform shift of the whole pool cannot slip through.
  it("scenario yaml: maps key vcn_N to pool element N, failing on a shift in either direction", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);

    for (const path of written) {
      const overrides = overridesOf(parseEmitted(path));
      for (const [key, identity] of Object.entries(overrides)) {
        const index = Number(key.slice("vcn_".length));
        expect(identity, `${key} in ${path}`).toBe(pool[index]);
        // A shift of +1 or -1 would land on a neighbour; naming both makes the
        // failure message say which direction it moved.
        expect(identity, `${key} shifted back one`).not.toBe(pool[index - 1]);
        expect(identity, `${key} shifted forward one`).not.toBe(pool[index + 1]);
      }
    }
  });

  it("scenario yaml: anchors the first and last identity suffixes, catching a uniform shift", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const [smallPath, largePath] = emitScenarios(pool, cfg(), outDir);

    const small = overridesOf(parseEmitted(smallPath));
    const large = overridesOf(parseEmitted(largePath));

    // 1-based names, 0-based keys: vcn_0 is the FIRST pool member.
    expect(small["vcn_0"].endsWith("_001")).toBe(true);
    expect(small["vcn_5"].endsWith("_006")).toBe(true);
    expect(large["vcn_0"].endsWith("_001")).toBe(true);
    expect(large["vcn_49"].endsWith("_050")).toBe(true);

    // The two identities that can only exist if the mapping shifted.
    for (const path of [smallPath, largePath]) {
      const text = readFileSync(path, "utf8");
      expect(text).not.toContain(`${FIXTURE_PREFIX}_000`);
      expect(text).not.toContain(`${FIXTURE_PREFIX}_051`);
    }
  });

  it("scenario yaml: emits no identity that is not a member of the input pool", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const members = new Set(pool);
    const written = emitScenarios(pool, cfg(), outDir);

    for (const path of written) {
      for (const identity of Object.values(overridesOf(parseEmitted(path)))) {
        expect(members.has(identity), `${identity} is not a pool member`).toBe(true);
      }
    }
  });

  it("scenario yaml: re-emitting from the same pool produces byte-identical files", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const first = emitScenarios(pool, cfg(), join(sandbox, "a"));
    const second = emitScenarios(pool, cfg(), join(sandbox, "b"));

    for (let i = 0; i < first.length; i++) {
      expect(readFileSync(second[i])).toEqual(readFileSync(first[i]));
    }
  });

  it("scenario yaml: refuses a short pool, naming both counts and writing nothing", () => {
    const pool = generatePool(FIXTURE_PREFIX, 5);
    let message = "";
    try {
      emitScenarios(pool, cfg(), outDir);
      throw new Error("emitScenarios must refuse a short pool");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      message = (err as Error).message;
    }

    expect(message).toContain("6");
    expect(message).toContain("5");
    // Nothing partial: an importable short scenario would connect an
    // under-sized fleet to a partner's production system.
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  it("scenario yaml: refuses an empty pool", () => {
    let message = "";
    try {
      emitScenarios([], cfg(), outDir);
      throw new Error("emitScenarios must refuse an empty pool");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      message = (err as Error).message;
    }
    expect(message.toLowerCase()).toContain("empty");
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  it("scenario yaml: writes no value from the credential store into either scenario", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    // A synthetic store whose values are distinctive enough that any leak is
    // unambiguous. It is never handed to the emitter — the assertion is that
    // the emitter has no channel through which a secret could arrive.
    const store: Record<string, string> = {};
    for (const identity of pool) store[identity] = `synthetic-secret-${identity}`;
    const credentialsFile = join(sandbox, "creds.json");
    writeCredentialStore(credentialsFile, store);

    const written = emitScenarios(pool, cfg({ PARTNER_CSMS_CREDENTIALS_FILE: credentialsFile }), outDir);
    for (const path of written) {
      const text = readFileSync(path, "utf8");
      for (const secret of Object.values(store)) expect(text).not.toContain(secret);
      expect(text).not.toContain("synthetic-secret-");
      expect(text.toLowerCase()).not.toContain("password");
    }
  });

  it("scenario yaml: does not pre-set either option D-20 defers to Phase 44", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);
    for (const path of written) {
      expect(readFileSync(path, "utf8")).not.toMatch(
        /per_vcn_id_tag|perVcnIdTag|skip_scp_wait|skipScpWait/,
      );
    }
  });

  it("scenario yaml: sets auth to the basic mode and carries the endpoint from configuration AS-IS", () => {
    // BUG FIX (2026-10-20, found live against partner CSMS production — see
    // vendor/private/partner-csms-findings-raw.md and
    // .planning/phases/44-partner-csms-validation-runs/44-04-PLAN.md): PARTNER_CSMS_OCPP_URL
    // is the partner CSMS's own `onboarding_url`, which ALREADY contains the org-code path
    // segment (see vendor/private/PARTNER_CSMS_API.md for the exact scheme-qualified
    // form — deliberately not reproduced here, SEC-08). The emitted csms_url
    // must be exactly that value — PARTNER_CSMS_ORG_CODE must NEVER be appended a
    // second time.
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);
    for (const path of written) {
      const options = (parseEmitted(path).adapter as Record<string, unknown>).options as Record<string, unknown>;
      expect(options.auth).toBe("basic");
      expect(options.csms_url).toBe(FIXTURE_OCPP_URL);
      // Regression guard: the org code must not appear anywhere in the URL —
      // if it does, something is appending it again.
      expect(String(options.csms_url)).not.toContain("code-fixture");
    }
  });

  it("scenario yaml: does NOT duplicate the org code when PARTNER_CSMS_OCPP_URL already ends with it (44-04 regression guard)", () => {
    // Reproduces the exact live failure: PARTNER_CSMS_OCPP_URL set to the full
    // onboarding_url (origin + org code), PARTNER_CSMS_ORG_CODE set to that same org
    // code. Before the fix, scenarioCsmsUrl() returned
    // `${PARTNER_CSMS_OCPP_URL}/${PARTNER_CSMS_ORG_CODE}`, duplicating the segment
    // (".../code-fixture/code-fixture") — the partner CSMS's own gateway 404s that path.
    // After the fix, the emitted csms_url must be exactly PARTNER_CSMS_OCPP_URL, with
    // no further path segment appended.
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const ocppUrlAlreadyIncludingOrgCode = `${FIXTURE_OCPP_URL}/code-fixture`;
    const config = resolveConfig(
      envWithOcppUrl({ PARTNER_CSMS_OCPP_URL: ocppUrlAlreadyIncludingOrgCode }),
      [],
    );
    const written = emitScenarios(pool, config, outDir);
    for (const path of written) {
      const options = (parseEmitted(path).adapter as Record<string, unknown>).options as Record<string, unknown>;
      expect(options.csms_url).toBe(ocppUrlAlreadyIncludingOrgCode);
      expect(String(options.csms_url)).not.toMatch(/code-fixture\/code-fixture/);
      // Exactly one occurrence of the org code in the whole URL — not two.
      const occurrences = String(options.csms_url).split("code-fixture").length - 1;
      expect(occurrences).toBe(1);
    }
  });

  it("scenario yaml: uses the project's 240 V split-phase default, never a 230 V literal", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const written = emitScenarios(pool, cfg(), outDir);
    for (const path of written) {
      const doc = parseEmitted(path);
      const options = (doc.adapter as Record<string, unknown>).options as Record<string, unknown>;
      expect(options.voltage_v).toBe(240);
      expect((doc.model as Record<string, unknown>).nominal_voltage_v).toBe(240);
      expect(readFileSync(path, "utf8")).not.toContain("230");
    }
  });

  it("scenario yaml: refuses to emit with no OCPP endpoint configured, and writes nothing", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    const noOcpp = resolveConfig(envWithBaseUrl(), []);
    expect(() => emitScenarios(pool, noOcpp, outDir)).toThrow(CliError);
    expect(existsSync(outDir) ? readdirSync(outDir) : []).toEqual([]);
  });

  // The plan's word is "ready-to-import". A file that parses but that the
  // loader would reject is not ready to import, and the operator would only
  // discover it after a real registration run had already written 50 records
  // into a partner's production database.
  it("scenario yaml: both emitted files pass the project's own scenario validator", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    for (const path of emitScenarios(pool, cfg(), outDir)) {
      const result = validateScenario(parseEmitted(path));
      expect(result.errors, `${path}: ${result.errors.join("; ")}`).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it("scenario yaml: leaves no temporary sibling behind when the emit fails part-way", () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    mkdirSync(outDir, { recursive: true });
    // Make the SECOND write fail at the rename by occupying its destination
    // with a directory. The first file has already been written by then, so
    // this reproduces a genuine mid-emit crash rather than a pre-flight refusal.
    mkdirSync(join(outDir, SCENARIO_SPECS[1].fileName), { recursive: true });

    expect(() => emitScenarios(pool, cfg(), outDir)).toThrow();

    const strays = readdirSync(outDir).filter((n) => n.startsWith(".tmp-"));
    expect(strays, `stray temp files: ${strays.join(", ")}`).toEqual([]);
  });
});

describe("partner-csms-registrar — --emit-scenarios standalone path", () => {
  forbidRealFetch();

  let sandbox: string;
  let poolPath: string;
  let outDir: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-emit-cli-"));
    poolPath = join(sandbox, "pool.json");
    outDir = join(sandbox, "out");
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function argvFor(extra: string[] = []): string[] {
    return ["--emit-scenarios", "--pool-file", poolPath, "--scenarios-dir", outDir, ...extra];
  }

  function seedPool(): string[] {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    writeFileSync(poolPath, `${JSON.stringify(pool, null, 2)}\n`);
    return pool;
  }

  it("scenario yaml: emits both scenarios from an existing pool file without touching the network", async () => {
    seedPool();
    const rec = neverCalled();
    const run = await runMain(argvFor(), envWithOcppUrl(), rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(rec.calls).toHaveLength(0);
    expect(readdirSync(outDir).sort()).toEqual(SCENARIO_SPECS.map((s) => s.fileName).sort());
  });

  it("scenario yaml: refuses when the pool file is absent, rather than inventing a pool", async () => {
    const rec = neverCalled();
    const run = await runMain(argvFor(), envWithOcppUrl(), rec.fetchImpl);

    expect(run.code).toBe(1);
    expect(rec.calls).toHaveLength(0);
    expect(run.stderr).toContain(poolPath);
    expect(existsSync(outDir)).toBe(false);
  });

  it("scenario yaml: needs no REST endpoint, because emission is an offline operation", async () => {
    seedPool();
    const env = { ...validEnv(), PARTNER_CSMS_OCPP_URL: FIXTURE_OCPP_URL };
    const run = await runMain(argvFor(), env, neverCalled().fetchImpl);
    expect(run.code).toBe(0);
  });
});

// ── Plan 43-07 Task 3: teardown ──────────────────────────────────────────────
//
// This is the most dangerous code in the phase: `--teardown --confirm` archives
// records in a PARTNER'S PRODUCTION DATABASE, and the vendor's restore endpoint
// has never been exercised by this project, so the operation is one-way in
// practice.
//
// The contract under test was PROPOSED as a plan checkpoint and RATIFIED by the
// human operator on 2026-09-24: `pool-only-strict`. Only identities read from
// the pool file may be targeted. No prefix match, no remote listing, no "every
// charger in the organization", not behind a flag. A lost pool file makes
// teardown IMPOSSIBLE, not dangerous.
//
// Every test drives an injected `fetchImpl` against a fake, with a
// `globalThis.fetch` thrower installed and the pool file inside a `mkdtemp`
// sandbox. No test can reach a real endpoint or a real pool file.

interface FakeArchiveRemote {
  rec: Recorder;
  remote: Set<string>;
  archivedOrder: string[];
  archiveAttempts: string[];
}

/**
 * A remote that answers the list call from a mutable set and removes on
 * DELETE. Because the set really changes, a second teardown run sees the state
 * the first run produced — which is the only honest way to test resumability.
 */
function fakeArchiveRemote(
  initial: readonly string[],
  opts: { failOnArchiveNumber?: number; deleteBody?: (identity: string) => Response } = {},
): FakeArchiveRemote {
  const remote = new Set(initial);
  const archivedOrder: string[] = [];
  const archiveAttempts: string[] = [];

  const rec = recorder((call) => {
    if (call.method === "GET") return jsonResponse(listEnvelope([...remote]));

    if (call.method === "DELETE") {
      const identity = decodeURIComponent(call.url.split("/").filter(Boolean).pop() ?? "");
      archiveAttempts.push(identity);
      if (opts.failOnArchiveNumber !== undefined && archiveAttempts.length === opts.failOnArchiveNumber) {
        return jsonResponse({ success: false, message: "upstream refused" }, 500);
      }
      remote.delete(identity);
      archivedOrder.push(identity);
      // The vendor reference documents NO response body for this endpoint, so
      // the default here is the empty 204 a soft-delete most plausibly returns.
      return opts.deleteBody ? opts.deleteBody(identity) : new Response(null, { status: 204 });
    }

    throw new Error(`unexpected ${call.method} during a teardown test`);
  });

  return { rec, remote, archivedOrder, archiveAttempts };
}

describe("partner-csms-registrar — teardown", () => {
  forbidRealFetch();

  let sandbox: string;
  let poolPath: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-teardown-"));
    poolPath = join(sandbox, "pool.json");
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function writePool(pool: readonly string[]): void {
    writeFileSync(poolPath, `${JSON.stringify(pool, null, 2)}\n`);
  }

  /**
   * A pool whose FILE order is deliberately not its sorted order.
   *
   * 43-06 found that a generated pool is already ascending, which made a
   * "sorted output" assertion vacuous — deleting the sort left it green. Pool
   * order and sorted order must differ for the two orderings in this contract
   * (archive in POOL order, print in SORTED order) to be distinguishable.
   */
  function scrambledPool(size: number): string[] {
    return [...generatePool(FIXTURE_PREFIX, size)].reverse();
  }

  function argvFor(extra: string[] = []): string[] {
    return ["--teardown", "--pool-file", poolPath, ...extra];
  }

  it("teardown: without --confirm it issues zero writes, lists every pool identity and exits 0", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    writePool(pool);
    const fake = fakeArchiveRemote(pool);

    const run = await runMain(argvFor(), envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(fake.rec.writes).toHaveLength(0);
    expect(fake.archiveAttempts).toHaveLength(0);
    for (const identity of pool) expect(run.stdout + run.stderr).toContain(identity);
    // The remote is untouched.
    expect(fake.remote.size).toBe(50);
  });

  it("teardown: names the tenant it would modify alongside the list, before acting", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    const fake = fakeArchiveRemote(pool);

    const run = await runMain(argvFor(), envWithBaseUrl(), fake.rec.fetchImpl);
    const all = run.stdout + run.stderr;

    expect(all).toContain("org-fixture");
    expect(all).toContain("proj-fixture");
  });

  it("teardown: the printed list is SORTED and stable across two invocations", async () => {
    // Pool file order is descending, so a missing sort is visible.
    const pool = scrambledPool(50);
    writePool(pool);

    const first = await runMain(argvFor(), envWithBaseUrl(), fakeArchiveRemote(pool).rec.fetchImpl);
    const second = await runMain(argvFor(), envWithBaseUrl(), fakeArchiveRemote(pool).rec.fetchImpl);

    const listed = (text: string): string[] =>
      text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(FIXTURE_PREFIX));

    const a = listed(first.stdout + first.stderr);
    expect(a).toHaveLength(50);
    expect(a).toEqual([...a].sort());
    expect(listed(second.stdout + second.stderr)).toEqual(a);
  });

  it("teardown: with --confirm it issues exactly one archive per pool identity, in POOL order", async () => {
    const pool = scrambledPool(50);
    writePool(pool);
    const fake = fakeArchiveRemote(pool);

    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(fake.archiveAttempts).toEqual([...pool]);
    expect(fake.archivedOrder).toEqual([...pool]);
    expect(fake.rec.writes).toHaveLength(50);
    expect(fake.remote.size).toBe(0);
    // Pool order, NOT sorted order — the two differ for a scrambled pool.
    expect(fake.archiveAttempts).not.toEqual([...pool].sort());
  });

  it("teardown: a remote charger outside the pool is never targeted and never named", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    // Identities that belong to the partner, not to us. Derived at run time,
    // never literals: an identity-shaped literal in a tracked file is what the
    // SEC-08 source-hygiene test forbids.
    const strangers = generatePool(`${FIXTURE_PREFIX}PARTNER`, 3);
    const fake = fakeArchiveRemote([...pool, ...strangers]);

    const dry = await runMain(argvFor(), envWithBaseUrl(), fake.rec.fetchImpl);
    const confirmed = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    for (const stranger of strangers) {
      expect(dry.stdout + dry.stderr, "a stranger was named in the dry run").not.toContain(stranger);
      expect(confirmed.stdout + confirmed.stderr, "a stranger was named").not.toContain(stranger);
      for (const call of fake.rec.calls) {
        expect(call.url, "a stranger appeared in a request URL").not.toContain(stranger);
      }
      expect(fake.archiveAttempts).not.toContain(stranger);
      expect(fake.remote.has(stranger), "a stranger was archived").toBe(true);
    }
    expect(fake.remote.size).toBe(strangers.length);
  });

  it("teardown: an absent pool file exits 1, issues zero requests and offers no fallback", async () => {
    const rec = neverCalled();
    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), rec.fetchImpl);

    expect(run.code).toBe(1);
    // Not even the read-only list call: with no pool there is no legitimate
    // target set, and asking the remote what exists is the first step down the
    // pattern-match path the ratified contract forbids.
    expect(rec.calls).toHaveLength(0);
    expect(run.stderr).toContain(poolPath);
    // A lost pool file makes teardown impossible, not dangerous. The error must
    // NOT offer a prefix/remote-listing fallback.
    expect(run.stderr.toLowerCase()).not.toContain("prefix");
  });

  it("teardown: a failure at the 13th archive exits non-zero having archived exactly 12", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    writePool(pool);
    const fake = fakeArchiveRemote(pool, { failOnArchiveNumber: 13 });

    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).not.toBe(0);
    expect(fake.archiveAttempts).toHaveLength(13);
    expect(fake.archivedOrder).toHaveLength(12);
    expect(fake.archivedOrder).toEqual(pool.slice(0, 12));
    // No retry of the one that failed.
    expect(fake.archiveAttempts.filter((i) => i === pool[12])).toHaveLength(1);
  });

  it("teardown: a re-run after an interruption targets ONLY the remainder", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    writePool(pool);

    // First run dies at the 13th; the remote really loses the first 12.
    const first = fakeArchiveRemote(pool, { failOnArchiveNumber: 13 });
    await runMain(argvFor(["--confirm"]), envWithBaseUrl(), first.rec.fetchImpl);
    expect(first.remote.size).toBe(38);

    // Second run sees the state the first produced — not a hand-written fixture.
    const second = fakeArchiveRemote([...first.remote]);
    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), second.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(second.archiveAttempts).toHaveLength(38);
    expect(second.archiveAttempts).toEqual(pool.slice(12));
    // The 12 already archived are not touched a second time.
    for (const identity of pool.slice(0, 12)) {
      expect(second.archiveAttempts).not.toContain(identity);
    }
    expect(second.remote.size).toBe(0);
  });

  it("teardown: the dry run also reports only the remainder after a partial teardown", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 50);
    writePool(pool);
    const fake = fakeArchiveRemote(pool.slice(20));

    const run = await runMain(argvFor(), envWithBaseUrl(), fake.rec.fetchImpl);
    const all = run.stdout + run.stderr;

    for (const identity of pool.slice(20)) expect(all).toContain(identity);
    for (const identity of pool.slice(0, 20)) expect(all).not.toContain(identity);
  });

  it("teardown: NO environment variable can substitute for the argv --confirm flag", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    const fake = fakeArchiveRemote(pool);

    // Every plausible channel an auto-approve setting elsewhere in the
    // toolchain might try to reach this decision through.
    const env = {
      ...envWithBaseUrl(),
      PARTNER_CSMS_CONFIRM: "true",
      PARTNER_CSMS_TEARDOWN_CONFIRM: "yes",
      PARTNER_CSMS_FORCE: "1",
      PARTNER_CSMS_ASSUME_YES: "true",
      PARTNER_CSMS_AUTO_APPROVE: "true",
      CONFIRM: "true",
      FORCE: "1",
      ASSUME_YES: "true",
      CI: "true",
      GSD_AUTO_ADVANCE: "true",
    };

    const run = await runMain(argvFor(), env, fake.rec.fetchImpl);

    expect(run.code).toBe(0);
    expect(fake.rec.writes, "an environment variable authorized a destructive write").toHaveLength(0);
    expect(fake.archiveAttempts).toHaveLength(0);
    expect(fake.remote.size).toBe(6);
  });

  it("teardown: an empty 204 body is accepted as a successful archive", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 3);
    writePool(pool);
    const fake = fakeArchiveRemote(pool, { deleteBody: () => new Response(null, { status: 204 }) });

    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);
    expect(run.code).toBe(0);
    expect(fake.archivedOrder).toHaveLength(3);
  });

  // The vendor reference documents NO response shape for this endpoint, and
  // this project has never exercised it. An unexpected shape must abort, never
  // be assumed to mean success.
  it("teardown: a 200 whose body reports failure aborts instead of counting a success", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 3);
    writePool(pool);
    const fake = fakeArchiveRemote(pool, {
      deleteBody: () => jsonResponse({ success: false, message: "still enrolled" }, 200),
    });

    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).not.toBe(0);
    // It stopped at the first one rather than ploughing through all three.
    expect(fake.archiveAttempts).toHaveLength(1);
  });

  it("teardown: a non-object response body aborts rather than being assumed successful", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 3);
    writePool(pool);
    const fake = fakeArchiveRemote(pool, {
      deleteBody: () => jsonResponse(["unexpected", "array"], 200),
    });

    const run = await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    expect(run.code).not.toBe(0);
    expect(fake.archiveAttempts).toHaveLength(1);
  });

  it("teardown: never invokes the vendor restore endpoint, on any path", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    const fake = fakeArchiveRemote(pool);

    await runMain(argvFor(), envWithBaseUrl(), fake.rec.fetchImpl);
    await runMain(argvFor(["--confirm"]), envWithBaseUrl(), fake.rec.fetchImpl);

    // D-08: "restore exists" is not a justification for a weaker gate, and the
    // operator rejected an archive-then-restore probe against production.
    for (const call of fake.rec.calls) expect(call.url).not.toContain("restore");
    const src = readFileSync(resolve(process.cwd(), "tools/partner-csms-registrar.ts"), "utf8");
    expect(src).not.toContain("/restore");
  });

  it("teardown: with no API base URL it exits 1 and issues zero requests", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    const rec = neverCalled();

    const run = await runMain(argvFor(["--confirm"]), validEnv(), rec.fetchImpl);

    expect(run.code).toBe(1);
    expect(rec.calls).toHaveLength(0);
  });

  it("teardown: writes nothing to the pool file or the credential store", async () => {
    const pool = generatePool(FIXTURE_PREFIX, 6);
    writePool(pool);
    const before = readFileSync(poolPath, "utf8");
    const credentialsPath = join(sandbox, "creds.json");
    const fake = fakeArchiveRemote(pool);

    await runMain(
      [...argvFor(["--confirm"]), "--credentials-file", credentialsPath],
      envWithBaseUrl(),
      fake.rec.fetchImpl,
    );

    // The pool file is the record of what this tool created; teardown reads it
    // and must never rewrite or truncate it.
    expect(readFileSync(poolPath, "utf8")).toBe(before);
    expect(existsSync(credentialsPath)).toBe(false);
  });
});
