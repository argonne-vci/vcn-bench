// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 43 Plan 02 — SEC-08 release disclosure guard.
//
// This file is the repo-wide tracked-file disclosure policy. It replaces the
// false assurance at server/seed-templates.test.ts:196-205, which compares two
// string literals against the in-memory TEMPLATES array and reads no files at
// all — so committing a live partner hostname anywhere in the tree passes it.
//
// It is the only mechanism standing between a partner's production hostname, or
// the real registered charge box identities, and a public OSS release.
//
// Two halves:
//   1. Hostname denylist — always runs, including unattended in CI.
//   2. Real charge box identities — runs only where the untracked pool file
//      actually exists (the operator's machine). When it is absent the suite
//      still passes but prints a line carrying the token SKIPPED and the
//      reason, so nobody may read a green pipeline as proof it was checked.
//
// Mechanics copied from tools/internal/optivgi-register-vcns.test.ts:250,264-269 per
// D-19 — proposed by a Chief of Staff agent, ratified by the human operator on
// 2026-09-23 (43-CONTEXT.md D-15 … D-19).

import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

// ROOTS scope: `.planning/**` is out of scope BY DESIGN, not by oversight.
//
// Reason: phase-discussion artifacts — 43-CONTEXT.md, 43-DISCUSSION-LOG.md and
// the plans beside them — necessarily name the vendor in plaintext in order to
// reason about policy toward it. This phase's own committed planning record
// does exactly that.
//
// Consequence: widening ROOTS to include `.planning` would require a paired
// allowlist for CONTEXT and DISCUSSION-LOG files, or the guard would fail
// against the very planning record that decided the policy.
//
// Boundary that still holds: everything a release actually ships lives under
// the nine roots below, so the exclusion does not weaken the release guarantee.
// Re-decide if planning artifacts ever ship inside a release bundle.
export const ROOTS = ["scenarios", "docs", "tools", "server", "client", "adapters", "core", "metrics", "shared"];

// This file necessarily contains the denylist entries it asserts about, so it
// cannot scan itself.
export const SELF_PATH = "tools/disclosure-guard.test.ts";

export const BINARY_EXTENSIONS = /\.(png|jpg|jpeg|gif|zip|pdf|ico|woff2?)$/i;

// A third vendor must be added here BY HAND. That is a deliberate tradeoff, not
// an oversight: an explicit denylist has zero false positives, so nobody
// disables it out of frustration. A generic public-hostname detector would go
// red on this repo's many legitimate docs, npm, GitHub and AWS URLs, and a
// guard that cries wolf is a guard that gets deleted.
export const DENYLISTED_CSMS_DOMAINS = ["partnercsms.com", "evrest-anl.com"];

/** Returns every disclosure hit inside one file's decoded text. */
export type Matcher = (src: string) => string[];

