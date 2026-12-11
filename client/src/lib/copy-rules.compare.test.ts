// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.compare.test.ts — Phase 47 Plan 12 (COPY-01 / A11Y-01).
 *
 * Lint pin for the Compare view's components (header, compare bar, scorecard,
 * overlay chart) — proves each file has zero copy-lint findings, same shape
 * as Plan 47-02's copy-rules.shell.test.ts.
 *
 * Task 1 pins compare-header.tsx and compare-bar.tsx; Task 2 appends
 * compare-scorecard.tsx and compare-overlay-chart.tsx.
 */
import { describe, it, expect } from "vitest";
import { lintFiles } from "./copy-lint";

describe("COPY-01: Compare view files pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/run/compare-header.tsx",
    "client/src/components/layout/compare-bar.tsx",
    "client/src/components/run/compare-scorecard.tsx",
    "client/src/components/run/compare-overlay-chart.tsx",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
