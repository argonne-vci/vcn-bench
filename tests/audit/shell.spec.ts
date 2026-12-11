// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

// Written by tests/audit/auth.setup.ts (the "setup" project dependency) —
// read inside beforeAll/test bodies only, never at module top level, so this
// spec loads (and `--list` enumerates it) without requiring the live server
// or a prior setup run to have already produced the file (48-03-PLAN.md
// Task 1 action).
const FIXTURES_FILE = "playwright/.auth/fixtures.json";

// Mirrors NAV_ITEMS in client/src/components/layout/app-shell.tsx.
const NAV_LABELS = ["Live", "Scenarios", "Runs", "Audit packs"] as const;
const ALL_LINK_NAMES = ["VCN Bench", ...NAV_LABELS];

// text-1 #eeeeee / text-4 #8a8380 (48-03-PLAN.md context).
const ACTIVE_COLOR = "rgb(238, 238, 238)";
const INACTIVE_COLOR = "rgb(138, 131, 128)";

// Throwaway credentials duplicated here rather than imported, following
// login.spec.ts's precedent — this describe block runs with its own
// anonymous storageState and must authenticate independently of the shared
// "chromium" project session (see the describe block at the end of this
// file).
const AUDIT_USER = "audit-bot";
const AUDIT_PASS = "AuditBot123!";

let scenarioId: string;
let runId: string;
let shellDir: string;

test.beforeAll(() => {
  if (!fs.existsSync(FIXTURES_FILE)) {
    throw new Error(
      `${FIXTURES_FILE} not found — the "setup" project (tests/audit/auth.setup.ts) ` +
        "always writes this file and must run before shell.spec.ts.",
    );
  }
  ({ scenarioId, runId } = JSON.parse(fs.readFileSync(FIXTURES_FILE, "utf8")) as {
    scenarioId: string;
    runId: string;
  });

  shellDir = path.join(process.env.AUDIT_REPORT_DIR!, "shell");
  fs.mkdirSync(shellDir, { recursive: true });
});

// ── 1. Route matrix (SHELL-01) ───────────────────────────────────────────

type RoutePair = { getPath: () => string; name: string; expectedLabel: (typeof NAV_LABELS)[number] | null };

// Static names only (never the dynamic runId/scenarioId) — embedding a
// fixture id in a test title breaks Playwright's list/run title matching
// across the "setup" project rewriting fixtures.json between those two
// phases (the same lesson tests/audit/routes.spec.ts records).
const ROUTE_PAIRS: RoutePair[] = [
  { getPath: () => "/", name: "root", expectedLabel: "Live" },
  { getPath: () => "/dashboard", name: "dashboard-alias", expectedLabel: "Live" },
  { getPath: () => "/runs/compare", name: "runs-compare", expectedLabel: "Runs" },
  { getPath: () => `/runs/${runId}`, name: "run-detail", expectedLabel: "Runs" },
  { getPath: () => "/runs", name: "run-list", expectedLabel: "Runs" },
  {
    getPath: () => "/scenarios/fleet-from-profile",
    name: "scenarios-fleet-from-profile",
    expectedLabel: "Scenarios",
  },
  { getPath: () => "/scenarios/new", name: "scenarios-new", expectedLabel: "Scenarios" },
  { getPath: () => `/scenarios/${scenarioId}/edit`, name: "scenario-edit", expectedLabel: "Scenarios" },
  { getPath: () => `/scenarios/${scenarioId}`, name: "scenario-detail", expectedLabel: "Scenarios" },
  { getPath: () => "/scenarios", name: "scenario-list", expectedLabel: "Scenarios" },
  { getPath: () => "/audit-packs", name: "audit-packs", expectedLabel: "Audit packs" },
  { getPath: () => "/no-such-route", name: "not-found", expectedLabel: null },
];

// Full-page screenshots required for "/", "/runs", `/runs/${runId}` and
// "/scenarios" only (48-03-PLAN.md Task 1, action item 1).
const SCREENSHOT_ROUTE_NAMES = new Set(["root", "run-list", "run-detail", "scenario-list"]);

