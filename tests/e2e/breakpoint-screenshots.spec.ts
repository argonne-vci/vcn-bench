// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * breakpoint-screenshots.spec.ts — VERIFY-03 capture tool (Phase 52 Plan 05,
 * D-01/D-02). Captures all 10 D-01 screens at the 3 RESP_BANDS widths
 * (390/768/1280), recording axe color-contrast results alongside each shot
 * and building a local contact sheet. This is a capture TOOL, not a pass/fail
 * assertion of app behavior — it never asserts on contrast results, only on
 * its own output being complete (30 files, non-empty manifest/index.html).
 *
 * Only runs when SCREENSHOT_DIR is set, so `npm run test:e2e` stays fast and
 * never writes images. Output is confined to `<cwd>/audit-reports/` — these
 * screenshots show the signed-in username and "Signed in to <host>"
 * (DESIGN.md line 120), so they must never reach git (T-52-08).
 */
import { test, expect, type Page, type Browser } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadFixtures, type E2eFixtures } from "./load-fixtures";
import { RESP_BANDS, RESP_VIEWPORT_HEIGHT, type RespBand } from "../shared/no-sideways-scroll";

interface ContrastSample {
  target: string;
  html: string;
  failureSummary: string | null;
}

interface ContrastFindings {
  violations: number;
  nodes: number;
  samples: ContrastSample[];
}

interface ManifestEntry {
  id: string;
  label: string;
  width: number;
  band: string;
  file: string;
  contrast: ContrastFindings;
}

interface ScreenDef {
  id: string;
  label: string;
  path: string;
  signedOut?: boolean;
  ready: (page: Page) => Promise<void>;
}

/**
 * Every screen in this capture waits the same way: for an h1 to be attached
 * (so the screen has actually rendered its page-level heading, not just the
 * app shell chrome), then for networkidle. The `.catch` keeps a screen with a
 * long-lived connection (none currently, but defensive) from timing out the
 * whole run — a screen that never reaches true networkidle still gets
 * screenshotted with whatever is on screen after the h1 appears.
 */
