// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-rules.login.test.ts — Phase 47 Plan 09 Task 2 (COPY-01 / A11Y-01 /
 * DESIGN.md weight rule).
 *
 * Pins Login's three source files (the page, the logo mark, the headline
 * scope chart) to zero copy-lint findings, and separately enforces
 * DESIGN.md's font-weight rule: no file may use font-semibold/font-bold/
 * font-extrabold/font-black anywhere, and login.tsx must carry exactly one
 * `font-medium` (the primary submit button — the only weight above 400 on
 * the whole screen).
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { lintFiles } from "./copy-lint";

const TARGETS = [
  "client/src/pages/login.tsx",
  "client/src/components/brand/logo-mark.tsx",
  "client/src/components/login/login-scope.tsx",
];

const BANNED_WEIGHT_REGEX = /\bfont-(semibold|bold|extrabold|black)\b/g;
const FONT_MEDIUM_REGEX = /\bfont-medium\b/g;

describe("COPY-01/A11Y-01: Login files pass copy-lint with zero findings", () => {
  const findings = lintFiles(TARGETS);

  for (const target of TARGETS) {
    it(`${target} has zero lint findings`, () => {
      expect(findings[target]).toEqual([]);
    });
  }
});

describe("DESIGN.md weight rule: no heavy weights, exactly one font-medium on Login", () => {
  for (const target of TARGETS) {
    it(`${target} contains no font-semibold/bold/extrabold/black`, () => {
      const source = fs.readFileSync(path.resolve(process.cwd(), target), "utf-8");
      const matches = source.match(BANNED_WEIGHT_REGEX) ?? [];
      expect(matches).toEqual([]);
    });
  }

  it("login.tsx contains exactly one font-medium (the submit button)", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "client/src/pages/login.tsx"),
      "utf-8",
    );
    const matches = source.match(FONT_MEDIUM_REGEX) ?? [];
    expect(matches).toHaveLength(1);
  });
});