test.describe("route matrix (SHELL-01)", () => {
  for (const { getPath, name, expectedLabel } of ROUTE_PAIRS) {
    test(`route: ${name}`, async ({ page }) => {
      await page.goto(getPath());

      const nav = page.getByRole("navigation", { name: "Primary" });
      await expect(nav).toBeVisible();

      // No sidebar primitive survives anywhere on the page.
      await expect(page.locator("[data-sidebar]")).toHaveCount(0);

      // Nav links, in order: logo + the four NAV_ITEMS, nothing else.
      const links = nav.getByRole("link");
      await expect(links).toHaveCount(ALL_LINK_NAMES.length);
      const linkNames = (await links.allTextContents()).map((text) => text.trim());
      expect(linkNames).toEqual(ALL_LINK_NAMES);

      // Exactly one active link (none on the 404 row) with the expected text.
      const activeLinks = nav.locator('[aria-current="page"]');
      await expect(activeLinks).toHaveCount(expectedLabel ? 1 : 0);
      if (expectedLabel) {
        await expect(activeLinks).toHaveText(expectedLabel);
        const activeColor = await activeLinks.evaluate((el) => getComputedStyle(el).color);
        expect(activeColor).toBe(ACTIVE_COLOR);
      }

      // One inactive link's computed colour — pick any NAV_ITEM label that
      // isn't the active one (on the 404 row, all four are inactive).
      const inactiveLabel = NAV_LABELS.find((label) => label !== expectedLabel)!;
      const inactiveLink = nav.getByRole("link", { name: inactiveLabel, exact: true });
      const inactiveColor = await inactiveLink.evaluate((el) => getComputedStyle(el).color);
      expect(inactiveColor).toBe(INACTIVE_COLOR);

      // Exactly one h1 per route (AppShell's sr-only page-title h1).
      await expect(page.locator("h1")).toHaveCount(1);

      // D-01: no clock, no LIVE/IDLE run-status badge anywhere in the nav.
      const navText = (await nav.textContent()) ?? "";
      expect(navText).not.toMatch(/\bLIVE\b/);
      expect(navText).not.toMatch(/\bIDLE\b/);

      if (SCREENSHOT_ROUTE_NAMES.has(name)) {
        await page.screenshot({
          path: path.join(shellDir, `route-${name}.png`),
          fullPage: true,
        });
      }
    });
  }
});

// ── 2. Logo link ──────────────────────────────────────────────────────────

test("logo link: clicking \"VCN Bench\" from \"/\" reaches a URL ending in \"/runs\"", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "VCN Bench" }).click();
  await expect(page).toHaveURL(/\/runs$/);
});

// ── 3. Account menu (SHELL-02, D-02) ─────────────────────────────────────

test("account menu: username, host line, exactly one Sign out menuitem; Escape closes it", async ({ page }) => {
  await page.goto("/runs");

  const trigger = page.getByRole("button", { name: AUDIT_USER });
  await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  await trigger.click();

  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText(AUDIT_USER);
  await expect(menu).toContainText("Signed in to localhost:5501");

  const menuItems = menu.getByRole("menuitem");
  await expect(menuItems).toHaveCount(1);
  await expect(menuItems).toHaveText("Sign out");

  await page.screenshot({
    path: path.join(shellDir, "account-menu-open.png"),
    fullPage: true,
  });

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

// ── 4. Narrow width (D-03) ────────────────────────────────────────────────

// Below `sm` (640px), per the operator's exact spec (revision after the
// first Task 2 review round): fixed 20px nav side padding (not the shared
// `--page-pad` clamp — that stays a Fix-4 page-content-only token, diverging
// from it below `sm` is intentional), the wordmark collapses to icon-only
// (unchanged from the first round), the links-wrapper gap is exactly 16px,
// and the account trigger collapses to a 32px initial-letter avatar (not the
// username text) — closing the links wrapper's overflow to exactly zero at
// both 375px and the harder 360px target, not just "small". `sm` and above
// are provably unchanged (classes gated behind `sm:`; 48-04's own jsdom
// suite and this plan's own account-menu/route-matrix tests above, which run
// at the project's 1440×900 default, all still pass unmodified).
async function assertNoScrollNeeded(page: import("@playwright/test").Page) {
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav).toBeVisible();

  const navBox = await nav.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(navBox.scrollWidth).toBeLessThanOrEqual(navBox.clientWidth);

  // The links wrapper is the parent element of the "Live" link.
  const liveLink = nav.getByRole("link", { name: "Live", exact: true });
  const wrapper = liveLink.locator("..");
  const overflowX = await wrapper.evaluate((el) => getComputedStyle(el).overflowX);
  expect(overflowX).toBe("auto");

  // Hard requirement: zero horizontal scroll needed — all four links fit
  // with no clipping (not merely "small residual overflow").
  const wrapperBox = await wrapper.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(wrapperBox.scrollWidth).toBeLessThanOrEqual(wrapperBox.clientWidth);

  // Every link is fully visible without needing scrollIntoViewIfNeeded.
  for (const label of NAV_LABELS) {
    await expect(nav.getByRole("link", { name: label, exact: true })).toBeVisible();
  }

  // Account trigger: the avatar (32px initial-letter circle) is the only
  // visible glyph, and the button's real accessible name is still the full
  // username, not the avatar letter (aria-hidden on the avatar must hold).
  await expect(page.getByRole("button", { name: AUDIT_USER, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "A", exact: true })).toHaveCount(0);
}

test("narrow width (375px): zero scroll needed, all four links visible", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/runs");
  await assertNoScrollNeeded(page);
  await page.getByRole("navigation", { name: "Primary" }).screenshot({
    path: path.join(shellDir, "nav-narrow-375.png"),
  });
});

