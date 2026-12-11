// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.runs.test.ts — Phase 47 Plan 05 (COPY-01 / A11Y-01).
 *
 * Pins the Run History, truncation-notice and Compare-page wording/markup
 * fixes this plan makes: zero copy-lint findings across all three files.
 * Task 1 covered run-list.tsx; Task 2 appends truncated-warning-banner.tsx
 * and run-compare.tsx now that their own wording fixes have landed.
 */
import { describe, it, expect } from "vitest";
import { lintFiles } from "./copy-lint";

describe("COPY-01/A11Y-01: Run History, truncation notices and Compare pass copy-lint", () => {
  const targets = [
    "client/src/pages/run-list.tsx",
    "client/src/components/run/truncated-warning-banner.tsx",
    "client/src/pages/run-compare.tsx",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
