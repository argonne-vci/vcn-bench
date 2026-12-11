// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { IS_BUNDLED, aiWorkerEntry, scoreWorkerEntry } from "./bundled.js";

/**
 * F145 — the entry-point choice that decides whether AI analysis and the streaming
 * scorecard work from a built bundle. These assert the mapping; that the files the
 * bundled branch names are actually emitted is proved by script/ci-worker-smoke.mjs,
 * which runs both built workers in CI.
 */
describe("worker entry-point resolution", () => {
  it("uses the tsx shim from source and the standalone bundle from dist", () => {
    // From source, worker threads do not inherit --import tsx, so the shim is required.
    expect(aiWorkerEntry(false)).toBe("./aiAnalysisWorkerShim.mjs");
    // Bundled, the worker is self-contained and the shim is not built at all.
    expect(aiWorkerEntry(true)).toBe("./aiAnalysisWorker.js");
  });

  it("names the .ts scorecard worker from source and the .js one from dist", () => {
    expect(scoreWorkerEntry(false)).toBe("score.worker.ts");
    expect(scoreWorkerEntry(true)).toBe("score.worker.js");
  });

  it("resolves to the source entry points under the test runner", () => {
    // Vitest runs from source, so nothing may have flipped the build marker. If this
    // fails, something is setting VCN_BENCH_BUNDLED by hand — it is a build marker, not a
    // switch, and setting it would point the dev server at a dist/ that may not exist.
    expect(IS_BUNDLED).toBe(false);
    expect(aiWorkerEntry(IS_BUNDLED)).toBe("./aiAnalysisWorkerShim.mjs");
    expect(scoreWorkerEntry(IS_BUNDLED)).toBe("score.worker.ts");
  });
});
