// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Build-time "am I running from dist/?" flag, and the worker entry points that
 * depend on it (F145).
 *
 * Two code paths spawn a worker, and both hard-coded a path that only exists in
 * the source tree:
 *
 *   - `server/routes.ts` loaded `aiAnalysisWorkerShim.mjs`, which registers the
 *     `tsx` ESM hook and then imports `aiAnalysisWorker.ts`.
 *   - `metrics/score.ts` spawned `node_modules/.bin/tsx` on `score.worker.ts`.
 *
 * Neither the `.mjs` shim, the `.ts` sources, nor `tsx` itself (a
 * devDependency) exists in a production install, so AI analysis and the
 * streaming scorecard both died on first use from a built bundle. `npm run dev`
 * hid it, because there the source tree IS the deployment.
 *
 * `script/build.ts` sets `process.env.VCN_BENCH_BUNDLED` to `"1"` via esbuild
 * `define`, which is a purely textual substitution at build time — the built
 * bundle contains the literal `"1" === "1"`, and no environment variable is
 * read in production. Running from source leaves the variable unset, so the
 * dev entry points are chosen. Do not set `VCN_BENCH_BUNDLED` by hand; it is a
 * build marker, not a switch.
 */

/** True when this code was bundled into `dist/` by `script/build.ts`. */
export const IS_BUNDLED = process.env.VCN_BENCH_BUNDLED === "1";

/**
 * Entry point for the AI-analysis worker thread, resolved by the caller against
 * its own `import.meta.url`.
 *
 * Bundled, the worker is a self-contained esbuild output sitting next to
 * `dist/index.js`, so it needs no `tsx` hook and the shim is not built at all.
 * From source, the shim is still required: worker threads do not inherit the
 * parent's `--import tsx` flag.
 */
export function aiWorkerEntry(bundled: boolean): string {
  return bundled ? "./aiAnalysisWorker.js" : "./aiAnalysisWorkerShim.mjs";
}

/**
 * Filename of the scorecard worker, resolved by the caller against its own
 * `__dirname` — `metrics/` from source, `dist/` when bundled.
 */
export function scoreWorkerEntry(bundled: boolean): string {
  return bundled ? "score.worker.js" : "score.worker.ts";
}
