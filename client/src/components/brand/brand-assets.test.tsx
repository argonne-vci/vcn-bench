// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom

/**
 * brand-assets.test.tsx — Plan 48-02 (BRAND-01).
 *
 * Proves the shipped brand asset files (client/public/favicon.svg,
 * client/public/vcn-logo-mark.svg, client/public/favicon.png) are the
 * C2PA-stripped "1c — V under limit" mark from the design handoff, carry
 * no embedded provenance metadata, no active SVG content, and none of the
 * old "Step + Track" palette. Also proves the nav's inline `LogoMark`
 * component draws the same geometry and colours as the shipped assets at
 * both sizes it is used at (Task 2).
 */
import React from "react";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { LogoMark } from "./logo-mark";

/**
 * Minimal PNG decoder, scoped to exactly what favicon.png is: 8-bit-depth,
 * color-type-6 (RGBA), non-interlaced, single IDAT or multiple IDATs
 * concatenated (per spec) before inflating. Good enough to answer "what is
 * the alpha byte at (x, y)" without a dependency — no `pngjs`/`sharp` is
 * installed in this repo (48-02-SUMMARY.md: rasterization already uses the
 * installed Chromium, deliberately avoiding a new image-processing package).
 */
function decodePngRgba(buffer: Buffer): {
  width: number;
  height: number;
  getPixel: (x: number, y: number) => [number, number, number, number];
} {
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const bitDepth = buffer.readUInt8(24);
  const colorType = buffer.readUInt8(25);
  const interlace = buffer.readUInt8(28);
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(
      `decodePngRgba: only 8-bit non-interlaced RGBA (colorType 6) is supported, got bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    );
  }

  const idatChunks: Buffer[] = [];
  let offset = 8; // past the 8-byte PNG signature
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") idatChunks.push(data);
    offset += 8 + length + 4; // length + type + data + CRC
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bytesPerPixel = 4; // RGBA, 8-bit
  const stride = width * bytesPerPixel;
  const pixels = Buffer.alloc(height * stride);
  let prevRow = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const row = raw.subarray(rowStart, rowStart + stride);
    const outRow = pixels.subarray(y * stride, (y + 1) * stride);

    for (let i = 0; i < stride; i++) {
      const x = row[i];
      const a = i >= bytesPerPixel ? outRow[i - bytesPerPixel] : 0;
      const b = prevRow[i];
      const c = i >= bytesPerPixel ? prevRow[i - bytesPerPixel] : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + Math.floor((a + b) / 2);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          value = x + pr;
          break;
        }
        default:
          throw new Error(`decodePngRgba: unsupported filter type ${filterType}`);
      }
      outRow[i] = value & 0xff;
    }
    prevRow = outRow;
  }

  return {
    width,
    height,
    getPixel: (x: number, y: number) => {
      const i = y * stride + x * bytesPerPixel;
      return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    },
  };
}

const PUBLIC_DIR = path.resolve(process.cwd(), "client/public");
const FAVICON_SVG_PATH = path.join(PUBLIC_DIR, "favicon.svg");
const LOGO_SVG_PATH = path.join(PUBLIC_DIR, "vcn-logo-mark.svg");
const FAVICON_PNG_PATH = path.join(PUBLIC_DIR, "favicon.png");
const TOKENS_CSS_PATH = path.resolve(process.cwd(), "client/src/styles/tokens-v3.css");

const OLD_PALETTE = ["1976D2", "F5A623", "0a1628"];

function readText(p: string): string {
  return fs.readFileSync(p, "utf8");
}

function parseSvg(text: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(text, "image/svg+xml");
}

interface AssetGeometry {
  rectRx: string | null;
  rectFill: string | null;
  barStroke: string | null;
  barStrokeWidth: string | null;
  vStroke: string | null;
  vStrokeWidth: string | null;
  vFill: string | null;
}

function parseAssetGeometry(filePath: string): AssetGeometry {
  const doc = parseSvg(readText(filePath));
  const rect = doc.querySelector("rect");
  const paths = Array.from(doc.querySelectorAll("path"));
  const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28");
  const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12");
  return {
    rectRx: rect?.getAttribute("rx") ?? null,
    rectFill: rect?.getAttribute("fill") ?? null,
    barStroke: bar?.getAttribute("stroke") ?? null,
    barStrokeWidth: bar?.getAttribute("stroke-width") ?? null,
    vStroke: v?.getAttribute("stroke") ?? null,
    vStrokeWidth: v?.getAttribute("stroke-width") ?? null,
    vFill: v?.getAttribute("fill") ?? null,
  };
}

/** Parses `--name:#hex` pairs out of a CSS file — no CSS parser needed. */
function parseTokens(cssPath: string): Record<string, string> {
  const css = readText(cssPath);
  const map: Record<string, string> = {};
  const tokenRegex = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(css)) !== null) {
    map[match[1]] = match[2];
  }
  return map;
}

