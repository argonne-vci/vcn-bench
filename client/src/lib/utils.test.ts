// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * utils.test.ts — Phase 48 Plan 04 Task 1.
 *
 * Proves cn()'s tailwind-merge config knows the v3 fs-* font sizes and the
 * control/panel radii, so a v3 override passed to a shadcn primitive
 * replaces the primitive's default instead of being silently dropped or
 * losing to the default on class-order collision. Also pins every
 * pre-existing merge behaviour so the extend doesn't regress the stock
 * config's resolution.
 */
import { describe, it, expect } from "vitest";
import { cn } from "./utils";

const FS_KEYS = [
  "fs-verdict",
  "fs-value",
  "fs-title",
  "fs-section",
  "fs-panel",
  "fs-body",
  "fs-label",
  "fs-caption",
] as const;

describe("cn() — v3 font-size and radius merges survive shadcn defaults", () => {
  it("a v3 radius and font-size override beat shadcn's rounded-sm/text-sm", () => {
    const result = cn("rounded-sm px-2 py-1.5 text-sm", "rounded-control px-3 text-fs-label text-text-1");
    expect(result).toContain("rounded-control");
    expect(result).toContain("text-fs-label");
    expect(result).toContain("text-text-1");
    expect(result).not.toContain("rounded-sm");
    expect(result).not.toMatch(/(?<!fs-)\btext-sm\b/);
  });

  it("rounded-panel beats rounded-md (DropdownMenuContent shape)", () => {
    const result = cn("rounded-md bg-popover p-1 shadow-md", "rounded-panel bg-surface-3 p-1.5 shadow-none");
    expect(result).toContain("rounded-panel");
    expect(result).not.toContain("rounded-md");
  });

  it("DropdownMenuLabel-shaped merge resolves to exactly the v3 override", () => {
    const result = cn("text-sm font-semibold", "text-fs-caption font-normal");
    expect(result).toBe("text-fs-caption font-normal");
  });

  it.each(FS_KEYS)("fs-%s replaces a preceding text-sm", (key) => {
    const result = cn("text-sm", `text-${key}`);
    expect(result).toBe(`text-${key}`);
  });

  it("old merges are unchanged: text-sm/text-xs collapses to text-xs with muted-foreground kept", () => {
    expect(cn("text-sm text-muted-foreground", "text-xs")).toBe("text-muted-foreground text-xs");
  });

  it("old merges are unchanged: rounded-md/rounded-lg collapses to rounded-lg", () => {
    expect(cn("rounded-md", "rounded-lg")).toBe("rounded-lg");
  });
});
