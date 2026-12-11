// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.scenario-limits.test.ts — Phase 47 Plan 07 (COPY-01).
 *
 * Lint pin for the scenario-authoring "Site Limit" rename: PropertiesPanel,
 * scenarioValidation, and RunFromBuilderModal must stay free of "cap"/
 * "setpoint" wording in display copy.
 *
 * scenarioValidation.ts legitimately names the Scenario Builder's distinct
 * `control.setpoint` timeline-block type at L223 ("Setpoint ... exceeds model
 * maxPowerKw") — that is a feature name, not the site-ceiling wording this
 * plan renames, so it is linted with CAP_ONLY_BANNED_WORDS (only "cap"/
 * "capped" banned, "setpoint" allowed). The other two files use the default
 * rule set, which bans "setpoint" too — neither of them names that block type.
 */
import { describe, it, expect } from "vitest";
import { lintFiles, CAP_ONLY_BANNED_WORDS } from "./copy-lint";

describe("COPY-01: Site Limit scenario-authoring files pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/scenarios/PropertiesPanel.tsx",
    "client/src/lib/scenarioValidation.ts",
    "client/src/components/scenarios/RunFromBuilderModal.tsx",
  ];
  const findings = lintFiles(targets, {
    "client/src/lib/scenarioValidation.ts": { bannedWords: CAP_ONLY_BANNED_WORDS },
  });

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
