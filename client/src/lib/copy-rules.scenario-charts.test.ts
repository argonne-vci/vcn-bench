// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.scenario-charts.test.ts — Phase 47 Plan 13 (COPY-01).
 *
 * Pins the scenario chart files split out of Plan 47-07 to a passing
 * copy-lint state. DemandEnvelopeChart.tsx uses CAP_ONLY_BANNED_WORDS
 * because its "Setpoint" labels name the Scenario Builder's distinct
 * control.setpoint timeline-block type (STATE.md 2026-11-02 resolution #1).
 * Task 2 appends DisaggregationChart.tsx and FitQualityChart.tsx with the
 * default rule set.
 */
import { describe, it, expect } from "vitest";
import { lintFiles, CAP_ONLY_BANNED_WORDS } from "./copy-lint";

const TARGETS = [
  "client/src/components/scenarios/preview/DemandEnvelopeChart.tsx",
  "client/src/components/scenarios/preview/PhysicsPreviewChart.tsx",
  "client/src/components/scenarios/disaggregation/DisaggregationChart.tsx",
  "client/src/components/scenarios/fleet-from-profile/FitQualityChart.tsx",
];

const PER_FILE_OPTIONS: Record<string, { bannedWords: RegExp }> = {
  "client/src/components/scenarios/preview/DemandEnvelopeChart.tsx": {
    bannedWords: CAP_ONLY_BANNED_WORDS,
  },
};

describe("COPY-01: scenario chart files pass copy-lint", () => {
  const findings = lintFiles(TARGETS, PER_FILE_OPTIONS);

  for (const target of TARGETS) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
