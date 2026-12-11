// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.scenario-list.test.ts — Phase 47 Plan 06 (COPY-01 / A11Y-01).
 *
 * Pins the Scenarios list, template picker, and CSV-upload screens'
 * compliance with copy-lint: every clickable element is a real <button>, and
 * no instructing/restating sublines remain.
 *
 * Task 1 lints the Scenarios list surface. Task 2 appends the template
 * picker and the two CSV upload zones (DisaggregationPanel is linted with
 * CAP_ONLY_BANNED_WORDS since its "Scheduled Setpoints" title names the
 * Scenario Builder's distinct control.setpoint block type — unchanged this
 * phase per STATE.md 2026-11-02 resolution #1).
 */
import { describe, it, expect } from "vitest";
import { lintFiles, CAP_ONLY_BANNED_WORDS } from "./copy-lint";

describe("COPY-01/A11Y-01: Scenarios list surface passes copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/scenarios/ScenarioCard.tsx",
    "client/src/components/scenarios/ScenarioList.tsx",
    "client/src/pages/scenarios/index.tsx",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});

describe("COPY-01/A11Y-01: template picker and CSV upload zones pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/scenarios/TemplateStartScreen.tsx",
    "client/src/pages/scenarios/fleet-from-profile.tsx",
    "client/src/components/scenarios/disaggregation/DisaggregationPanel.tsx",
  ];
  // DisaggregationPanel's "Scheduled Setpoints" title names the Scenario
  // Builder's distinct control.setpoint block type (unchanged this phase per
  // STATE.md 2026-11-02 resolution #1) — only "cap"/"capped" is still banned there.
  const findings = lintFiles(targets, {
    "client/src/components/scenarios/disaggregation/DisaggregationPanel.tsx": {
      bannedWords: CAP_ONLY_BANNED_WORDS,
    },
  });

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
