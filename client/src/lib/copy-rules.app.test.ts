// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.app.test.ts — Phase 47 Plan 10 Task 1 (COPY-01 / A11Y-01).
 *
 * The standing, app-wide lint gate: every non-test `.tsx` file under
 * client/src/pages and client/src/components (vendored components/ui and the
 * Login files excluded), plus client/src/lib/format.ts and
 * client/src/lib/scenarioValidation.ts, must pass copy-lint with zero
 * findings. Each sweep plan (47-02..09, 47-11..13) pinned only its own files;
 * this test makes "applied everywhere" a regression-proof property instead of
 * a one-time sweep, for this phase and every phase after it.
 *
 * Carve-outs and exclusions are named constants, each with its reason, so a
 * future reader can see exactly why a file is treated differently without
 * re-deriving it from the plan history.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { lintFiles, CAP_ONLY_BANNED_WORDS, type CopyLintOptions } from "./copy-lint";

const CLIENT_SRC = path.resolve(process.cwd(), "client/src");

/**
 * Carve-out: these files display the Scenario Builder's `control.setpoint`
 * timeline-block type by name (STATE.md 2026-11-02 resolution #1) — "cap"/
 * "capped" is still banned there, but "setpoint" is the feature's own name,
 * not the forbidden synonym for a site power limit.
 */
const CAP_ONLY_FILES = new Set<string>([
  "client/src/components/scenarios/timeline/TimelineToolbar.tsx",
  "client/src/components/scenarios/timeline/TimelineBlock.tsx",
  "client/src/components/scenarios/timeline/BlockPopover.tsx",
  "client/src/components/scenarios/disaggregation/DisaggregationPanel.tsx",
  "client/src/components/scenarios/preview/DemandEnvelopeChart.tsx",
  "client/src/pages/scenarios/builder.tsx",
  "client/src/lib/scenarioValidation.ts",
  // Plan 51-09 Task 3 (WINDOWS.md entry 6): same carve-out as
  // TimelineToolbar.tsx above — their "Setpoint" text names the
  // control.setpoint timeline-block type, not the banned cap/setpoint synonym.
  "client/src/components/scenarios/timeline/Inspector.tsx",
  "client/src/components/scenarios/timeline/ScriptPanel.tsx",
]);

/**
 * Exclusion: owned by Plan 47-09, edited in parallel in wave 3 and pinned by
 * its own client/src/lib/copy-rules.login.test.ts — not this plan's files to
 * fix, and asserting on them here would race that plan's in-flight edits.
 */
const LOGIN_EXCLUDED_PREFIXES = [
  path.join(CLIENT_SRC, "pages/login.tsx"),
  path.join(CLIENT_SRC, "components/login") + path.sep,
  path.join(CLIENT_SRC, "components/brand") + path.sep,
];

/** Exclusion: vendored shadcn/ui components — not this project's display copy. */
const UI_VENDOR_DIR = path.join(CLIENT_SRC, "components/ui") + path.sep;

/** Extra lib files the walk doesn't reach via pages/ or components/. */
const EXTRA_LIB_FILES = [
  path.join(CLIENT_SRC, "lib/format.ts"),
  path.join(CLIENT_SRC, "lib/scenarioValidation.ts"),
];

function isLoginExcluded(absPath: string): boolean {
  return LOGIN_EXCLUDED_PREFIXES.some(
    (prefix) => absPath === prefix || absPath.startsWith(prefix),
  );
}

/**
 * `{ recursive: true }` (Node 20+) returns every entry under `dir`, nested
 * directories included, as paths relative to `dir`. We filter to non-test
 * `.tsx` files and drop vendored/Login paths before resolving to absolute.
 */
function walkTsxFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { recursive: true }) as string[];
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".tsx") || entry.includes(".test.")) continue;
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) continue;
    if (full.startsWith(UI_VENDOR_DIR)) continue;
    if (isLoginExcluded(full)) continue;
    out.push(full);
  }
  return out;
}

const collectedAbs = [
  ...walkTsxFiles(path.join(CLIENT_SRC, "pages")),
  ...walkTsxFiles(path.join(CLIENT_SRC, "components")),
  ...EXTRA_LIB_FILES,
];

const collectedRel = collectedAbs.map((abs) => path.relative(process.cwd(), abs));

const optionsMap: Record<string, CopyLintOptions> = {};
for (const rel of collectedRel) {
  if (CAP_ONLY_FILES.has(rel)) {
    optionsMap[rel] = { bannedWords: CAP_ONLY_BANNED_WORDS };
  }
}

describe("COPY-01 / A11Y-01: app-wide lint gate", () => {
  it("collected at least 50 files (guards against an empty or broken walk)", () => {
    expect(collectedRel.length).toBeGreaterThanOrEqual(50);
  });

  const findings = lintFiles(collectedRel, optionsMap);

  for (const rel of collectedRel) {
    it(`${rel} has zero lint findings`, () => {
      expect(findings[rel], rel).toEqual([]);
    });
  }
});
