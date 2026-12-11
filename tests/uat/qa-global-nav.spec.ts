// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 49 QA follow-up — G (Global) and N (Nav) sections of
// .planning/ui-redesign-v3/design_handoff_v3/qa/checklist-live-run-detail.md,
// scoped to the Live Dashboard and Run Detail pages only (Runs list is Phase 50 scope).

import {
  test,
  expect,
  type APIRequestContext,
  type Cookie,
} from "@playwright/test";

const TEST_USER = "uat-qa-global-nav";
const TEST_PASS = "UatTest123!";
const TEST_ORG = "UAT QA Org";

async function ensureUser(api: APIRequestContext) {
  const reg = await api.post("/api/auth/register", {
    data: { username: TEST_USER, password: TEST_PASS, orgName: TEST_ORG },
  });
  // 201 = created, 400 = already exists, 429 = registration rate limiter tripped by a
  // prior run of this same suite — the user from that run should still exist, so fall
  // through to login rather than failing the whole suite.
  if (reg.status() !== 201 && reg.status() !== 400 && reg.status() !== 429) {
    throw new Error(
      `register unexpected status ${reg.status()}: ${await reg.text()}`,
    );
  }
}

// loginRateLimiter is 10/15min/IP (server/auth.ts), shared across every suite and every
// manual run against this dev server. A brief double-call overlap recovers in a few
// seconds; a fully exhausted window takes minutes, which this short retry deliberately
// does not try to ride out (that would blow past beforeAll's own hook timeout) — it just
// fails fast with a clear message instead of a bare "expected 200, got 429".
async function login(api: APIRequestContext) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await api.post("/api/auth/login", {
      data: { username: TEST_USER, password: TEST_PASS },
    });
    if (res.status() === 200) return;
    if (res.status() === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    expect(res.status(), `login status: ${await res.text()}`).toBe(200);
  }
}

let sessionCookies: Cookie[] = [];

