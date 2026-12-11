// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * audit-pack-view.test.ts — Phase 50 Plan 08 Task 2 (AUDIT-01, RESP-02).
 *
 * Pure-function tests for the Audit Packs v3 view helpers. RED-first per the
 * plan's tdd="true" contract.
 */
import { describe, it, expect } from "vitest";
import {
  AUDIT_UPLOAD_LIMIT_BYTES,
  describePackFile,
  formatBytes,
  sortFilesChangedFirst,
  classifyUploadError,
} from "./audit-pack-view";

describe("AUDIT_UPLOAD_LIMIT_BYTES", () => {
  it("is 200 MB in bytes", () => {
    expect(AUDIT_UPLOAD_LIMIT_BYTES).toBe(200 * 1024 * 1024);
  });
});

describe("describePackFile", () => {
  it("splits a nested path into dir/base and describes a known metrics file", () => {
    expect(describePackFile("metrics/scorecard.json")).toEqual({
      dir: "metrics/",
      base: "scorecard.json",
      what: "Metric results and verdict",
    });
  });

  it("describes a known root-level file with an empty dir", () => {
    expect(describePackFile("run_manifest.json")).toEqual({
      dir: "",
      base: "run_manifest.json",
      what: "Run ID, timing, versions, declared metadata",
    });
  });

  it("falls back to 'Pack file' for an unknown file", () => {
    expect(describePackFile("notes/x.txt")).toEqual({
      dir: "notes/",
      base: "x.txt",
      what: "Pack file",
    });
  });

  it("describes every reference file name from the NEW/OLD lists", () => {
    expect(describePackFile("ai-summary.json").what).toBe("AI analysis text");
    expect(describePackFile("metrics/chart_fleet_p720.json").what).toBe("Fleet power chart data");
    expect(describePackFile("metrics/chart_pervcn_p3000.json").what).toBe("Per-VCN power chart data");
    expect(describePackFile("resolved_scenario.json").what).toBe(
      "Scenario with every default filled in",
    );
    expect(describePackFile("scenario.yaml").what).toBe("Scenario as written");
    expect(describePackFile("telemetry/events.jsonl").what).toBe("Every OCPP message and sample");
    expect(describePackFile("metrics/runtime_metrics.json").what).toBe("Bench process metrics");
  });
});

describe("formatBytes", () => {
  it("renders exactly 1 KB with no decimal", () => {
    expect(formatBytes(1024)).toBe("1 KB");
  });

  it("renders a multi-MB size with one decimal", () => {
    expect(formatBytes(16_986_931)).toBe("16.2 MB");
  });

  it("renders zero bytes as 0 KB", () => {
    expect(formatBytes(0)).toBe("0 KB");
  });

  it("drops a trailing .0 for a whole-MB value", () => {
    expect(formatBytes(246 * 1024 * 1024)).toBe("246 MB");
  });
});

describe("sortFilesChangedFirst", () => {
  it("keeps relative order within the changed and matching groups", () => {
    const files = [
      { path: "a", match: true },
      { path: "b", match: false },
      { path: "c", match: true },
      { path: "d", match: false },
    ];
    expect(sortFilesChangedFirst(files).map((f) => f.path)).toEqual(["b", "d", "a", "c"]);
  });

  it("is a no-op when nothing changed", () => {
    const files = [{ path: "a", match: true }, { path: "b", match: true }];
    expect(sortFilesChangedFirst(files).map((f) => f.path)).toEqual(["a", "b"]);
  });
});

describe("classifyUploadError", () => {
  it("flags a non-.zip file by name", () => {
    expect(classifyUploadError({ name: "a.txt" })).toEqual({
      title: "That file isn't a .zip",
      body: "Audit packs are .zip files. Download one from a run's Run detail page.",
    });
  });

  it("flags an oversize file by size, formatting the size in the title", () => {
    expect(classifyUploadError({ size: 246 * 1024 * 1024 })).toEqual({
      title: "File is too large (246 MB)",
      body: "Audit packs can be up to 200 MB.",
    });
  });

  it("maps the server's NOT_AUDIT_PACK code to its own copy", () => {
    expect(classifyUploadError({ code: "NOT_AUDIT_PACK" })).toEqual({
      title: "This zip isn't an audit pack",
      body: "It has no checksums.txt, so there's nothing to check the files against.",
    });
  });

  it("maps the server's FILE_TOO_LARGE code to the same copy as the client-side size check", () => {
    const byCode = classifyUploadError({ code: "FILE_TOO_LARGE", size: 246 * 1024 * 1024 });
    const bySize = classifyUploadError({ size: 246 * 1024 * 1024 });
    expect(byCode).toEqual(bySize);
  });

  it("maps the server's INVALID_FILE_TYPE code to the same copy as the client-side name check", () => {
    const byCode = classifyUploadError({ code: "INVALID_FILE_TYPE", name: "a.txt" });
    const byName = classifyUploadError({ name: "a.txt" });
    expect(byCode).toEqual(byName);
  });

  it("falls back to a generic message with the server's own text for an unrecognized code", () => {
    expect(classifyUploadError({ code: "INTERNAL_ERROR", message: "boom" })).toEqual({
      title: "This zip can't be checked",
      body: "boom",
    });
  });
});
