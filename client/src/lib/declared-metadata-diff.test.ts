// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Tests for the pure declared-metadata diff (Plan 42-09, Task 1).
 *
 * No React, no DOM, no network — the whole point of extracting this module is
 * that the tag-set rule can be proven without a browser environment.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diffDeclaredMetadata, type DeclaredRunLike } from "./declared-metadata-diff";

function makeRun(id: string, declared: Partial<DeclaredRunLike> = {}): DeclaredRunLike {
  return { id, ...declared };
}

describe("diffDeclaredMetadata", () => {
  it("returns no rows for two runs identical in all nine declared fields", () => {
    const declared = {
      label: "Load Test",
      csmsProduct: "CitrineOS",
      csmsVersion: "v1.8.3",
      environment: "EC2 m6i.2xlarge",
      tags: ["scale", "regression"],
      operatorMetadata: {
        algorithm: "Opti-VGI",
        ticket: "VCN-BENCH-142",
        operator: "demo_operator",
        notes: "Stalled at 724.",
      },
    };
    const rows = diffDeclaredMetadata([makeRun("a", declared), makeRun("b", declared)]);
    expect(rows).toHaveLength(0);
  });

  it("returns exactly one row, for CSMS Version, when only that field differs", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { label: "Load Test", csmsVersion: "v1.8.3" }),
      makeRun("b", { label: "Load Test", csmsVersion: "v1.9.0" }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe("csmsVersion");
    expect(rows[0].label).toBe("CSMS Version");
    expect(rows[0].values).toEqual([
      { runId: "a", value: "v1.8.3" },
      { runId: "b", value: "v1.9.0" },
    ]);
  });

  it("produces NO tags row when the same tags are declared in a different order", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { tags: ["scale", "regression", "citrineos"] }),
      makeRun("b", { tags: ["citrineos", "scale", "regression"] }),
    ]);
    expect(rows.map((r) => r.key)).not.toContain("tags");
    expect(rows).toHaveLength(0);
  });

  it("produces no tags row when a repeated tag makes the two arrays different lengths", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { tags: ["scale", "scale", "soak"] }),
      makeRun("b", { tags: ["soak", "scale"] }),
    ]);
    expect(rows).toHaveLength(0);
  });

  it("carries each run's FULL tag set on a tags row, not a delta", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { tags: ["scale", "regression"] }),
      makeRun("b", { tags: ["soak"] }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe("tags");
    expect(rows[0].values).toEqual([
      { runId: "a", tags: ["scale", "regression"] },
      { runId: "b", tags: ["soak"] },
    ]);
  });

  it("treats a field declared in one run and blank in another as a difference", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { operatorMetadata: { ticket: "VCN-BENCH-142" } }),
      makeRun("b", {}),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe("ticket");
    expect(rows[0].values[0]).toEqual({ runId: "a", value: "VCN-BENCH-142" });
    // The blank side carries no value at all, so the caller renders MissingValue.
    expect(rows[0].values[1]).toEqual({ runId: "b" });
    expect("value" in rows[0].values[1]).toBe(false);
  });

  it("treats null, undefined, empty string and whitespace as the same absent value", () => {
    const rows = diffDeclaredMetadata([
      makeRun("a", { label: null, csmsVersion: "" }),
      makeRun("b", { label: undefined, csmsVersion: "   " }),
    ]);
    expect(rows).toHaveLength(0);
  });

  it("produces exactly nine rows for five runs where every field differs", () => {
    const runs = [1, 2, 3, 4, 5].map((n) =>
      makeRun(`run-${n}`, {
        label: `label ${n}`,
        csmsProduct: `product ${n}`,
        csmsVersion: `v${n}`,
        environment: `env ${n}`,
        tags: [`tag-${n}`],
        operatorMetadata: {
          algorithm: `algo ${n}`,
          ticket: `TICKET-${n}`,
          operator: `operator ${n}`,
          notes: `notes ${n}`,
        },
      }),
    );
    const rows = diffDeclaredMetadata(runs);
    expect(rows).toHaveLength(9);
    // Never more than nine, whatever the run count.
    expect(rows.every((r) => r.values).valueOf()).toBe(true);
    expect(rows[0].values).toHaveLength(5);
  });

  it("orders rows by the documented field order, not by discovery order", () => {
    // Declared here notes-first, so a discovery-ordered implementation fails.
    const rows = diffDeclaredMetadata([
      makeRun("a", {
        operatorMetadata: { notes: "one", ticket: "T-1" },
        csmsVersion: "v1",
        label: "A",
        tags: ["x"],
      }),
      makeRun("b", {
        operatorMetadata: { notes: "two", ticket: "T-2" },
        csmsVersion: "v2",
        label: "B",
        tags: ["y"],
      }),
    ]);
    expect(rows.map((r) => r.key)).toEqual([
      "label",
      "csmsVersion",
      "tags",
      "ticket",
      "notes",
    ]);
  });

  it("returns no rows for fewer than two runs", () => {
    expect(diffDeclaredMetadata([])).toHaveLength(0);
    expect(diffDeclaredMetadata([makeRun("a", { label: "only" })])).toHaveLength(0);
  });

  it("keeps the caller's run order in every row's values", () => {
    const rows = diffDeclaredMetadata([
      makeRun("c", { label: "C" }),
      makeRun("a", { label: "A" }),
      makeRun("b", { label: "B" }),
    ]);
    expect(rows[0].values.map((v) => v.runId)).toEqual(["c", "a", "b"]);
  });

  it("imports nothing from react, so it stays testable without a browser", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./declared-metadata-diff.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']react["']/);
  });
});