async function defaultReady(page: Page): Promise<void> {
  await page.waitForSelector("h1", { state: "attached", timeout: 15_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
}

function buildScreens(fixtures: E2eFixtures): ScreenDef[] {
  const { scenarioAId, runA1, runA2 } = fixtures;
  return [
    { id: "login", label: "Login", path: "/login", signedOut: true, ready: defaultReady },
    { id: "live", label: "Live Dashboard", path: "/", ready: defaultReady },
    { id: "run-detail", label: "Run Detail", path: `/runs/${runA1}`, ready: defaultReady },
    { id: "runs", label: "Runs List", path: "/runs", ready: defaultReady },
    {
      id: "compare",
      label: "Run Compare",
      path: `/runs/compare?ids=${runA1},${runA2}`,
      ready: defaultReady,
    },
    { id: "scenarios", label: "Scenarios List", path: "/scenarios", ready: defaultReady },
    {
      id: "scenario-detail",
      label: "Scenario Detail",
      path: `/scenarios/${scenarioAId}`,
      ready: defaultReady,
    },
    {
      id: "scenario-builder",
      label: "Scenario Builder",
      // A populated timeline (the fixture scenario's generators round-trip
      // through yamlToBuilderState into visual session blocks), more useful
      // for contrast review than the blank template picker at /scenarios/new.
      path: `/scenarios/${scenarioAId}/edit`,
      ready: defaultReady,
    },
    {
      id: "fleet-from-profile",
      label: "Fleet-from-Profile",
      path: "/scenarios/fleet-from-profile",
      ready: defaultReady,
    },
    { id: "audit-packs", label: "Audit Packs", path: "/audit-packs", ready: defaultReady },
  ];
}

/**
 * Full-content screenshot at the current viewport — a port of
 * tests/audit/table-screens.spec.ts's `shoot`. This app's shell root is
 * `h-screen overflow-hidden`; the only scroller is `#main-content`
 * (`overflow-auto`), so a bare `fullPage: true` only ever captures one
 * viewport's worth. When `#main-content` is absent (Login renders outside
 * the authenticated app shell), falls back to a plain `fullPage: true` shot.
 */
async function shootFullContent(page: Page, filePath: string): Promise<void> {
  const vp = page.viewportSize();
  const width = vp?.width ?? 0;
  const originalHeight = vp?.height ?? 0;

  const hasMain = await page.evaluate(() => !!document.getElementById("main-content"));
  if (!hasMain) {
    await page.screenshot({ path: filePath, fullPage: true });
    return;
  }

  const neededHeight = await page.evaluate(() => {
    const main = document.getElementById("main-content");
    main?.scrollTo(0, 0);
    const nav = document.querySelector("nav[aria-label='Primary']");
    const navHeight = nav ? nav.getBoundingClientRect().height : 0;
    return Math.ceil(navHeight + (main?.scrollHeight ?? 0));
  });

  await page.setViewportSize({ width, height: Math.max(originalHeight, neededHeight) });
  await page.screenshot({ path: filePath, fullPage: true });
  await page.setViewportSize({ width, height: originalHeight });
}

/**
 * Runs the color-contrast axe rule only (VERIFY-03 reviews contrast/
 * readability specifically; the full WCAG ruleset is already covered by
 * `npm run audit:web`'s desktop-only sweep — see tests/audit/routes.spec.ts).
 * Records, never asserts: VERIFY-03's job is to surface findings for human
 * review, not to gate the build on them.
 */
async function contrastFindings(page: Page): Promise<ContrastFindings> {
  const results = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
  const nodes = results.violations.reduce((sum, v) => sum + v.nodes.length, 0);
  const samples: ContrastSample[] = [];
  for (const violation of results.violations) {
    for (const node of violation.nodes) {
      if (samples.length >= 5) break;
      samples.push({
        target: node.target.join(" "),
        html: node.html.slice(0, 160),
        failureSummary: node.failureSummary ?? null,
      });
    }
    if (samples.length >= 5) break;
  }
  return { violations: results.violations.length, nodes, samples };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildIndexHtml(
  entries: ManifestEntry[],
  screens: ScreenDef[],
  sha: string,
  capturedAt: string,
): string {
  const rows = screens
    .map((screen) => {
      const cells = RESP_BANDS.map((band) => {
        const entry = entries.find((e) => e.id === screen.id && e.width === band.width);
        if (!entry) return "<td>missing</td>";
        return `<td>
          <a href="${escapeHtml(entry.file)}">
            <img src="${escapeHtml(entry.file)}" alt="${escapeHtml(screen.label)} at ${band.width}px" />
          </a>
          <div class="meta">${entry.contrast.nodes} contrast node${entry.contrast.nodes === 1 ? "" : "s"}</div>
        </td>`;
      }).join("\n");
      return `<tr><th>${escapeHtml(screen.label)}</th>${cells}</tr>`;
    })
    .join("\n");

  const headerCells = RESP_BANDS.map((band) => `<th>${band.width}px (${band.band})</th>`).join(
    "\n",
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>VERIFY-03 contact sheet — ${escapeHtml(sha)}</title>
<style>
  body { background: #6b6b6b; color: #eee; font-family: sans-serif; margin: 0; padding: 24px; }
  h1 { font-size: 20px; }
  header { margin-bottom: 16px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border: 1px solid #333; padding: 8px; vertical-align: top; text-align: left; }
  th { background: #3a3a3a; }
  img { max-width: 100%; display: block; border: 1px solid #000; }
  .meta { font-size: 12px; color: #ddd; margin-top: 4px; }
</style>
</head>
<body>
<header>
  <h1>VERIFY-03 contact sheet</h1>
  <div>Commit: <code>${escapeHtml(sha)}</code></div>
  <div>Captured: ${escapeHtml(capturedAt)}</div>
</header>
<table>
  <thead><tr><th>Screen</th>${headerCells}</tr></thead>
  <tbody>
  ${rows}
  </tbody>
</table>
</body>
</html>
`;
}

/** Resolves and validates SCREENSHOT_DIR, then creates a fresh timestamped run directory. */
function prepareRunDir(): { runDir: string; baseDir: string } {
  const raw = process.env.SCREENSHOT_DIR;
  if (!raw) {
    throw new Error("SCREENSHOT_DIR must be set to call prepareRunDir");
  }
  const baseDir = path.resolve(process.cwd(), raw);
  const auditRoot = path.join(process.cwd(), "audit-reports") + path.sep;
  if (baseDir !== auditRoot.slice(0, -1) && !baseDir.startsWith(auditRoot)) {
    throw new Error(
      `SCREENSHOT_DIR (${raw} -> ${baseDir}) must resolve inside ${auditRoot} — refusing to write screenshots elsewhere`,
    );
  }
  fs.mkdirSync(baseDir, { recursive: true });
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(baseDir, iso);
  fs.mkdirSync(runDir, { recursive: true });
  return { runDir, baseDir };
}

async function pageForScreen(
  screen: ScreenDef,
  sharedPage: Page,
  browser: Browser,
): Promise<{ page: Page; close: () => Promise<void> }> {
  if (!screen.signedOut) {
    return { page: sharedPage, close: async () => {} };
  }
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

test.describe("VERIFY-03 breakpoint capture", () => {
  test("VERIFY-03 capture: 10 screens x 390/768/1280", async ({ page, browser }) => {
    test.skip(
      !process.env.SCREENSHOT_DIR,
      "capture tool: set SCREENSHOT_DIR=audit-reports/<name> to run",
    );
    test.setTimeout(300_000);

    const { runDir, baseDir } = prepareRunDir();
    const fixtures = loadFixtures();
    const screens = buildScreens(fixtures);
    const entries: ManifestEntry[] = [];

    for (const screen of screens) {
      const { page: targetPage, close } = await pageForScreen(screen, page, browser);
      try {
        for (const band of RESP_BANDS as readonly RespBand[]) {
          await targetPage.setViewportSize({ width: band.width, height: RESP_VIEWPORT_HEIGHT });
          await targetPage.goto(screen.path);
          await screen.ready(targetPage);

          const contrast = await contrastFindings(targetPage);
          const file = `${screen.id}-${band.width}.png`;
          await shootFullContent(targetPage, path.join(runDir, file));

          entries.push({
            id: screen.id,
            label: screen.label,
            width: band.width,
            band: band.band,
            file,
            contrast,
          });
        }
      } finally {
        await close();
      }
    }

    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: process.cwd(),
      encoding: "utf8",
    }).trim();
    const capturedAt = new Date().toISOString();

    fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify(entries, null, 2));
    fs.writeFileSync(
      path.join(runDir, "index.html"),
      buildIndexHtml(entries, screens, sha, capturedAt),
    );
    fs.writeFileSync(path.join(baseDir, "latest"), runDir);

    // ── Assertions on the TOOL's own output, never on contrast results ──
    expect(entries.length).toBe(screens.length * RESP_BANDS.length);
    for (const entry of entries) {
      const stat = fs.statSync(path.join(runDir, entry.file));
      expect(stat.size).toBeGreaterThan(0);
    }
    const indexHtml = fs.readFileSync(path.join(runDir, "index.html"), "utf8");
    for (const entry of entries) {
      expect(indexHtml).toContain(entry.file);
    }
  });
});