export interface ScanResult {
  /** `<file>: <matched value>`, sorted. */
  offenders: string[];
  /** Files that are not decodable as UTF-8; skipped, never fatal. */
  undecodable: string[];
  /** Tracked files that could not be read from disk at all; skipped. */
  unreadable: string[];
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Case-insensitive denylisted-hostname matcher (D-16).
 *
 * Boundaries keep `partnercsms.community` and `mypartnercsms.company` out while keeping
 * the subdomain form `ocpp.partnercsms.com` in — a leading dot is a host separator,
 * a leading letter makes it a different registrable name.
 */
export function hostnameMatcher(domains: readonly string[] = DENYLISTED_CSMS_DOMAINS): Matcher {
  const patterns = domains.map(
    (d) => new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(d)}(?![A-Za-z0-9-])`, "gi"),
  );
  return (src) => {
    const hits: string[] = [];
    for (const pattern of patterns) {
      for (const m of src.matchAll(pattern)) hits.push(m[0]);
    }
    return hits;
  };
}

/**
 * The single scan code path. Both the real tracked-tree scan and every
 * planted-violation proof call this, so the fail-first behaviour is asserted
 * against exactly the code CI runs.
 */
export function scanFiles(files: readonly string[], readRoot: string, matchers: readonly Matcher[]): ScanResult {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const offenders: string[] = [];
  const undecodable: string[] = [];
  const unreadable: string[] = [];

  for (const file of files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(resolve(readRoot, file));
    } catch {
      // A tracked path that is not on disk right now (a pending delete, a
      // sparse checkout) must not abort the scan.
      unreadable.push(file);
      continue;
    }

    let src: string;
    try {
      src = decoder.decode(bytes);
    } catch {
      // A binary that slipped past the extension filter. Named in the output,
      // never fatal.
      undecodable.push(file);
      continue;
    }

    for (const match of matchers) {
      for (const hit of match(src)) offenders.push(`${file}: ${hit}`);
    }
  }

  offenders.sort();
  undecodable.sort();
  unreadable.sort();
  return { offenders, undecodable, unreadable };
}

/**
 * Enumerate tracked files under ROOTS (D-19).
 *
 * The `git` invocation is deliberately NOT degraded to a skip or a pass when
 * the binary is missing. CI is this guard's only unattended run, and some CI
 * base images ship no `git` by default — make sure yours installs it before
 * this scanner runs. A guard that can quietly not run is a guard that does
 * not exist.
 */
export function enumerateTrackedFiles(): string[] {
  let listing: string;
  try {
    listing = execFileSync("git", ["ls-files", ...ROOTS], { encoding: "utf-8" });
  } catch (err) {
    throw new Error(
      "disclosure-guard: could not enumerate tracked files — the `git` binary is " +
        "unavailable or `git ls-files` failed. This guard MUST NOT skip: CI is its only " +
        "unattended run, so make sure git is installed wherever CI runs this scanner. " +
        `Underlying error: ${(err as Error).message}`,
    );
  }
  return listing
    .split("\n")
    .filter(Boolean)
    .filter((f) => !BINARY_EXTENSIONS.test(f))
    // This file necessarily contains the patterns it asserts about.
    .filter((f) => f !== SELF_PATH);
}

// ── Real charge box identities (D-17, D-18) ──────────────────────────────────

export const DEFAULT_POOL_FILE = "vendor/private/partner-csms-pool.json";

/** Three states, never a boolean — mirrors the site_limit_injection triad. */
export type PoolState =
  | { status: "absent"; path: string }
  | { status: "present"; path: string; identities: string[] };

export function resolvePoolPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PARTNER_CSMS_POOL_FILE;
  return override !== undefined && override.trim() !== "" ? override : DEFAULT_POOL_FILE;
}

/**
 * Pull the charge box identities out of whatever shape the registrar settles
 * on for the pool file (43-04 leaves the field names to its own decision).
 * Returns null when no list of identities can be recovered — the caller turns
 * that into a hard failure, never a skip.
 */
function extractIdentities(parsed: unknown): string[] | null {
  if (Array.isArray(parsed)) {
    if (parsed.every((e) => typeof e === "string")) return parsed as string[];
    const fromObjects = parsed
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => e.charge_box_id ?? e.chargeBoxId ?? e.id)
      .filter((v): v is string => typeof v === "string");
    return fromObjects.length > 0 ? fromObjects : null;
  }

  if (typeof parsed === "object" && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["charge_box_ids", "chargeBoxIds", "identities", "chargers", "pool"]) {
      if (key in obj) return extractIdentities(obj[key]);
    }
    // A flat map keyed by identity, e.g. { "<cbid>": { ...per-charger record } }.
    // Every value must be a record, which is what keeps a metadata object like
    // { "count": 50 } from being misread as a pool holding one identity named
    // "count" — a false clean bill of health is worse than a hard failure.
    const keys = Object.keys(obj);
    if (keys.length > 0 && keys.every((k) => typeof obj[k] === "object" && obj[k] !== null)) return keys;
  }

  return null;
}

/**
 * Three-state pool load (D-17, D-18), mirroring the site_limit_injection
 * applied / failed / not_attempted triad rather than a boolean:
 *
 *   absent    → caller skips the identity half LOUDLY and still passes
 *   present   → identities held in memory for the whole scan
 *   malformed → throws. A corrupt secret-source must never be
 *               indistinguishable from an absent one.
 *
 * An empty identity list counts as malformed: a pool that checks nothing while
 * reporting that it ran is the exact repudiation this guard exists to prevent.
 */
export function loadPool(poolPath: string): PoolState {
  if (!existsSync(poolPath)) return { status: "absent", path: poolPath };

  let raw: string;
  try {
    raw = readFileSync(poolPath, "utf-8");
  } catch (err) {
    throw new Error(
      `disclosure-guard: charge box identity pool "${poolPath}" exists but could not be read. ` +
        `Failing closed rather than treating it as absent. Underlying error: ${(err as Error).message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `disclosure-guard: charge box identity pool "${poolPath}" is malformed — not valid JSON. ` +
        `A corrupt secret-source is not an absent one, so this fails instead of skipping. ` +
        `Underlying error: ${(err as Error).message}`,
    );
  }

