// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Plan 15-01 Task 1 — Bridge writes scorecard to metricsJson only.
 *
 * Asserts that the success-path and failure-path updateRun() calls in
 * server/bridge.ts no longer include the legacy `assertionResults` key.
 *
 * This test inspects the source text of bridge.ts and storage.ts directly
 * rather than running the full bridge — the bridge has many heavy
 * dependencies (adapters, scheduler, telemetry writer, clock) and we only
 * care about the write-payload key shape. A grep-style assertion catches
 * regressions deterministically with zero infrastructure cost.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const BRIDGE_SOURCE = readFileSync(
  join(process.cwd(), "server", "bridge.ts"),
  "utf-8",
);

const STORAGE_SOURCE = readFileSync(
  join(process.cwd(), "server", "storage.ts"),
  "utf-8",
);

describe("Plan 15-01: bridge writes scorecard to metricsJson only", () => {
  it("server/bridge.ts contains zero references to assertionResults", () => {
    // Filter out any commented-out lines (lines whose first non-whitespace is //)
    const offending = BRIDGE_SOURCE.split("\n").filter((line) => {
      if (!line.includes("assertionResults")) return false;
      const trimmed = line.trim();
      if (trimmed.startsWith("//")) return false;
      return true;
    });
    expect(offending).toEqual([]);
  });

  it("server/bridge.ts success-path updateRun call includes metricsJson", () => {
    // Sanity check: success path still writes scorecard to metricsJson.
    expect(BRIDGE_SOURCE).toMatch(/metricsJson:\s*scorecard\s*\?\?\s*undefined/);
  });

  it("server/bridge.ts failure-path updateRun call writes error envelope to metricsJson", () => {
    // The catch block should write { error: errorMessage } to metricsJson, not assertionResults.
    expect(BRIDGE_SOURCE).toMatch(
      /metricsJson:\s*\{\s*error:\s*errorMessage\s*\}\s+as\s+Record<string,\s*unknown>/,
    );
  });

  it("server/storage.ts MemStorage.createRun no longer seeds assertionResults", () => {
    // Filter comment lines so a future explanatory comment doesn't trip the test.
    const offending = STORAGE_SOURCE.split("\n").filter((line) => {
      if (!line.includes("assertionResults")) return false;
      const trimmed = line.trim();
      if (trimmed.startsWith("//")) return false;
      return true;
    });
    expect(offending).toEqual([]);
  });

  it("server/storage.ts still seeds metricsJson: null for new runs", () => {
    expect(STORAGE_SOURCE).toMatch(/metricsJson:\s*null/);
  });
});
