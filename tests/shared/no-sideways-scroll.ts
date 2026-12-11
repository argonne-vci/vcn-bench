// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * no-sideways-scroll.ts — shared RESP-01 helper (Phase 52, 52-02-PLAN.md).
 *
 * RESP-01 requires every reskinned screen to reflow at desktop (>=1024),
 * tablet (640-1023) and phone (<640) with no sideways scroll. The existing
 * checks (tests/e2e/runs.spec.ts:41-47, tests/uat/qa-global-nav.spec.ts:108-119)
 * look only at `document.documentElement`. In this app the shell root is
 * `h-screen overflow-hidden` (client/src/components/layout/app-shell.tsx:83)
 * and the ONLY scroll container is its inner `#main-content`
 * (app-shell.tsx:200, `overflow-auto`) — see also tests/audit/table-screens.spec.ts
 * for the same structural fact. Overflow inside the page body therefore
 * scrolls `#main-content` sideways while `document` never widens, so a
 * documentElement-only check cannot see it. This helper checks BOTH
 * containers; its guard self-tests (tests/e2e/login.spec.ts,
 * tests/e2e/fleet-from-profile.spec.ts) prove each arm can actually fail.
 *
 * This file is not a spec itself — Playwright's testDir configs (tests/e2e,
 * tests/uat) will not collect it, and tsconfig.check.json already includes
 * tests/**\/*.
 */
import { expect, type Page } from "@playwright/test";

/**
 * DESIGN.md line 100's three reflow bands; widths match the project's
 * established QA convention (tests/uat/qa-global-nav.spec.ts:109-110, the
 * Phase 51 Scenario Builder 13-round QA pass's 390/768/1280/1440 widths).
 */
export const RESP_BANDS = [
  { band: "phone", width: 390 },
  { band: "tablet", width: 768 },
  { band: "desktop", width: 1280 },
] as const;

export type RespBand = (typeof RESP_BANDS)[number];

export const RESP_VIEWPORT_HEIGHT = 900;

export interface SidewaysOverflow {
  document: { scrollWidth: number; clientWidth: number };
  main: { scrollWidth: number; clientWidth: number } | null;
}

/**
 * Reads scrollWidth/clientWidth for both the document root and
 * `#main-content`. `main` is `null` when the element is absent (e.g. Login
 * renders outside the authenticated app shell).
 */
export async function measureSidewaysOverflow(page: Page): Promise<SidewaysOverflow> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.getElementById("main-content");
    return {
      document: { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth },
      main: main
        ? { scrollWidth: main.scrollWidth, clientWidth: main.clientWidth }
        : null,
    };
  });
}

/**
 * Asserts neither the document nor (when present) `#main-content` scrolls
 * sideways at the page's current viewport. `label` identifies the band in
 * failure output, e.g. "tablet 768px".
 */
export async function expectNoSidewaysScroll(page: Page, label: string): Promise<void> {
  const overflow = await measureSidewaysOverflow(page);

  expect(
    overflow.document.scrollWidth,
    `document sideways scroll at ${label}: ${overflow.document.scrollWidth} > ${overflow.document.clientWidth}`,
  ).toBeLessThanOrEqual(overflow.document.clientWidth);

  if (overflow.main !== null) {
    expect(
      overflow.main.scrollWidth,
      `#main-content sideways scroll at ${label}: ${overflow.main.scrollWidth} > ${overflow.main.clientWidth}`,
    ).toBeLessThanOrEqual(overflow.main.clientWidth);
  }
}

/**
 * For each RESP_BANDS width: resizes the viewport, runs `settle` (the
 * caller's navigation + ready-wait for that band), then asserts
 * expectNoSidewaysScroll.
 */
export async function expectNoSidewaysScrollAtEveryBand(
  page: Page,
  settle: (band: RespBand) => Promise<void>,
): Promise<void> {
  for (const band of RESP_BANDS) {
    await page.setViewportSize({ width: band.width, height: RESP_VIEWPORT_HEIGHT });
    await settle(band);
    await expectNoSidewaysScroll(page, `${band.band} ${band.width}px`);
  }
}