  const identities = extractIdentities(parsed);
  if (identities === null || identities.length === 0) {
    throw new Error(
      `disclosure-guard: charge box identity pool "${poolPath}" is malformed — no non-empty list of ` +
        `identity strings could be read from it. Expected an array of strings, an array of objects ` +
        `carrying charge_box_id, an object with a charge_box_ids/identities/chargers list, or a map ` +
        `keyed by identity. Failing closed.`,
    );
  }

  return { status: "present", path: poolPath, identities };
}

/**
 * Case-SENSITIVE whole-token identity matcher (D-17).
 *
 * Case-sensitive because a charge box identity is an exact registered string,
 * and a case-folded match over 50 identities invites false positives against
 * ordinary prose. Token boundaries stop an identity that is merely a substring
 * of a longer unrelated token from being reported.
 */
export function identityMatcher(identities: readonly string[]): Matcher {
  const patterns = identities.map(
    (id) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(id)}(?![A-Za-z0-9_-])`, "g"),
  );
  return (src) => {
    const hits: string[] = [];
    for (const pattern of patterns) {
      for (const m of src.matchAll(pattern)) hits.push(m[0]);
    }
    return hits;
  };
}

/**
 * The D-18 visible skip. An explicit logged line, never a silent skip, so a
 * green pipeline can never be read as proof the identities were checked.
 */
/**
 * Emit a line so it actually reaches stdout.
 *
 * NOT `console.log`: vitest's default reporter intercepts console output and
 * prints it only for FAILING tests, so a `console.log` here would be invisible
 * on exactly the green run D-18 is written to annotate. `process.stdout.write`
 * bypasses the interception — verified against `npx vitest run` with the
 * default reporter, where the console form printed nothing and this form
 * printed the line.
 */
export function emit(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function skippedLine(poolPath: string): string {
  return (
    `SKIPPED: the disclosure-guard identity half did NOT run — no charge box identity pool at ` +
    `"${poolPath}". That file is untracked by design (.gitignore: vendor/private/), so CI can ` +
    `never see it. This green run is NOT proof that real charge box identities are absent from ` +
    `tracked files; it proves only that the hostname denylist half ran. To check identities, run ` +
    `this suite on the machine that holds the pool, or point PARTNER_CSMS_POOL_FILE at it.`
  );
}

// ── Test helpers ──────────────────────────────────────────────────────────────

/** A throwaway directory. Never let this guard's tests see a real path. */
function sandbox(): string {
  return mkdtempSync(join(tmpdir(), "disclosure-guard-"));
}

function plant(dir: string, name: string, content: string | Uint8Array): string {
  writeFileSync(join(dir, name), content);
  return name;
}

const PARTNER_CSMS_DOMAIN = DENYLISTED_CSMS_DOMAINS[0];
const EVREST_DOMAIN = DENYLISTED_CSMS_DOMAINS[1];

/**
 * A throwaway charge box identity, minted per call.
 *
 * Generated rather than written as a literal for two reasons: a fixture
 * identity literal in this tracked file would be indistinguishable at a glance
 * from a real one, and the "the guard stores no identity" assertion would have
 * to carve an exception for it.
 */
function fixtureIdentity(): string {
  return `FIXTURE-CBID-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
}

function writePool(dir: string, identities: string[] | string): string {
  const poolPath = join(dir, "partner-csms-pool.json");
  writeFileSync(poolPath, typeof identities === "string" ? identities : JSON.stringify({ charge_box_ids: identities }));
  return poolPath;
}

// ── Scope and declaration invariants ─────────────────────────────────────────

