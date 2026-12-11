// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.shell.test.ts — Phase 47 Plan 02 Task 3 (A11Y-01 / COPY-01),
 * revised by the five-screen QA pass (checklist-five-screens.md G8/G9, R1,
 * C1, SC1, SD1, AP1) and completed by Phase 48's re-verification (2026-11-19,
 * G8/G9 live-regression fix): DESIGN.md requires each screen's own title to
 * BE the real `<h1>`, not a second, differently-worded, sr-only stand-in
 * owned by the shell. app-shell.tsx's page-title element is a non-heading
 * aria-live route-change announcer for screen readers (see its own comment),
 * so it renders zero `<h1>` — every routed page is responsible for its own,
 * visible or sr-only.
 *
 * Two invariants that make "applied everywhere" provable by a test instead
 * of by eye:
 *   1. Exactly one real <h1> per authenticated screen, rendered by the page
 *      itself — app-shell.tsx renders zero. scenarios/detail.tsx and
 *      scenarios/builder.tsx are the two expected exceptions with two
 *      literal `<h1>` tags each in source: their "found" and "not found" (or
 *      template-not-picked) branches are mutually exclusive at runtime, so
 *      exactly one is ever in the DOM.
 *   2. This plan's own files (the app shell, Audit Packs, 404, the shared
 *      formatter) pass copy-lint with zero findings.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { lintFiles } from "./copy-lint";

const H1_REGEX = /<h1[\s>]/g;
const CLIENT_SRC = path.resolve(process.cwd(), "client/src");

function walkTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".tsx") && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("A11Y-01: exactly one <h1> per screen", () => {
  const files = [
    ...walkTsxFiles(path.join(CLIENT_SRC, "pages")),
    ...walkTsxFiles(path.join(CLIENT_SRC, "components")),
  ];

  const expectedH1Count = new Map<string, number>([
    [path.join(CLIENT_SRC, "pages/login.tsx"), 1],
    [path.join(CLIENT_SRC, "components/error-boundary.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/run-list.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/scenarios/index.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/audit-packs.tsx"), 1],
    [path.join(CLIENT_SRC, "components/run/compare-header.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/live-dashboard.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/scenarios/fleet-from-profile.tsx"), 1],
    [path.join(CLIENT_SRC, "pages/not-found.tsx"), 1],
    [path.join(CLIENT_SRC, "components/scenarios/TemplateStartScreen.tsx"), 1],
    // Three mutually-exclusive render branches (loading / error / loaded) —
    // never more than one in the DOM at once.
    [path.join(CLIENT_SRC, "pages/run-detail.tsx"), 3],
    // Four mutually-exclusive render branches (0-or-1 selected / >10
    // selected / loading / error — the 5th, successful, branch renders
    // CompareHeader's own <h1> instead, counted separately above) — never
    // more than one in the DOM at once.
    [path.join(CLIENT_SRC, "pages/run-compare.tsx"), 4],
    // Two mutually-exclusive render branches (found / not-found) — never
    // both in the DOM at once.
    [path.join(CLIENT_SRC, "pages/scenarios/detail.tsx"), 2],
    // Same pattern as detail.tsx above (G28 not-found branch vs. the full
    // builder UI) — never both in the DOM at once.
    [path.join(CLIENT_SRC, "pages/scenarios/builder.tsx"), 2],
  ]);

  // Sanity check so this test can't silently pass over an empty file list.
  it("found at least one candidate file to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    const relPath = path.relative(process.cwd(), file);
    const expectedCount = expectedH1Count.get(file) ?? 0;
    it(`${relPath} has exactly ${expectedCount} <h1>`, () => {
      const source = fs.readFileSync(file, "utf-8");
      const matches = source.match(H1_REGEX) ?? [];
      expect(matches.length).toBe(expectedCount);
    });
  }

  it("app-shell.tsx's route-change announcer is not a heading element", () => {
    const source = fs.readFileSync(path.join(CLIENT_SRC, "components/layout/app-shell.tsx"), "utf-8");
    expect(source).toMatch(/data-testid="route-announcer"[^>]*>\s*\{pageTitle\}/);
    expect(source).not.toMatch(H1_REGEX);
  });
});

describe("COPY-01: this plan's files pass copy-lint with zero findings", () => {
  const targets = [
    "client/src/components/layout/app-shell.tsx",
    "client/src/pages/audit-packs.tsx",
    "client/src/pages/not-found.tsx",
    "client/src/lib/format.ts",
  ];
  const findings = lintFiles(targets);

  for (const target of targets) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});
