// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import tailwindConfig from "../../../tailwind.config";

const HANDOFF_TOKENS_PATH = path.resolve(
  process.cwd(),
  "design-system/tokens-v3-handoff.css",
);
const TOKENS_V3_PATH = path.resolve(process.cwd(), "client/src/styles/tokens-v3.css");
const INDEX_CSS_PATH = path.resolve(process.cwd(), "client/src/index.css");
const INDEX_HTML_PATH = path.resolve(process.cwd(), "client/index.html");

/** Parses `--name: value` custom-property declarations out of raw CSS text. */
function parseCustomProperties(css: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /--([a-z0-9-]+)\s*:\s*([^;}]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    map.set(match[1], match[2].trim());
  }
  return map;
}

/** Compiles a raw HTML class-string fragment through the real Tailwind config. */
async function compileTailwindUtilities(rawHtml: string): Promise<string> {
  const result = await postcss([
    tailwindcss({
      ...(tailwindConfig as any),
      content: [{ raw: rawHtml, extension: "html" }],
    }),
  ]).process("@tailwind utilities;", { from: undefined });
  return result.css;
}

describe("design tokens v3 (DSYS-01)", () => {
  const handoffCss = fs.readFileSync(HANDOFF_TOKENS_PATH, "utf-8");
  const tokensV3Css = fs.readFileSync(TOKENS_V3_PATH, "utf-8");
  const indexCss = fs.readFileSync(INDEX_CSS_PATH, "utf-8");

  const handoffVars = parseCustomProperties(handoffCss);
  const tokensV3Vars = parseCustomProperties(tokensV3Css);
  const indexVars = parseCustomProperties(indexCss);

  const colors = (tailwindConfig as any).theme.extend.colors;
  const borderRadius = (tailwindConfig as any).theme.extend.borderRadius;
  const fontFamily = (tailwindConfig as any).theme.extend.fontFamily;

  describe("parity: tokens-v3.css matches the handoff tokens.css", () => {
    it("declares exactly the same set of custom properties", () => {
      expect(tokensV3Vars.size).toBe(handoffVars.size);
      expect(new Set(tokensV3Vars.keys())).toEqual(new Set(handoffVars.keys()));
    });

    it("has identical (whitespace-trimmed) values for every property", () => {
      for (const [name, value] of handoffVars) {
        expect(tokensV3Vars.get(name)).toBe(value);
      }
    });

    it("sets body { font-variant-numeric: tabular-nums }", () => {
      expect(tokensV3Css).toMatch(/body\s*\{\s*font-variant-numeric\s*:\s*tabular-nums\s*\}/);
    });
  });

  describe("collision: tokens-v3.css vs index.css", () => {
    it("shares exactly {font-sans, font-mono} with index.css", () => {
      const collisions = [...tokensV3Vars.keys()].filter((name) => indexVars.has(name));
      expect(new Set(collisions)).toEqual(new Set(["font-sans", "font-mono"]));
    });
  });

  describe("every v3 colour token is a matching Tailwind colour key", () => {
    const nonColorPrefixes = ["fs-", "page-pad", "content-max", "bp-", "radius-", "font-", "ease"];
    const colorNames = [...handoffVars.keys()].filter(
      (name) => !nonColorPrefixes.some((prefix) => name === prefix || name.startsWith(prefix)),
    );

    it("found at least one colour token name to check (sanity)", () => {
      expect(colorNames.length).toBeGreaterThan(0);
    });

    it.each(colorNames)("colors[%s] === var(--%s)", (name) => {
      expect(colors[name]).toBe(`var(--${name})`);
    });
  });

  describe("compiled Tailwind output (tokens.css -> Tailwind -> CSS)", () => {
    let css: string;

    beforeAll(async () => {
      css = await compileTailwindUtilities(
        "bg-bg-page text-text-1 border-line-2 bg-status-pass-bg text-status-warn " +
          "stroke-data-primary bg-ramp-3 text-run-2 rounded-control rounded-panel " +
          "text-fs-verdict px-page-pad max-w-content ease-ease",
      );
    });

    it("compiles bg-bg-page to background-color: var(--bg-page)", () => {
      expect(css).toContain("background-color: var(--bg-page)");
    });

    it("compiles text-text-1 to color: var(--text-1)", () => {
      expect(css).toContain("color: var(--text-1)");
    });

    it("compiles rounded-control to border-radius: var(--radius-control)", () => {
      expect(css).toContain("border-radius: var(--radius-control)");
    });

    it("compiles rounded-panel to border-radius: var(--radius-panel)", () => {
      expect(css).toContain("border-radius: var(--radius-panel)");
    });

    it("compiles text-fs-verdict to font-size: var(--fs-verdict)", () => {
      expect(css).toContain("font-size: var(--fs-verdict)");
    });

    it("compiles text-fs-verdict's letter-spacing to -1.5px", () => {
      expect(css).toContain("letter-spacing: -1.5px");
    });

    it("compiles px-page-pad to padding-left: var(--page-pad)", () => {
      expect(css).toContain("padding-left: var(--page-pad)");
    });

    it("compiles max-w-content to max-width: var(--content-max)", () => {
      expect(css).toContain("max-width: var(--content-max)");
    });
  });

  describe("old shadcn key names alias v3 tokens (DSYS-04)", () => {
    /** Dotted-path getter, e.g. get(colors, "card.DEFAULT"). */
    function get(obj: any, dottedPath: string): unknown {
      return dottedPath.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
    }

    /** The alias a repointed key must resolve to: color-mix, never a bare var(). */
    function expectedAlias(token: string): string {
      return `color-mix(in srgb, var(--${token}) calc(<alpha-value> * 100%), transparent)`;
    }

    // Authoritative mapping table from 52-01-PLAN.md's context section.
    const MAPPING: Array<[path: string, token: string]> = [
      ["background", "bg-page"],
      ["foreground", "text-1"],
      ["border", "line-2"],
      ["input", "line-3"],
      ["ring", "chalk"],
      ["card.DEFAULT", "surface-1"],
      ["card.foreground", "text-1"],
      ["card.border", "line-2"],
      ["popover.DEFAULT", "surface-3"],
      ["popover.foreground", "text-1"],
      ["popover.border", "line-3"],
      ["primary.DEFAULT", "chalk"],
      ["primary.foreground", "bg-page"],
      ["primary.border", "chalk"],
      ["secondary.DEFAULT", "surface-3"],
      ["secondary.foreground", "text-1"],
      ["secondary.border", "line-3"],
      ["muted.DEFAULT", "surface-2"],
      ["muted.foreground", "text-4"],
      ["muted.border", "line-2"],
      ["accent.DEFAULT", "line-2"],
      ["accent.foreground", "text-1"],
      ["accent.border", "line-3"],
      ["destructive.DEFAULT", "status-fail"],
      ["destructive.foreground", "on-status"],
      ["destructive.border", "status-fail"],
    ];

    it.each(MAPPING)("colors.%s aliases var(--%s) via color-mix", (dottedPath, token) => {
      expect(get(colors, dottedPath)).toBe(expectedAlias(token));
    });

    it("colors.chart is removed", () => {
      expect(colors.chart).toBeUndefined();
    });

    it("colors.sidebar is removed", () => {
      expect(colors.sidebar).toBeUndefined();
    });

    it('colors["sidebar-primary"] is removed', () => {
      expect(colors["sidebar-primary"]).toBeUndefined();
    });

    it('colors["sidebar-accent"] is removed', () => {
      expect(colors["sidebar-accent"]).toBeUndefined();
    });

    it("no string value anywhere in colors contains the old hsl( wrapper", () => {
      const offenders: string[] = [];
      function walk(value: unknown, pathSoFar: string) {
        if (typeof value === "string") {
          if (value.includes("hsl(")) offenders.push(`${pathSoFar} = ${value}`);
        } else if (value && typeof value === "object") {
          for (const [key, child] of Object.entries(value)) {
            walk(child, pathSoFar ? `${pathSoFar}.${key}` : key);
          }
        }
      }
      walk(colors, "colors");
      expect(offenders).toEqual([]);
    });
  });

  describe("opacity modifiers on aliased keys still compile (DSYS-04)", () => {
    let css: string;

    beforeAll(async () => {
      css = await compileTailwindUtilities(
        "bg-background text-muted-foreground bg-muted/20 hover:bg-primary/90 border-destructive/30 ring-ring",
      );
    });

    it("compiles bg-background to the bg-page color-mix alias", () => {
      expect(css).toContain("var(--bg-page)");
    });

    it("compiles text-muted-foreground to the text-4 color-mix alias", () => {
      expect(css).toContain("var(--text-4)");
    });

    it("compiles bg-muted/20 with a working opacity modifier", () => {
      expect(css).toContain(
        "color-mix(in srgb, var(--surface-2) calc(0.2 * 100%), transparent)",
      );
    });

    it("compiles hover:bg-primary/90 with a working opacity modifier", () => {
      expect(css).toContain("var(--chalk) calc(0.9 * 100%)");
    });

    it("compiles border-destructive/30 with a working opacity modifier", () => {
      expect(css).toContain("var(--status-fail) calc(0.3 * 100%)");
    });
  });

  describe("unchanged non-aliased keys", () => {
    it("colors.status.online is unchanged", () => {
      expect(colors.status.online).toBe("rgb(34 197 94)");
    });

    it("borderRadius.lg is unchanged", () => {
      expect(borderRadius.lg).toBe(".5625rem");
    });

    it("borderRadius.md is unchanged", () => {
      expect(borderRadius.md).toBe(".375rem");
    });

    it("borderRadius.sm is unchanged", () => {
      expect(borderRadius.sm).toBe(".1875rem");
    });

    it("fontFamily.sans is unchanged", () => {
      expect(fontFamily.sans).toEqual(["var(--font-sans)"]);
    });

    it("fontFamily.mono is unchanged", () => {
      expect(fontFamily.mono).toEqual(["var(--font-mono)"]);
    });
  });

  describe("DSYS-04: index.css carries no old colour token set", () => {
    /** The only custom properties index.css may still declare after DSYS-04. */
    const REMAINING_INDEX_CSS_PROPS: Set<string> = new Set([
      "button-outline",
      "badge-outline",
      "elevate-1",
      "elevate-2",
      "font-sans",
      "font-serif",
      "font-mono",
      "radius",
      "shadow-2xs",
      "shadow-xs",
      "shadow-sm",
      "shadow",
      "shadow-md",
      "shadow-lg",
      "shadow-xl",
      "shadow-2xl",
      "tracking-normal",
      "spacing",
    ]);

    it("declares exactly the structural (non-colour) custom properties", () => {
      expect(new Set(indexVars.keys())).toEqual(REMAINING_INDEX_CSS_PROPS);
    });

    it("contains no .dark block", () => {
      expect(indexCss).not.toMatch(/^\.dark\s*\{/m);
    });
  });
});

describe("fonts (DSYS-02)", () => {
  const indexHtml = fs.readFileSync(INDEX_HTML_PATH, "utf-8");
  const indexCss = fs.readFileSync(INDEX_CSS_PATH, "utf-8");

  it("has exactly one Google Fonts stylesheet link, pointing at Overpass / Overpass Mono", () => {
    const stylesheetLinks = [
      ...indexHtml.matchAll(/<link[^>]*href="(https:\/\/fonts\.googleapis\.com\/css2\?[^"]*)"[^>]*rel="stylesheet"[^>]*>/g),
    ];
    expect(stylesheetLinks.length).toBe(1);
    expect(stylesheetLinks[0][1]).toBe(
      "https://fonts.googleapis.com/css2?family=Overpass:wght@400;500;600;700&family=Overpass+Mono:wght@400;700&display=swap",
    );
  });

  it("contains no reference to Fira in index.html or index.css", () => {
    expect(indexHtml).not.toContain("Fira");
    expect(indexCss).not.toContain("Fira");
  });

  it("declares --font-sans and --font-mono as Overpass / Overpass Mono, matching tokens-v3.css", () => {
    const indexVars = parseCustomProperties(indexCss);
    expect(indexVars.get("font-sans")).toBe("'Overpass', sans-serif");
    expect(indexVars.get("font-mono")).toBe("'Overpass Mono', monospace");
  });

  it("keeps both preconnect links", () => {
    expect(indexHtml).toContain('<link rel="preconnect" href="https://fonts.googleapis.com">');
    expect(indexHtml).toMatch(
      /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin>/,
    );
  });
});