describe("disclosure guard — scope and denylist declarations", () => {

  it("pins .planning OUT of ROOTS, so widening scope is a deliberate edit and never a drift", () => {
    expect(ROOTS).not.toContain(".planning");
    expect(ROOTS.some((r) => r.startsWith(".planning"))).toBe(false);
  });

  it("scans exactly the nine roots a release ships from", () => {
    expect(ROOTS).toEqual(["scenarios", "docs", "tools", "server", "client", "adapters", "core", "metrics", "shared"]);
  });

  it("carries the two known partner domains on the denylist", () => {
    expect(DENYLISTED_CSMS_DOMAINS).toEqual(["partnercsms.com", "evrest-anl.com"]);
  });

  it("states the ROOTS scope rationale in the code, exactly once, above the array", () => {
    const src = readFileSync(resolve(process.cwd(), SELF_PATH), "utf-8");
    // Assembled, not written contiguously, so this assertion does not itself
    // become a second occurrence of the marker it counts.
    const marker = "ROOTS " + "scope:";
    const lines = src.split("\n");
    const markerLines = lines.filter((l) => l.includes(marker));
    expect(markerLines).toHaveLength(1);

    const markerIndex = lines.findIndex((l) => l.includes(marker));
    const arrayIndex = lines.findIndex((l) => l.startsWith("export const ROOTS"));
    expect(markerIndex).toBeGreaterThan(-1);
    expect(arrayIndex).toBeGreaterThan(markerIndex);

    // The rationale block must carry all four required statements.
    const block = lines.slice(markerIndex, arrayIndex).join("\n");
    expect(block).toMatch(/BY DESIGN/);
    expect(block).toMatch(/allowlist/);
    expect(block).toMatch(/release/);
    expect(block).toMatch(/43-CONTEXT\.md/);
  });

  it("enumerates through git and cannot be neutered into a skip when git is missing", () => {
    const src = readFileSync(resolve(process.cwd(), SELF_PATH), "utf-8");
    expect(src.split("\n").filter((l) => l.includes("execFileSync")).length).toBeGreaterThanOrEqual(1);
    // No bare swallow-everything catch anywhere in the guard.
    expect(src).not.toMatch(/catch\s*\{\s*\}/);
    // No skipped test — D-18 requires a logged reason, never a silent skip.
    expect(src).not.toContain("it" + ".skip(");
    expect(src).not.toContain("describe" + ".skip(");
  });

});

// ── Hostname denylist scan ───────────────────────────────────────────────────