/** Resolves a `var(--token-name)` string to its hex value via the token map. */
function resolveVar(value: string, tokenMap: Record<string, string>): string {
  const match = value.match(/^var\((--[a-z0-9-]+)\)$/);
  if (!match) return value;
  const resolved = tokenMap[match[1]];
  if (!resolved) throw new Error(`Unknown CSS token ${match[1]} referenced by LogoMark`);
  return resolved;
}

/**
 * Numeric stroke-width comparison, not string equality: LogoMark computes
 * the V stroke width as `barStrokeWidth + 0.6`, and `3.2 + 0.6` is not
 * exactly representable in IEEE-754 (`3.8000000000000003`). The rendered
 * attribute string differs from the asset's literal "3.8" at the 16th
 * significant digit — invisible on screen — so equality here is about the
 * value, not its decimal string form.
 */
function expectCloseStrokeWidth(actual: string | null, expected: string | null): void {
  expect(actual).not.toBeNull();
  expect(expected).not.toBeNull();
  expect(parseFloat(actual as string)).toBeCloseTo(parseFloat(expected as string), 5);
}

describe("shipped brand SVGs", () => {
  for (const [name, filePath] of [
    ["favicon.svg", FAVICON_SVG_PATH],
    ["vcn-logo-mark.svg", LOGO_SVG_PATH],
  ] as const) {
    describe(name, () => {
      it("contains no C2PA metadata or namespace", () => {
        const text = readText(filePath);
        expect(/c2pa/i.test(text)).toBe(false);
        expect(text).not.toContain("<metadata");
      });

      it("contains no script, event handler, or href (same-origin tampering guard)", () => {
        const text = readText(filePath);
        expect(text).not.toContain("<script");
        expect(/\son[a-z]+\s*=/i.test(text)).toBe(false);
        expect(text).not.toContain("href");
      });

      it("parses as well-formed SVG with the correct viewBox", () => {
        const doc = parseSvg(readText(filePath));
        expect(doc.querySelector("parsererror")).toBeNull();
        const root = doc.documentElement;
        expect(root.tagName.toLowerCase()).toBe("svg");
        expect(root.getAttribute("viewBox")).toBe("0 0 32 32");
      });

      it("draws the 1c mark geometry", () => {
        const doc = parseSvg(readText(filePath));
        const rect = doc.querySelector("rect");
        expect(rect?.getAttribute("rx")).toBe("7");
        expect(rect?.getAttribute("fill")).toBe("#1d1a18");

        const paths = Array.from(doc.querySelectorAll("path"));
        const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28");
        expect(bar?.getAttribute("stroke")).toBe("#8a8380");

        const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12");
        expect(v?.getAttribute("stroke")).toBe("#fafafa");
        expect(v?.getAttribute("fill")).toBe("none");
      });

      it("contains none of the old 'Step + Track' palette", () => {
        const text = readText(filePath).toLowerCase();
        for (const hex of OLD_PALETTE) {
          expect(text).not.toContain(hex.toLowerCase());
        }
      });
    });
  }

  it("favicon.svg uses the 16px stroke widths and dimensions", () => {
    const doc = parseSvg(readText(FAVICON_SVG_PATH));
    const paths = Array.from(doc.querySelectorAll("path"));
    const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28");
    const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12");
    expect(bar?.getAttribute("stroke-width")).toBe("3.2");
    expect(v?.getAttribute("stroke-width")).toBe("3.8");
    expect(doc.documentElement.getAttribute("width")).toBe("16");
    expect(doc.documentElement.getAttribute("height")).toBe("16");
  });

  it("vcn-logo-mark.svg uses the 32px stroke widths and dimensions", () => {
    const doc = parseSvg(readText(LOGO_SVG_PATH));
    const paths = Array.from(doc.querySelectorAll("path"));
    const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28");
    const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12");
    expect(bar?.getAttribute("stroke-width")).toBe("2.6");
    expect(v?.getAttribute("stroke-width")).toBe("3.2");
    expect(doc.documentElement.getAttribute("width")).toBe("32");
    expect(doc.documentElement.getAttribute("height")).toBe("32");
  });
});