test("narrow width (360px, hard requirement): zero scroll needed, all four links visible", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 812 });
  await page.goto("/runs");
  await assertNoScrollNeeded(page);

  // Closed-state screenshot first — the DropdownMenuContent's open/close
  // transition can otherwise fail `locator.screenshot()`'s stability check
  // on the nav even though the nav itself never moves.
  await page.getByRole("navigation", { name: "Primary" }).screenshot({
    path: path.join(shellDir, "nav-narrow-360.png"),
  });

  // Tapping the avatar still opens the full panel — full username + host,
  // unchanged from the sm+ experience (operator spec: only the collapsed
  // TRIGGER becomes an avatar; the opened panel is untouched).
  await page.getByRole("button", { name: AUDIT_USER, exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText(AUDIT_USER);
  await expect(menu).toContainText("Signed in to localhost:5501");

  await page.screenshot({
    path: path.join(shellDir, "nav-narrow-360-menu-open.png"),
    fullPage: true,
  });
});

// ── 5. Favicon (BRAND-01) ─────────────────────────────────────────────────

test("favicon: SVG with no C2PA data, served as image/svg+xml; PNG fallback served", async ({ page, request }) => {
  await page.goto("/runs");

  const svgLink = page.locator('link[rel="icon"][type="image/svg+xml"]');
  await expect(svgLink).toHaveAttribute("href", "/favicon.svg");

  const svgRes = await request.get("/favicon.svg");
  expect(svgRes.status()).toBe(200);
  const svgBody = await svgRes.text();
  expect(svgBody).toContain("M8 12L16 25L24 12");
  expect(svgBody).not.toMatch(/c2pa/i);

  const pngRes = await request.get("/favicon.png");
  expect(pngRes.status()).toBe(200);
  expect(pngRes.headers()["content-type"]).toBe("image/png");

  await page.goto("/favicon.png");
  await page.screenshot({ path: path.join(shellDir, "favicon-png.png") });
});

// ── 6. Sign out (SHELL-03) — LAST, own anonymous-storageState describe ────
// Must not reuse the shared "chromium" project storageState: signing out
// through the UI would destroy the session every earlier test in this file
// (and nav-controls.spec.ts/routes.spec.ts, which run after this file in the
// same worker) depends on. Pattern per login.spec.ts.

test.describe("sign out (SHELL-03)", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("sign out destroys the server session, not only client state", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const loginRes = await page.request.post("/api/auth/login", {
      data: { username: AUDIT_USER, password: AUDIT_PASS },
    });
    expect(loginRes.status(), `login status: ${await loginRes.text()}`).toBe(200);

    await page.goto("/runs");
    await page.getByRole("button", { name: AUDIT_USER }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();

    await expect(page).toHaveURL(/\/login#signed-out$/);
    const status = page.getByRole("status");
    await expect(status).toHaveText("You've signed out.");

    await page.screenshot({
      path: path.join(shellDir, "sign-out-confirmation.png"),
      fullPage: true,
    });

    expect(pageErrors, "uncaught exceptions during sign-out").toEqual([]);

    // The server session is gone, not only the client auth state: a fresh
    // visit to a protected route redirects to the login+redirect form, and
    // an auth redirect never shows the signed-out note (CONTEXT locked rule).
    await page.goto("/runs");
    await expect(page).toHaveURL(/\/login\?redirect=%2Fruns/);
    await expect(page.getByRole("status")).toHaveCount(0);
  });
});