describe("disclosure guard — hostname denylist scan", () => {

  it("reports a planted denylisted hostname, naming the file", () => {
    const dir = sandbox();
    const file = plant(dir, "leaky.yaml", `csms_url: wss://ocpp.${PARTNER_CSMS_DOMAIN}/org\n`);
    const result = scanFiles([file], dir, [hostnameMatcher()]);
    expect(result.offenders).toHaveLength(1);
    expect(result.offenders[0].startsWith(`${file}: `)).toBe(true);
    expect(result.offenders[0]).toContain(PARTNER_CSMS_DOMAIN);
  });

  it("matches case-insensitively", () => {
    const dir = sandbox();
    const file = plant(dir, "shouty.md", `Endpoint: WSS://OCPP.${PARTNER_CSMS_DOMAIN.toUpperCase()}/ORG\n`);
    const result = scanFiles([file], dir, [hostnameMatcher()]);
    expect(result.offenders).toHaveLength(1);
    expect(result.offenders[0].startsWith(`${file}: `)).toBe(true);
  });

  it("reports a hostname that is the whole file with no trailing newline", () => {
    const dir = sandbox();
    const file = plant(dir, "bare.txt", EVREST_DOMAIN);
    const result = scanFiles([file], dir, [hostnameMatcher()]);
    expect(result.offenders).toEqual([`${file}: ${EVREST_DOMAIN}`]);
  });

  it("reports a hostname at the start of a file, after a URL scheme, and inside a code comment", () => {
    const dir = sandbox();
    const atStart = plant(dir, "a-start.txt", `${PARTNER_CSMS_DOMAIN} is the host\n`);
    const inUrl = plant(dir, "b-url.ts", `const u = "wss://ocpp.${PARTNER_CSMS_DOMAIN}/acme";\n`);
    const inComment = plant(dir, "c-comment.ts", `// talk to ${PARTNER_CSMS_DOMAIN} here\nexport const x = 1;\n`);
    const result = scanFiles([atStart, inUrl, inComment], dir, [hostnameMatcher()]);
    expect(result.offenders).toHaveLength(3);
    expect(result.offenders.map((o) => o.split(":")[0])).toEqual(["a-start.txt", "b-url.ts", "c-comment.ts"]);
  });

  it("does not report a domain that merely resembles a denylist entry", () => {
    const dir = sandbox();
    const file = plant(
      dir,
      "lookalike.md",
      `See partnercsms.community and mypartnercsms.company and ${EVREST_DOMAIN}pute for details.\n`,
    );
    const result = scanFiles([file], dir, [hostnameMatcher()]);
    expect(result.offenders).toEqual([]);
  });

  it("returns no offenders for an empty file list and does not throw", () => {
    const dir = sandbox();
    const result = scanFiles([], dir, [hostnameMatcher()]);
    expect(result.offenders).toEqual([]);
    expect(result.undecodable).toEqual([]);
  });

  it("returns no offenders for an empty tracked file", () => {
    const dir = sandbox();
    const file = plant(dir, "empty.txt", "");
    const result = scanFiles([file], dir, [hostnameMatcher()]);
    expect(result.offenders).toEqual([]);
  });

  it("returns no offenders and does not crash for a ROOTS entry that matches no tracked files", () => {
    const listed = execFileSync("git", ["ls-files", "no-such-root-a1b2c3"], { encoding: "utf-8" })
      .split("\n")
      .filter(Boolean);
    expect(listed).toEqual([]);
    const result = scanFiles(listed, process.cwd(), [hostnameMatcher()]);
    expect(result.offenders).toEqual([]);
  });

  it("skips a file that is not decodable as UTF-8, names it, and keeps scanning", () => {
    const dir = sandbox();
    const binary = plant(dir, "weird.dat", Uint8Array.from([0xff, 0xfe, 0xff, 0x00, 0xc3, 0x28]));
    const text = plant(dir, "leaky.txt", `host=${PARTNER_CSMS_DOMAIN}\n`);
    const result = scanFiles([binary, text], dir, [hostnameMatcher()]);
    expect(result.undecodable).toEqual([binary]);
    expect(result.offenders).toEqual([`${text}: ${PARTNER_CSMS_DOMAIN}`]);
  });

  it("returns a deterministically sorted offender list", () => {
    const dir = sandbox();
    const z = plant(dir, "z-last.txt", `${PARTNER_CSMS_DOMAIN}\n`);
    const a = plant(dir, "a-first.txt", `${PARTNER_CSMS_DOMAIN}\n`);
    const first = scanFiles([z, a], dir, [hostnameMatcher()]);
    const second = scanFiles([a, z], dir, [hostnameMatcher()]);
    expect(first.offenders).toEqual(first.offenders.slice().sort());
    expect(first.offenders).toEqual(second.offenders);
  });

  it("FAILS HARD when the git binary is unavailable — it never skips", () => {
    const emptyBin = sandbox();
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = emptyBin;
      expect(() => enumerateTrackedFiles()).toThrow(/git/i);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("no tracked file under the nine scanned roots names a denylisted CSMS host", () => {
    const tracked = enumerateTrackedFiles();
    expect(tracked.length).toBeGreaterThan(0);
    expect(tracked).not.toContain(SELF_PATH);

    const result = scanFiles(tracked, process.cwd(), [hostnameMatcher()]);
    if (result.undecodable.length > 0) {
      emit(`disclosure-guard: skipped ${result.undecodable.length} undecodable file(s): ${result.undecodable.join(", ")}`);
    }
    if (result.unreadable.length > 0) {
      emit(`disclosure-guard: skipped ${result.unreadable.length} unreadable file(s): ${result.unreadable.join(", ")}`);
    }
    expect(result.offenders).toEqual([]);
  });

});

// ── Real charge box identity scan ────────────────────────────────────────────

describe("disclosure guard — real charge box identity scan", () => {

  it("resolves the pool path from PARTNER_CSMS_POOL_FILE, falling back to the default", () => {
    expect(resolvePoolPath({} as NodeJS.ProcessEnv)).toBe(DEFAULT_POOL_FILE);
    expect(resolvePoolPath({ PARTNER_CSMS_POOL_FILE: "" } as NodeJS.ProcessEnv)).toBe(DEFAULT_POOL_FILE);
    expect(resolvePoolPath({ PARTNER_CSMS_POOL_FILE: "   " } as NodeJS.ProcessEnv)).toBe(DEFAULT_POOL_FILE);
    expect(resolvePoolPath({ PARTNER_CSMS_POOL_FILE: "/tmp/elsewhere.json" } as NodeJS.ProcessEnv)).toBe("/tmp/elsewhere.json");
  });

  it("reports a tracked file that names a real identity from the pool", () => {
    const dir = sandbox();
    const a = fixtureIdentity();
    const b = fixtureIdentity();
    const poolPath = writePool(dir, [a, b]);
    const pool = loadPool(poolPath);
    expect(pool.status).toBe("present");
    if (pool.status !== "present") throw new Error("unreachable");
    expect(pool.identities).toEqual([a, b]);

    const file = plant(dir, "scenario.yaml", `cbid_overrides:\n  vcn_0: ${a}\n`);
    const result = scanFiles([file], dir, [identityMatcher(pool.identities)]);
    expect(result.offenders).toEqual([`${file}: ${a}`]);
  });

  it("reports nothing when the pool is present and no tracked file names an identity", () => {
    const dir = sandbox();
    const poolPath = writePool(dir, [fixtureIdentity(), fixtureIdentity()]);
    const pool = loadPool(poolPath);
    if (pool.status !== "present") throw new Error("unreachable");
    const file = plant(dir, "clean.yaml", "cbid_prefix: CONN\nvcn_count: 6\n");
    const result = scanFiles([file], dir, [identityMatcher(pool.identities)]);
    expect(result.offenders).toEqual([]);
  });

  it("matches identities case-sensitively and only as whole tokens", () => {
    const dir = sandbox();
    const id = fixtureIdentity();
    const lower = plant(dir, "lower.txt", `${id.toLowerCase()}\n`);
    const embedded = plant(dir, "embedded.txt", `PREFIX${id}SUFFIX\n`);
    const exact = plant(dir, "exact.txt", `id = "${id}"\n`);
    const result = scanFiles([lower, embedded, exact], dir, [identityMatcher([id])]);
    expect(result.offenders).toEqual([`${exact}: ${id}`]);
  });

  it("reports the pool as absent, without throwing, when the file does not exist", () => {
    const dir = sandbox();
    const missing = join(dir, "no-such-pool.json");
    const pool = loadPool(missing);
    expect(pool.status).toBe("absent");
    expect(pool.path).toBe(missing);
  });

  it("emits a SKIPPED line naming the pool path and saying the identity half did not run", () => {
    const line = skippedLine("/sandbox/partner-csms-pool.json");
    expect(line).toMatch(/SKIPPED/);
    expect(line).toContain("/sandbox/partner-csms-pool.json");
    expect(line).toMatch(/untracked/i);
    expect(line).toMatch(/not\s+proof|NOT\s+proof/);
  });

  it("FAILS, naming the path, when the pool file is present but is not JSON", () => {
    const dir = sandbox();
    const poolPath = writePool(dir, "not json");
    expect(() => loadPool(poolPath)).toThrow(new RegExp(escapeRegex(poolPath)));
    expect(() => loadPool(poolPath)).toThrow(/malformed/i);
  });

  it("FAILS, naming the path, when the pool file holds no usable list of identities", () => {
    for (const body of ['[1, 2, 3]', '{"count": 50}', '[]', '"a string"', 'null']) {
      const dir = sandbox();
      const poolPath = writePool(dir, body);
      expect(() => loadPool(poolPath), `body: ${body}`).toThrow(new RegExp(escapeRegex(poolPath)));
    }
  });

  it("reads the pool exactly once, so a pool rewritten mid-scan cannot split a match", () => {
    const dir = sandbox();
    const id = fixtureIdentity();
    const poolPath = writePool(dir, [id]);
    const pool = loadPool(poolPath);
    if (pool.status !== "present") throw new Error("unreachable");

    // The pool is gone from disk from here on. The scan must still work off the
    // list it already holds in memory.
    rmSync(poolPath);
    const file = plant(dir, "leak.yaml", `charge_box_id: ${id}\n`);
    const result = scanFiles([file], dir, [identityMatcher(pool.identities)]);
    expect(result.offenders).toEqual([`${file}: ${id}`]);
  });

  it("stores no identity — it compares against the pool and writes nothing back", () => {
    const selfPath = resolve(process.cwd(), SELF_PATH);
    const before = readFileSync(selfPath, "utf-8");

    const dir = sandbox();
    const ids = [fixtureIdentity(), fixtureIdentity()];
    const poolPath = writePool(dir, ids);
    const pool = loadPool(poolPath);
    if (pool.status !== "present") throw new Error("unreachable");
    const file = plant(dir, "leak.yaml", `charge_box_id: ${ids[0]}\n`);
    scanFiles([file], dir, [identityMatcher(pool.identities)]);

    const after = readFileSync(selfPath, "utf-8");
    expect(after).toBe(before);
    for (const id of ids) expect(after).not.toContain(id);

    // And if a real pool exists on this machine, none of its identities may
    // appear in this file either.
    const realPath = resolve(process.cwd(), resolvePoolPath());
    if (existsSync(realPath)) {
      const realPool = loadPool(realPath);
      if (realPool.status === "present") {
        for (const id of realPool.identities) expect(after).not.toContain(id);
      }
    }
  });

  it("no tracked file names a real charge box identity — or says loudly that it did not check", () => {
    const poolPath = resolvePoolPath();
    const pool = loadPool(resolve(process.cwd(), poolPath));

    if (pool.status === "absent") {
      emit(skippedLine(pool.path));
      expect(pool.status).toBe("absent");
      return;
    }

    const tracked = enumerateTrackedFiles();
    const result = scanFiles(tracked, process.cwd(), [identityMatcher(pool.identities)]);
    emit(`disclosure-guard: identity half CHECKED ${pool.identities.length} identities from ${pool.path} across ${tracked.length} tracked files.`);
    expect(result.offenders).toEqual([]);
  });

});

// ── End-to-end proofs against a real `vitest run` ────────────────────────────
//
// The two assertions below are about the SUITE's observable behaviour, not a
// function's return value: an operator reading a terminal, and CI reading an
// exit code, are the actual consumers of D-18. Asserting the string a helper
// returns would not catch the failure mode this guard exists to prevent — a
// skip notice emitted through a channel the default reporter swallows.
//
// Each spawns this same file under `vitest run` with PARTNER_CSMS_POOL_FILE pointed
// at a sandbox. RECURSE_GUARD stops the child from spawning a grandchild.

const RECURSE_GUARD = "DISCLOSURE_GUARD_CHILD_RUN";

/** The single test whose observable output both proofs are about. */
const IDENTITY_TEST_NAME = "no tracked file names a real charge box identity";

/**
 * Narrowed to one test and one fork on purpose. A full nested suite run costs
 * enough CPU to destabilise the timing-sensitive suites (scale_regression,
 * the bash sha256 derivations) when `npm test` runs every file in parallel.
 * Neither assertion below is weakened by the narrowing: each checks the
 * child's actual stdout and exit code, so a filter that matched nothing would
 * fail them rather than pass vacuously.
 */
function runSelfUnderVitest(poolPath: string) {
  return spawnSync(
    "npx",
    ["vitest", "run", SELF_PATH, "-t", IDENTITY_TEST_NAME, "--maxWorkers=1"],
    {
      cwd: process.cwd(),
      encoding: "utf-8",
      env: { ...process.env, PARTNER_CSMS_POOL_FILE: poolPath, [RECURSE_GUARD]: "1" },
    },
  );
}

describe("disclosure guard — observable behaviour of a real suite run", () => {

  it("exits 0 and prints the SKIPPED line to stdout when the pool is absent", { timeout: 120_000 }, () => {
    if (process.env[RECURSE_GUARD] === "1") return; // child of the run below
    const missing = join(sandbox(), "no-such-pool.json");
    const run = runSelfUnderVitest(missing);
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    expect(output).toMatch(/SKIPPED/);
    expect(output).toContain(missing);
    expect(run.status).toBe(0);
  });

  it("exits non-zero, naming the path, when the pool file is malformed", { timeout: 120_000 }, () => {
    if (process.env[RECURSE_GUARD] === "1") return; // child of the run below
    const dir = sandbox();
    const poolPath = join(dir, "partner-csms-pool.json");
    writeFileSync(poolPath, "not json");
    const run = runSelfUnderVitest(poolPath);
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    expect(run.status).not.toBe(0);
    expect(output).toContain(poolPath);
    expect(output).toMatch(/malformed/i);
  });

});

// ── .env.example PARTNER_CSMS_* hygiene (closes the 43-04 Blocker) ─────────────────
//
// `.env.example` is TRACKED, so every value in it ships. ROOTS above cannot
// reach it — the list is nine directories and this file sits at the repo root —
// so the denylist scan never sees it. That is the hole this block closes.
//
// 43-04 specified this guard and could not write it: a user-level permission
// rule denied every `.env*` path, so neither `.env.example` nor its test could
// be authored. The rule was narrowed to carve out `.env.example` on 2026-09-24
// and the block was appended, so the guard is now writable and is written here.
//
// It lives beside the other disclosure guards rather than in
// tools/partner-csms-registrar.test.ts because it is a tracked-tree hygiene scan, not
// a test of registrar behaviour — and because 43-07 is concurrently editing
// that file.

export const ENV_EXAMPLE_PATH = ".env.example";

/** The variables the block MUST declare. Guards against vacuous success. */
export const REQUIRED_PARTNER_CSMS_KEYS = [
  "PARTNER_CSMS_ORG_ID",
  "PARTNER_CSMS_PROJECT_ID",
  "PARTNER_CSMS_ORG_CODE",
  "PARTNER_CSMS_API_BASE_URL",
  "PARTNER_CSMS_CBID_PREFIX",
];

/** Path characters. Anything else in a non-empty value is suspicious. */
const PATH_SHAPE = /^[A-Za-z0-9._/-]+$/;

/**
 * Report every `PARTNER_CSMS_*` line in `.env.example` whose value is not legal.
 *
 * Legal is deliberately narrow — empty, or a path. A value is an offender when
 * it contains `://` (a URL, so a hostname), when it carries no `/` (so it is a
 * bare token: an org code, an API host, or the identity prefix SEC-08 forbids),
 * or when it holds a character no path needs.
 *
 * `#` is called out separately because `.env.example`'s own header records the
 * trap: Node's parser reads `KEY=   # note` as an EMPTY STRING, not as unset,
 * so a trailing comment silently defeats a `??` fallback.
 *
 * Pure, and takes the source as an argument, so the offender paths can be
 * exercised against synthetic input without writing a bad value to the real
 * tracked file.
 */
export function scanEnvExampleForPartnerCsmsValues(src: string): string[] {
  const offenders: string[] = [];
  const lines = src.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /^(PARTNER_CSMS_[A-Z0-9_]*)=(.*)$/.exec(line);
    if (match === null) continue;
    const [, key, rawValue] = match;
    const where = `${ENV_EXAMPLE_PATH}:${i + 1}: ${key}`;

    if (rawValue.includes("#")) {
      offenders.push(`${where} — trailing '#' makes this an empty string, not unset`);
      continue;
    }
    const value = rawValue.trim();
    if (value === "") continue;

    if (value.includes("://")) {
      offenders.push(`${where} — value is a URL; a real endpoint must never be committed`);
    } else if (!value.includes("/")) {
      offenders.push(
        `${where} — value is a bare token, not a path; an org code, hostname or the ` +
          `SEC-08 identity prefix must never be committed`,
      );
    } else if (!PATH_SHAPE.test(value)) {
      offenders.push(`${where} — value is not a plain filesystem path`);
    }
  }

  return offenders.sort();
}

describe("disclosure guard — .env.example PARTNER_CSMS_* values", () => {

  const source = () => readFileSync(resolve(process.cwd(), ENV_EXAMPLE_PATH), "utf-8");

  // Without this the scan below passes on a file with no PARTNER_CSMS lines at all,
  // which is exactly the state 43-04 was blocked in. Zero offenders out of zero
  // lines is not a guarantee.
  it.each(REQUIRED_PARTNER_CSMS_KEYS)("declares %s", (key) => {
    expect(source()).toMatch(new RegExp(`^${key}=`, "m"));
  });

  it("commits no real value on any PARTNER_CSMS_* line", () => {
    expect(scanEnvExampleForPartnerCsmsValues(source())).toEqual([]);
  });

  // The scanner's own teeth. Each case is a value that must NOT survive review;
  // if the scanner stops catching one, the assertion below goes red rather than
  // the tracked file silently gaining a secret.
  it.each([
    ["a URL", "PARTNER_CSMS_API_BASE_URL=https://api.example.invalid", /URL/],
    ["a bare hostname", "PARTNER_CSMS_API_BASE_URL=api.example.invalid", /bare token/],
    ["an identity prefix", "PARTNER_CSMS_CBID_PREFIX=SOMEPREFIX", /bare token/],
    ["an org code", "PARTNER_CSMS_ORG_CODE=acme", /bare token/],
    ["a trailing comment", "PARTNER_CSMS_ORG_ID=   # fill me in", /empty string/],
  ])("catches %s", (_label, line, expected) => {
    const offenders = scanEnvExampleForPartnerCsmsValues(line);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toMatch(expected);
  });

  it("accepts the two optional path defaults", () => {
    const legal = [
      "PARTNER_CSMS_CREDENTIALS_FILE=vendor/private/csms-credentials.json",
      "PARTNER_CSMS_POOL_FILE=vendor/private/partner-csms-pool.json",
      "PARTNER_CSMS_ORG_ID=",
    ].join("\n");
    expect(scanEnvExampleForPartnerCsmsValues(legal)).toEqual([]);
  });

  it("ignores non-PARTNER_CSMS lines, so it cannot fail on unrelated settings", () => {
    expect(
      scanEnvExampleForPartnerCsmsValues("DATABASE_URL=postgresql://user:password@host:5432/dbname"),
    ).toEqual([]);
  });

});
