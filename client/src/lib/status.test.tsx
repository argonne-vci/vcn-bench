// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * F051 — the run-status map, the verdict map and the two status icons each
 * existed twice, so adding a status meant remembering every copy. These tests
 * pin the shared vocabulary and the source guard at the bottom stops a private
 * copy reappearing (same pattern as the F045 guard in metrics/types.test.ts).
 */
import { describe, it, expect, afterEach } from "vitest";
import React from "react";
import { render, cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RUN_STATUS_VARIANTS,
  VERDICT_VARIANTS,
  CategoryStatusIcon,
  MetricStatusIcon,
} from "./status";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_SRC = join(HERE, "..");

afterEach(cleanup);

describe("RUN_STATUS_VARIANTS", () => {
  it("covers every run status the server can emit", () => {
    // Drifting from server/storage.ts's status vocabulary is how a badge goes
    // blank in production, so list them explicitly rather than snapshotting.
    for (const s of ["completed", "running", "enrolling", "pending", "failed", "cancelled"]) {
      expect(RUN_STATUS_VARIANTS[s]).toBeDefined();
    }
  });

  it("returns undefined for an unknown status so callers can fall back", () => {
    expect(RUN_STATUS_VARIANTS["invented"]).toBeUndefined();
  });
});

describe("VERDICT_VARIANTS", () => {
  it("maps all four scorecard verdicts", () => {
    expect(VERDICT_VARIANTS.PASS).toBe("default");
    expect(VERDICT_VARIANTS.WARN).toBe("secondary");
    expect(VERDICT_VARIANTS.FAIL).toBe("destructive");
    expect(VERDICT_VARIANTS["n/a"]).toBe("outline");
  });
});

describe("status icons", () => {
  /** The rendered icon's identifying class, or "neutral" for the fallback dot. */
  function iconKind(el: HTMLElement): string {
    if (el.querySelector(".text-green-500")) return "pass";
    if (el.querySelector(".text-destructive")) return "fail";
    if (el.querySelector(".text-amber-500")) return "warn";
    return "neutral";
  }

  it("CategoryStatusIcon renders pass/fail/warn and a neutral fallback", () => {
    expect(iconKind(render(<CategoryStatusIcon status="PASS" />).container)).toBe("pass");
    cleanup();
    expect(iconKind(render(<CategoryStatusIcon status="FAIL" />).container)).toBe("fail");
    cleanup();
    expect(iconKind(render(<CategoryStatusIcon status="WARN" />).container)).toBe("warn");
    cleanup();
    expect(iconKind(render(<CategoryStatusIcon status="n/a" />).container)).toBe("neutral");
  });

  it("MetricStatusIcon has no WARN arm — an unknown status is the neutral dot", () => {
    // Deliberate: individual metrics are pass/fail/informational. If someone
    // "fixes" this by adding a WARN arm, that is a product decision, not a typo.
    expect(iconKind(render(<MetricStatusIcon status="pass" />).container)).toBe("pass");
    cleanup();
    expect(iconKind(render(<MetricStatusIcon status="fail" />).container)).toBe("fail");
    cleanup();
    expect(iconKind(render(<MetricStatusIcon status="WARN" />).container)).toBe("neutral");
  });

  it("is case-sensitive in the direction each caller uses", () => {
    // Category verdicts arrive uppercase, metric statuses lowercase. Crossing
    // them renders the neutral dot rather than silently matching.
    expect(iconKind(render(<CategoryStatusIcon status="pass" />).container)).toBe("neutral");
    cleanup();
    expect(iconKind(render(<MetricStatusIcon status="PASS" />).container)).toBe("neutral");
  });
});

describe("F051 — the status vocabulary must stay shared", () => {
  // Phase 50 Plan 03 reskinned the Runs list's Status/Verdict badges onto the
  // v3 Result vocabulary (`@/lib/run-result`'s `deriveRunResult`/`ResultBadge`,
  // Plan 50-01) — the page no longer renders `RUN_STATUS_VARIANTS` or
  // `VERDICT_VARIANTS` badges at all, so it has nothing to import from
  // `@/lib/status` any more. It still must never grow a PRIVATE copy of the
  // icons/maps this file guards against, so it stays in that list.
  const NO_PRIVATE_COPY = [
    "pages/run-detail.tsx",
    "pages/run-list.tsx",
    "components/run/scorecard-categories.tsx",
  ];
  const IMPORTS_FROM_STATUS = [
    "pages/run-detail.tsx",
    "components/run/scorecard-categories.tsx",
  ];

  it.each(NO_PRIVATE_COPY)("%s defines no private copy of the icons or maps", (file) => {
    const src = readFileSync(join(CLIENT_SRC, file), "utf8");
    expect(src).not.toMatch(/^\s*(export\s+)?function MetricStatusIcon\b/m);
    expect(src).not.toMatch(/^\s*(export\s+)?function CategoryStatusIcon\b/m);
    // The old names. `STATUS_VARIANTS` was the run map in two files and the
    // verdict map in a third — the same identifier meaning two different things.
    expect(src).not.toMatch(/^\s*const (STATUS_VARIANTS|SCORECARD_VARIANTS)\b/m);
  });

  it.each(IMPORTS_FROM_STATUS)("%s imports from @/lib/status", (file) => {
    const src = readFileSync(join(CLIENT_SRC, file), "utf8");
    expect(src).toMatch(/from "@\/lib\/status"/);
  });
});
