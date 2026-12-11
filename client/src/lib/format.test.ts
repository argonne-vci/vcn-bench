// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * format.test.ts — Phase 47 Plan 02 Task 1.
 *
 * Pins the v3 wording contract from DESIGN.md's Writing section: durations
 * read "45 s" / "3 min 39 s" / "8 h 00 min", never "45s", "3:39" or "8:00 h".
 * Also pins the em-dash MISSING_DASH constant that formatScore/MissingValue
 * both now use for "no value" instead of a bare hyphen.
 */
import { describe, it, expect } from "vitest";
import { formatCount, formatDuration, formatScore, MISSING_DASH } from "./format";

// Phase 49 QA mop-up — checklist-live-run-detail.md L37: "1000" must read
// "1,000" at fleet scale, found via a live 1000-VCN run where StateLegend and
// FleetSummaryPanel (fleet-view.tsx) rendered the bare integer.
describe("formatCount", () => {
  it("adds no separator under 1000", () => {
    expect(formatCount(240)).toBe("240");
  });

  it("adds a thousands separator at 1000+", () => {
    expect(formatCount(1000)).toBe("1,000");
  });

  it("handles 0", () => {
    expect(formatCount(0)).toBe("0");
  });
});

describe("MISSING_DASH", () => {
  it("is the em dash character", () => {
    expect(MISSING_DASH).toBe("—");
  });
});

describe("formatScore", () => {
  it("renders null as the em dash", () => {
    expect(formatScore(null)).toBe(MISSING_DASH);
  });

  it("renders a 0..1 score as a percentage", () => {
    expect(formatScore(0.123)).toBe("12.3%");
  });
});

describe("formatDuration", () => {
  it("renders 0 seconds as '0 s'", () => {
    expect(formatDuration(0)).toBe("0 s");
  });

  it("renders a sub-minute duration as floored whole seconds", () => {
    expect(formatDuration(45.7)).toBe("45 s");
  });

  it("renders exactly one minute as '1 min 00 s'", () => {
    expect(formatDuration(60)).toBe("1 min 00 s");
  });

  it("renders minutes + seconds with zero-padded seconds", () => {
    expect(formatDuration(219)).toBe("3 min 39 s");
  });

  it("floors fractional seconds so 119.7 cannot read '1 min 60 s'", () => {
    expect(formatDuration(119.7)).toBe("1 min 59 s");
  });

  it("renders the last second before an hour boundary correctly", () => {
    expect(formatDuration(3599)).toBe("59 min 59 s");
  });

  it("renders exactly one hour as '1 h 00 min'", () => {
    expect(formatDuration(3600)).toBe("1 h 00 min");
  });

  it("renders hours + minutes, dropping seconds, with zero-padded minutes", () => {
    expect(formatDuration(3661)).toBe("1 h 01 min");
  });

  it("renders a multi-hour duration", () => {
    expect(formatDuration(28800)).toBe("8 h 00 min");
  });

  it("clamps negative durations to 0 s", () => {
    expect(formatDuration(-5)).toBe("0 s");
  });

  it("renders null as the em dash", () => {
    expect(formatDuration(null)).toBe(MISSING_DASH);
  });
});
