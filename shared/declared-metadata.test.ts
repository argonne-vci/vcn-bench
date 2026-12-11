// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  MAX_TAGS,
  MAX_TAG_LENGTH,
  DECLARED_FIELD_LABELS,
  normalizeTags,
  normalizeDeclaredMetadata,
} from "./declared-metadata.js";

describe("declared-metadata constants", () => {
  it("caps tags at 10 and tag length at 30 (42-UI-SPEC Tag Chip Contract)", () => {
    expect(MAX_TAGS).toBe(10);
    expect(MAX_TAG_LENGTH).toBe(30);
  });

  it("labels all nine declared fields", () => {
    expect(DECLARED_FIELD_LABELS).toEqual({
      label: "Label",
      csmsProduct: "CSMS Product",
      csmsVersion: "CSMS Version",
      environment: "Environment",
      tags: "Tags",
      algorithm: "Algorithm",
      ticket: "Ticket",
      operator: "Operator",
      notes: "Notes",
    });
  });
});

describe("normalizeTags", () => {
  it("lowercases, trims, drops empties and deduplicates", () => {
    expect(normalizeTags(["Scale", " scale ", "regression", ""])).toEqual([
      "scale",
      "regression",
    ]);
  });

  it("preserves first-seen order", () => {
    expect(normalizeTags(["zeta", "Alpha", "ZETA", "alpha"])).toEqual(["zeta", "alpha"]);
  });

  it("drops whitespace-only entries", () => {
    expect(normalizeTags(["   ", "\t", "ok"])).toEqual(["ok"]);
  });

  it("returns an empty array for undefined or an empty input", () => {
    expect(normalizeTags(undefined)).toEqual([]);
    expect(normalizeTags([])).toEqual([]);
  });
});

describe("normalizeDeclaredMetadata", () => {
  it("normalises tags and trims every scalar string", () => {
    expect(
      normalizeDeclaredMetadata({
        label: "  500 VCN after B1 patch  ",
        csmsProduct: " CitrineOS ",
        csmsVersion: " v1.8.3 ",
        environment: " EC2 m6i.2xlarge ",
        tags: ["Scale", " scale ", "Regression"],
        operatorMetadata: {
          algorithm: " opti-vgi ",
          ticket: " VCN-BENCH-42 ",
          operator: " demo_operator ",
          notes: "  ramp looked clean  ",
        },
      }),
    ).toEqual({
      label: "500 VCN after B1 patch",
      csmsProduct: "CitrineOS",
      csmsVersion: "v1.8.3",
      environment: "EC2 m6i.2xlarge",
      tags: ["scale", "regression"],
      operatorMetadata: {
        algorithm: "opti-vgi",
        ticket: "VCN-BENCH-42",
        operator: "demo_operator",
        notes: "ramp looked clean",
      },
    });
  });

  it("omits a scalar that trims to empty rather than storing a blank string", () => {
    const out = normalizeDeclaredMetadata({ label: "   ", csmsProduct: "CitrineOS" });
    expect(out.label).toBeUndefined();
    expect(out.csmsProduct).toBe("CitrineOS");
  });

  it("omits tags entirely when the input omits them", () => {
    const out = normalizeDeclaredMetadata({ label: "x" });
    expect("tags" in out).toBe(false);
  });

  it("keeps an explicitly empty tags array as an empty array (a deliberate clear)", () => {
    expect(normalizeDeclaredMetadata({ tags: [] }).tags).toEqual([]);
  });

  it("omits operatorMetadata when every key trims away", () => {
    const out = normalizeDeclaredMetadata({ operatorMetadata: { notes: "  " } });
    expect(out.operatorMetadata).toBeUndefined();
  });

  it("returns an empty object for empty input — a run declaring nothing is unchanged", () => {
    expect(normalizeDeclaredMetadata({})).toEqual({});
  });
});
