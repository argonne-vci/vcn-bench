// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.builder.test.ts — Phase 47 Plan 08 (COPY-01 / A11Y-01),
 * extended by Plan 51-09 Task 3.
 *
 * Lint pin for the Scenario Builder's most interactive surfaces: inline-edit
 * title/description, the EV-model picker table, the timeline's markers and
 * blocks, the header's Save/Run/error chrome, the Inspector/Script panels,
 * the persistent bottom tabs, and the Fleet-tab/YAML-tab bodies. Each target
 * file must report zero copy-lint findings.
 *
 * The header/timeline/panel files whose "Setpoint" labels name the Scenario
 * Builder's distinct `control.setpoint` timeline-block type (STATE.md
 * 2026-11-02 resolution #1) use CAP_ONLY_BANNED_WORDS below — only
 * "cap"/"capped" is banned there, not "setpoint". The picker/tab-body files
 * use the default rule set (both "cap" and "setpoint" families banned). See
 * the per-file map below for the exact split.
 */
import { describe, it, expect } from "vitest";
import { lintFiles, CAP_ONLY_BANNED_WORDS } from "./copy-lint";

describe("COPY-01/A11Y-01: Scenario Builder files pass copy-lint with zero findings", () => {
  const perFileOptions = {
    "client/src/pages/scenarios/builder.tsx": { bannedWords: CAP_ONLY_BANNED_WORDS },
    "client/src/components/scenarios/timeline/FleetEvModelPicker.tsx": {},
    "client/src/components/scenarios/timeline/ScenarioTimeline.tsx": {},
    "client/src/components/scenarios/timeline/TimelineBlock.tsx": { bannedWords: CAP_ONLY_BANNED_WORDS },
    "client/src/components/scenarios/timeline/Inspector.tsx": { bannedWords: CAP_ONLY_BANNED_WORDS },
    "client/src/components/scenarios/timeline/ScriptPanel.tsx": { bannedWords: CAP_ONLY_BANNED_WORDS },
    "client/src/components/scenarios/timeline/TimelineToolbar.tsx": { bannedWords: CAP_ONLY_BANNED_WORDS },
    "client/src/components/scenarios/BuilderTabs.tsx": {},
    "client/src/components/scenarios/PropertiesPanel.tsx": {},
    "client/src/components/scenarios/YamlViewerPanel.tsx": {},
  };
  const targets = Object.keys(perFileOptions);
  const findings = lintFiles(targets, perFileOptions);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