test.describe("QA: Global + Nav (Live Dashboard, Run Detail)", () => {
  test.beforeAll(async ({ playwright, baseURL }) => {
    const bootstrap = await playwright.request.newContext({ baseURL });
    await ensureUser(bootstrap);
    await login(bootstrap);
    const state = await bootstrap.storageState();
    sessionCookies = state.cookies;
    await bootstrap.dispose();
  });

  test.beforeEach(async ({ context }) => {
    await context.addCookies(sessionCookies);
  });

  test("G1/G2/G3 — app background, font, tabular numerals", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    const body = page.locator("body");
    await expect(body).toHaveCSS("font-family", /Overpass/);
    await expect(body).toHaveCSS("font-variant-numeric", "tabular-nums");
    const bg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    // DSYS-04 (Phase 52) repointed the `bg-background` Tailwind key `body` uses
    // (index.css, `bg-background text-foreground`) to `--bg-page`, so it now
    // resolves to exactly #101010 (rgb(16, 16, 16)) — the previously documented
    // interim value no longer applies.
    expect(bg).toBe("rgb(16, 16, 16)");
  });

  test("G8/G9 — exactly one h1, heading levels not skipped", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    await expect(page.locator("h1")).toHaveCount(1);
    const order = await page.evaluate(() =>
      Array.from(document.querySelectorAll("h1,h2,h3")).map((h) => h.tagName),
    );
    let seenH2 = false;
    for (const tag of order) {
      if (tag === "H3") expect(seenH2).toBe(true);
      if (tag === "H2") seenH2 = true;
    }
  });

  test("G10 — no sideways scroll at 390/768/1280/1440", async ({ page }) => {
    for (const width of [390, 768, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await page.waitForSelector("nav a");
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      expect(overflow, `sideways scroll at ${width}px`).toBe(false);
    }
  });

  test("G11 — no violet/indigo hues anywhere on Live idle", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    const violetHits = await page.evaluate(() => {
      function hue(r: number, g: number, b: number) {
        r /= 255;
        g /= 255;
        b /= 255;
        const max = Math.max(r, g, b),
          min = Math.min(r, g, b);
        let h = 0;
        const d = max - min;
        if (d !== 0) {
          if (max === r) h = ((g - b) / d) % 6;
          else if (max === g) h = (b - r) / d + 2;
          else h = (r - g) / d + 4;
          h *= 60;
          if (h < 0) h += 360;
        }
        return h;
      }
      const hits: string[] = [];
      document.querySelectorAll("*").forEach((el) => {
        const style = getComputedStyle(el);
        for (const c of [
          style.color,
          style.backgroundColor,
          style.borderColor,
        ]) {
          const m = c.match(
            /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/,
          );
          if (!m) continue;
          const a = m[4] !== undefined ? +m[4] : 1;
          if (a <= 0.05) continue;
          const [r, g, b] = [+m[1], +m[2], +m[3]];
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const h = hue(r, g, b);
          if (h >= 260 && h <= 320 && sat > 15) hits.push(`${el.tagName}:${c}`);
        }
      });
      return hits;
    });
    expect(violetHits, violetHits.join(", ")).toHaveLength(0);
  });

  test("G14 — no 'cap'/'setpoint' display text on Live idle (must say 'limit')", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    const hits = await page.evaluate(() => {
      const found: string[] = [];
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      let n: Node | null;
      while ((n = walker.nextNode())) {
        if (/\bcap\b|setpoint/i.test(n.textContent ?? ""))
          found.push(n.textContent!.trim());
      }
      return found;
    });
    expect(hits, hits.join(" | ")).toHaveLength(0);
  });

  test("G24 — Run Detail header uses 24-hour clock, no AM/PM", async ({
    page,
  }) => {
    await page.goto("/runs");
    const firstRow = page.locator("table tbody tr").first();
    await firstRow.click();
    await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
    const bodyText = await page.locator("main").innerText();
    expect(bodyText).not.toMatch(/\b\d{1,2}:\d{2}(:\d{2})?\s*(AM|PM)\b/i);
  });

  test("G28 — unknown run ID shows a not-found message, not a crash", async ({
    page,
  }) => {
    await page.goto("/runs/does-not-exist-00000");
    await expect(page.getByText(/not found/i)).toBeVisible();
    await expect(
      page.getByRole("button", { name: /back to run/i }),
    ).toBeVisible();
  });

  test("N1/N2 — nav height 64px, side padding matches --page-pad at every width", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    for (const width of [390, 768, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const metrics = await page.evaluate(() => {
        const nav = document.querySelector("nav")!;
        const main = document.querySelector("main")!;
        return {
          navHeight: nav.getBoundingClientRect().height,
          navPad: getComputedStyle(nav).paddingLeft,
          mainPad: getComputedStyle(main).paddingLeft,
        };
      });
      expect(metrics.navHeight, `nav height at ${width}`).toBe(64);
      expect(metrics.navPad, `padding mismatch at ${width}`).toBe(
        metrics.mainPad,
      );
    }
  });

  test("N3 — page content left edge matches the nav logo's left edge", async ({
    page,
  }) => {
    for (const width of [390, 768, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await page.waitForSelector("nav a");
      const { logoLeft, headingLeft } = await page.evaluate(() => {
        const logo = document.querySelector("nav a")!;
        const heading =
          document.querySelector("h2") ??
          document.querySelector("h1:not(.sr-only)");
        return {
          logoLeft: logo.getBoundingClientRect().left,
          headingLeft: heading?.getBoundingClientRect().left ?? -1,
        };
      });
      expect(
        Math.abs(logoLeft - headingLeft),
        `width ${width}: logo ${logoLeft} vs heading ${headingLeft}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  test("N4 — active link is chalk, inactive links are warm grey", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    const colors = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll("nav a")).filter((a) =>
        ["Live", "Scenarios", "Runs", "Audit packs"].includes(
          a.textContent?.trim() ?? "",
        ),
      );
      return links.map((a) => ({
        text: a.textContent!.trim(),
        color: getComputedStyle(a).color,
      }));
    });
    const live = colors.find((c) => c.text === "Live");
    const others = colors.filter((c) => c.text !== "Live");
    expect(live?.color).toBe("rgb(238, 238, 238)");
    for (const o of others) expect(o.color, o.text).toBe("rgb(138, 131, 128)");
  });

  test("N6/N7/N8/N9 — account menu opens, shows identity, closes on outside click and Escape", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await page.waitForSelector("nav a");
    // Name-based lookup breaks once the menu opens — the trigger's visible username text
    // is hidden while the panel (which shows it instead) is open. aria-haspopup is stable
    // in both states.
    const btn = page.locator('[aria-haspopup="menu"]');
    await expect(btn).toHaveAttribute("aria-haspopup", "menu");
    await expect(btn).toHaveCSS("height", "40px");
    await btn.click();
    await expect(btn).toHaveAttribute("aria-expanded", "true");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    // Radix fades/scales the panel in; read its settled size, not a mid-transition frame.
    await expect(async () => {
      const box = await menu.boundingBox();
      expect(box?.width).toBeCloseTo(240, 0);
    }).toPass({ timeout: 2000 });
    await expect(menu).toContainText(/Signed in to/);

    await page.keyboard.press("Escape");
    await expect(btn).toHaveAttribute("aria-expanded", "false");
    await expect(menu).toBeHidden(); // let Radix's close animation finish before reopening

    await btn.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(10, 500);
    await expect(btn).toHaveAttribute("aria-expanded", "false");
  });

  test("N11 — nav links and logo navigate to the right routes", async ({
    page,
  }) => {
    await page.goto("/");
    await page.waitForSelector("nav a");
    await page.getByRole("link", { name: "Scenarios", exact: true }).click();
    await expect(page).toHaveURL(/\/scenarios$/);
    await page.getByRole("link", { name: "Audit packs" }).click();
    await expect(page).toHaveURL(/\/audit-packs$/);
    await page.getByRole("link", { name: "VCN Bench" }).click();
    await expect(page).toHaveURL(/\/runs$/);
  });
});
