// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.run-screens.test.ts — Phase 47 Plan 04 (COPY-01 / A11Y-01).
 *
 * Pins the Run Detail sweep (AI Analysis tab, scorecard categories, the
 * run-detail page itself) to zero copy-lint findings, the same pattern
 * `copy-rules.shell.test.ts` established for Plan 02's files. Task 1 adds
 * AiAnalysisTab.tsx; Task 2 appends scorecard-categories.tsx and
 * run-detail.tsx to this same list.
 */
import { describe, it, expect } from "vitest";
import { lintFiles } from "./copy-lint";

describe("COPY-01: Run Detail sweep files pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/run/AiAnalysisTab.tsx",
    "client/src/components/run/scorecard-categories.tsx",
    "client/src/pages/run-detail.tsx",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
