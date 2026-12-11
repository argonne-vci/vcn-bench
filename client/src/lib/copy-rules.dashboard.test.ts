// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.dashboard.test.ts — Phase 47 Plan 11 (COPY-01 / A11Y-01).
 *
 * Pins every Live Dashboard source file this milestone owns to zero
 * copy-lint findings. Originally split out of Plan 47-04 at plan-check
 * revision (file budget); 47-04 keeps Run Detail. Same shape as Plan
 * 47-02's copy-rules.shell.test.ts. Extended by Plan 49-10 Task 1 to cover
 * every file the Phase 49 reskin touches — the two superseded components
 * this list used to pin (PD-14) were deleted in that same plan, replaced
 * by the fleet-view and anomalies-panel modules listed below.
 */
import { describe, it, expect } from "vitest";
import { lintFiles } from "./copy-lint";

describe("COPY-01/A11Y-01: Live Dashboard files pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/pages/live-dashboard.tsx",
    "client/src/components/dashboard/ocpp-log.tsx",
    "client/src/components/dashboard/idle-state.tsx",
    "client/src/components/dashboard/run-header.tsx",
    "client/src/components/dashboard/run-timeline.tsx",
    "client/src/components/dashboard/live-panels.tsx",
    "client/src/components/dashboard/fleet-view.tsx",
    "client/src/components/dashboard/anomalies-panel.tsx",
    "client/src/components/dashboard/power-chart.tsx",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
