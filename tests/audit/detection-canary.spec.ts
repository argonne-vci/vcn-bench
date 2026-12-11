// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect } from "@playwright/test";

// Permanent regression guard for UIAUD-02 (deliberate deviation from 46-02-PLAN.md's
// Task 3, which specified a throwaway scratch spec deleted before finishing — see
// 46-02-SUMMARY.md deviation log). A proof that deletes itself cannot catch a future
// regression. This canary is self-contained and cleans up after itself every run:
// it captures a clean baseline on "/" first, then plants a uniquely-named client-side
// fault on the SAME route and re-navigates, and asserts the fault shows up as a NEW
// entry relative to the baseline — never merely that "something" went red, which the
// two pre-existing app defects (deferred-items.md) already guarantee on every route
// regardless of any planted fault. Never touches client/src/, server/, shared/, or
// migrations/.
test("detection canary: a planted fault is reported as a NEW failure, not baseline noise", async ({
  page,
}) => {
  const baselinePageErrors: string[] = [];
  const onBaselineError = (err: Error) => baselinePageErrors.push(err.message);
  page.on("pageerror", onBaselineError);

  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  page.off("pageerror", onBaselineError);

  const marker = `detection-canary-${Date.now()}`;
  const faultedPageErrors: string[] = [];
  page.on("pageerror", (err) => faultedPageErrors.push(err.message));

  await page.addInitScript((markerText) => {
    window.addEventListener("load", () => {
      throw new Error(markerText);
    });
  }, marker);
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForTimeout(500);

  expect(baselinePageErrors, "baseline navigation must be clean before any fault is planted").toEqual(
    [],
  );
  expect(
    faultedPageErrors,
    "planted fault must be captured once the fault is active",
  ).toContain(marker);
  expect(
    faultedPageErrors.length,
    "the fault must be a NEW addition on top of the baseline, not indistinguishable from it",
  ).toBe(baselinePageErrors.length + 1);
});