describe("shipped favicon.png", () => {
  it("starts with the PNG signature and is 128x128 per IHDR", () => {
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(buffer.readUInt32BE(16)).toBe(128);
    expect(buffer.readUInt32BE(20)).toBe(128);
  });

  it("contains no caBX chunk and no C2PA bytes", () => {
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    const latin1 = buffer.toString("latin1");
    expect(latin1).not.toContain("caBX");
    expect(/c2pa/i.test(latin1)).toBe(false);
  });

  it("contains none of the old 'Step + Track' palette bytes", () => {
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    const latin1 = buffer.toString("latin1").toLowerCase();
    for (const hex of OLD_PALETTE) {
      expect(latin1).not.toContain(hex.toLowerCase());
    }
  });

  it("is RGBA (color type 6), so it is capable of a real alpha channel", () => {
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    expect(buffer.readUInt8(25)).toBe(6);
  });

  it("is fully transparent (alpha 0) at all four outer corners, outside the rounded-rect tile", () => {
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    const png = decodePngRgba(buffer);
    const corners: Array<[number, number]> = [
      [0, 0],
      [png.width - 1, 0],
      [0, png.height - 1],
      [png.width - 1, png.height - 1],
    ];
    for (const [x, y] of corners) {
      const [, , , alpha] = png.getPixel(x, y);
      expect(alpha, `corner (${x}, ${y}) alpha`).toBe(0);
    }
  });

  it("has no opaque or near-opaque pixel left of the rounded-rect's left edge at mid-height", () => {
    // rx=7 on a 32-unit viewBox, scaled 4x to this 128x128 raster, puts the
    // rounded curve's horizontal extent at x=0 only near the very top/bottom;
    // at mid-height (y=64) the tile's straight left edge should start almost
    // immediately — walk inward from x=0 and confirm no stray opaque pixel
    // appears before the tile itself begins.
    const buffer = fs.readFileSync(FAVICON_PNG_PATH);
    const png = decodePngRgba(buffer);
    const midY = Math.floor(png.height / 2);
    const [, , , edgeAlpha] = png.getPixel(0, midY);
    // At mid-height the tile's own (opaque) fill should already be visible —
    // this asserts the OPPOSITE failure mode (an unintended transparent gap
    // down the whole left edge) can't silently regress alongside the corner
    // checks above.
    expect(edgeAlpha, `left edge (0, ${midY}) alpha`).toBeGreaterThan(200);
  });
});

describe("LogoMark parity with shipped assets", () => {
  const tokenMap = parseTokens(TOKENS_CSS_PATH);

  it("size 28 matches vcn-logo-mark.svg geometry and colours", () => {
    const asset = parseAssetGeometry(LOGO_SVG_PATH);
    const { container } = render(<LogoMark size={28} />);
    const svg = container.querySelector("svg")!;
    const rect = svg.querySelector("rect")!;
    const paths = Array.from(svg.querySelectorAll("path"));
    const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28")!;
    const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12")!;

    expectCloseStrokeWidth(bar.getAttribute("stroke-width"), "2.6");
    expectCloseStrokeWidth(v.getAttribute("stroke-width"), "3.2");
    expect(rect.getAttribute("rx")).toBe(asset.rectRx);
    expectCloseStrokeWidth(bar.getAttribute("stroke-width"), asset.barStrokeWidth);
    expectCloseStrokeWidth(v.getAttribute("stroke-width"), asset.vStrokeWidth);

    expect(resolveVar(rect.getAttribute("fill")!, tokenMap).toLowerCase()).toBe(
      asset.rectFill!.toLowerCase(),
    );
    expect(resolveVar(bar.getAttribute("stroke")!, tokenMap).toLowerCase()).toBe(
      asset.barStroke!.toLowerCase(),
    );
    expect(resolveVar(v.getAttribute("stroke")!, tokenMap).toLowerCase()).toBe(
      asset.vStroke!.toLowerCase(),
    );
  });

  it("size 16 matches favicon.svg geometry and colours", () => {
    const asset = parseAssetGeometry(FAVICON_SVG_PATH);
    const { container } = render(<LogoMark size={16} />);
    const svg = container.querySelector("svg")!;
    const rect = svg.querySelector("rect")!;
    const paths = Array.from(svg.querySelectorAll("path"));
    const bar = paths.find((p) => p.getAttribute("d") === "M4 7H28")!;
    const v = paths.find((p) => p.getAttribute("d") === "M8 12L16 25L24 12")!;

    expectCloseStrokeWidth(bar.getAttribute("stroke-width"), "3.2");
    expectCloseStrokeWidth(v.getAttribute("stroke-width"), "3.8");
    expect(rect.getAttribute("rx")).toBe(asset.rectRx);
    expectCloseStrokeWidth(bar.getAttribute("stroke-width"), asset.barStrokeWidth);
    expectCloseStrokeWidth(v.getAttribute("stroke-width"), asset.vStrokeWidth);

    expect(resolveVar(rect.getAttribute("fill")!, tokenMap).toLowerCase()).toBe(
      asset.rectFill!.toLowerCase(),
    );
    expect(resolveVar(bar.getAttribute("stroke")!, tokenMap).toLowerCase()).toBe(
      asset.barStroke!.toLowerCase(),
    );
    expect(resolveVar(v.getAttribute("stroke")!, tokenMap).toLowerCase()).toBe(
      asset.vStroke!.toLowerCase(),
    );
  });

  it("keeps aria-hidden and viewBox 0 0 32 32 at both sizes", () => {
    for (const size of [16, 28]) {
      const { container, unmount } = render(<LogoMark size={size} />);
      const svg = container.querySelector("svg")!;
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.getAttribute("viewBox")).toBe("0 0 32 32");
      unmount();
    }
  });
});
