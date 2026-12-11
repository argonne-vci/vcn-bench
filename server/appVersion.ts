// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Four-tier boot-time version resolver (D-09, D-10, D-11).
 *
 * No version source exists anywhere else in the repository, so this is a
 * from-scratch resolver, not an extension of an existing one.
 *
 * Resolution order, first hit wins:
 *   1. `process.env.APP_VERSION` — an operator-declared override, returned verbatim.
 *   2. The build-time-baked short SHA (`process.env.VCN_BENCH_BUILD_SHA`, set by
 *      `script/build.ts`'s esbuild `define`), formatted as
 *      `{package.version}+{bakedSha}`. Deliberately never spawns a child
 *      process — this is the tier a git-less production container relies on.
 *   3. `git rev-parse --short HEAD` at runtime, formatted the same way, with a
 *      trailing `-dirty` when `git status --porcelain` is non-empty.
 *   4. The literal string `"unknown"` when no git binary/repository is
 *      available — this must never throw, since the CI `build` job boots the
 *      bundled `dist/index.js` inside a git-less image and smoke-tests it
 *      (`script/ci-smoke.mjs`); an uncaught spawn error here would turn a
 *      green pipeline red at boot.
 *
 * Computed once at module load and cached in `APP_VERSION`, mirroring the
 * `IS_BUNDLED` idiom in `shared/bundled.ts`. Never recompute per request or
 * per run.
 *
 * Lives in `server/` rather than `shared/` because it shells out through
 * `child_process`, which has no browser equivalent; nothing on the client may
 * import it.
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

export interface AppVersionDeps {
  env: NodeJS.ProcessEnv;
  /** Runs `git <args>` and returns trimmed stdout, or null on any failure. */
  runGit: (args: string[]) => string | null;
  packageVersion: string;
}

/**
 * Single spawnSync call site in this module. Guarded on both `error` and
 * `status` before reading `stdout` — a spawn error (no git binary), a
 * non-zero exit (no `.git` directory), or any other unexpected condition
 * falls through to `null` rather than throwing.
 */
function defaultRunGit(args: string[]): string | null {
  try {
    const result = spawnSync("git", args, { encoding: "utf8" });
    if (result.error || result.status !== 0) {
      return null;
    }
    return result.stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Reads `package.json`'s `version` field via `readFileSync` + `JSON.parse`
 * against a path resolved from `import.meta.url` — not a JSON import, which
 * behaves differently under tsx and under the esbuild bundle. Resolving one
 * directory up from this module's own location lands on the repo root both
 * from source (`server/appVersion.ts` -> `..`) and bundled
 * (`dist/index.js` -> `..`), since `dist/` sits one level under the root.
 */
function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const defaultDeps: AppVersionDeps = {
  env: process.env,
  runGit: defaultRunGit,
  packageVersion: readPackageVersion(),
};

/** Pure, injectable resolver — every tier is testable without monkey-patching `child_process`. */
export function resolveAppVersion(deps: AppVersionDeps): string {
  const { env, runGit, packageVersion } = deps;

  if (env.APP_VERSION) {
    return env.APP_VERSION;
  }

  const bakedSha = env.VCN_BENCH_BUILD_SHA;
  if (bakedSha) {
    // Tier 2: never spawns a child process, never checks dirtiness. This is
    // the tier a git-less production container relies on.
    return `${packageVersion}+${bakedSha}`;
  }

  const shortSha = runGit(["rev-parse", "--short", "HEAD"]);
  if (shortSha) {
    const status = runGit(["status", "--porcelain"]);
    const dirty = status !== null && status.length > 0;
    return `${packageVersion}+${shortSha}${dirty ? "-dirty" : ""}`;
  }

  return "unknown";
}

/** Computed once at module load; reused for the process lifetime (RMETA-02). */
export const APP_VERSION = resolveAppVersion(defaultDeps);
