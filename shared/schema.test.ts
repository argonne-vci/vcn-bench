// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  operatorMetadataSchema,
  createRunRequestSchema,
  updateRunMetadataSchema,
} from "./schema.js";
import { MAX_TAGS, MAX_TAG_LENGTH } from "./declared-metadata.js";

/** A minimal valid create body — the declared fields are layered on top. */
const base = { scenario: "basic_session" };

describe("operatorMetadataSchema — closed key set (T-42-04, RDECL-02)", () => {
  it("accepts the four declared keys", () => {
    const r = operatorMetadataSchema.safeParse({
      algorithm: "opti-vgi",
      ticket: "VCN-BENCH-42",
      operator: "demo_operator",
      notes: "ramp looked clean",
    });
    expect(r.success).toBe(true);
  });

  it("accepts an empty object — every key is optional", () => {
    expect(operatorMetadataSchema.safeParse({}).success).toBe(true);
  });

  it("REJECTS an unknown key rather than silently storing it", () => {
    expect(operatorMetadataSchema.safeParse({ algorithm: "x", bogus: 1 }).success).toBe(false);
  });

  it.each([
    ["algorithm", 500],
    ["ticket", 200],
    ["operator", 200],
    ["notes", 5000],
  ] as const)("caps %s at %i characters", (key, cap) => {
    expect(operatorMetadataSchema.safeParse({ [key]: "a".repeat(cap) }).success).toBe(true);
    expect(operatorMetadataSchema.safeParse({ [key]: "a".repeat(cap + 1) }).success).toBe(false);
  });
});

describe("createRunRequestSchema — declared fields (RDECL-01, T-42-03)", () => {
  it("accepts a body with no declared fields at all — pre-Phase-42 behaviour", () => {
    expect(createRunRequestSchema.safeParse(base).success).toBe(true);
  });

  it("accepts all nine declared fields together", () => {
    const r = createRunRequestSchema.safeParse({
      ...base,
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
    expect(r.success).toBe(true);
  });

  it.each([
    ["label", 200],
    ["csmsProduct", 100],
    ["csmsVersion", 50],
    ["environment", 200],
  ] as const)("caps %s at %i characters", (key, cap) => {
    expect(createRunRequestSchema.safeParse({ ...base, [key]: "a".repeat(cap) }).success).toBe(true);
    expect(createRunRequestSchema.safeParse({ ...base, [key]: "a".repeat(cap + 1) }).success).toBe(false);
  });

  it(`accepts exactly ${MAX_TAGS} tags and rejects one more`, () => {
    expect(createRunRequestSchema.safeParse({ ...base, tags: new Array(MAX_TAGS).fill("a") }).success).toBe(true);
    expect(createRunRequestSchema.safeParse({ ...base, tags: new Array(MAX_TAGS + 1).fill("a") }).success).toBe(false);
  });

  it(`accepts a ${MAX_TAG_LENGTH}-character tag and rejects one longer`, () => {
    expect(createRunRequestSchema.safeParse({ ...base, tags: ["a".repeat(MAX_TAG_LENGTH)] }).success).toBe(true);
    expect(createRunRequestSchema.safeParse({ ...base, tags: ["a".repeat(MAX_TAG_LENGTH + 1)] }).success).toBe(false);
  });

  it("rejects an unknown key nested inside operatorMetadata", () => {
    const r = createRunRequestSchema.safeParse({ ...base, operatorMetadata: { bogus: "x" } });
    expect(r.success).toBe(false);
  });

  it("still enforces the scenario/scenarioId mutual exclusion", () => {
    expect(createRunRequestSchema.safeParse({ label: "x" }).success).toBe(false);
  });
});

describe("updateRunMetadataSchema — the 42-03 PATCH body (RDECL-03)", () => {
  it("accepts a body carrying only one field", () => {
    expect(updateRunMetadataSchema.safeParse({ label: "just the label" }).success).toBe(true);
  });

  it("accepts an empty body", () => {
    expect(updateRunMetadataSchema.safeParse({}).success).toBe(true);
  });

  it("does NOT require scenario or scenarioId — a PATCH names the run in its path", () => {
    expect(updateRunMetadataSchema.safeParse({ tags: ["scale"] }).success).toBe(true);
  });

  it("enforces the same caps as the create body", () => {
    expect(updateRunMetadataSchema.safeParse({ csmsVersion: "a".repeat(51) }).success).toBe(false);
    expect(updateRunMetadataSchema.safeParse({ tags: new Array(MAX_TAGS + 1).fill("a") }).success).toBe(false);
    expect(updateRunMetadataSchema.safeParse({ operatorMetadata: { bogus: 1 } }).success).toBe(false);
  });
});
