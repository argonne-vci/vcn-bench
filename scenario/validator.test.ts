// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Regression tests for scenario/validator.js generator guards.
 *
 * Added in v1.6 (Phase 38, TMPL-10). The guards were bare truthiness checks
 * (`!generator.enroll_window_ms`), so a legitimate `0` read as absent and the
 * scenario was rejected. That is not a hypothetical:
 * `enroll_window_ms: 0` is exactly the value required for `--concurrency` to do
 * anything, because a staggered enrollment window dispatches VCNs sequentially and
 * the adapter's semaphore never sees more than one handshake in flight. Two
 * shipped 1000-VCN demo scenarios — including the DEMO-01 artifact of record —
 * failed validation for setting it correctly.
 */
import { describe, it, expect } from "vitest";
// @ts-expect-error - JS module without .d.ts
import { validateScenario } from "./validator.js";

function scenarioWith(generator: Record<string, unknown>) {
  return {
    name: "guard probe",
    version: "1.0",
    vcn_cohort: { count: 1 },
    generators: [generator],
  };
}

function errorsFor(generator: Record<string, unknown>): string[] {
  return validateScenario(scenarioWith(generator)).errors as string[];
}

describe("validator generator guards accept falsy-but-valid values", () => {
  it("accepts staggered_enroll_all with enroll_window_ms: 0", () => {
    const errors = errorsFor({ type: "staggered_enroll_all", enroll_window_ms: 0 });
    expect(errors).toEqual([]);
  });

  it("accepts staggered_enroll_then_session with enroll_window_ms: 0", () => {
    const errors = errorsFor({
      type: "staggered_enroll_then_session",
      enroll_window_ms: 0,
      session_duration_ms: 60_000,
    });
    expect(errors).toEqual([]);
  });

  it("accepts staggered_control_sessions with zero-valued windows", () => {
    const errors = errorsFor({
      type: "staggered_control_sessions",
      start_window_ms: 0,
      stop_window_ms: 0,
    });
    expect(errors).toEqual([]);
  });

  it("still accepts the array form of a window", () => {
    const errors = errorsFor({ type: "staggered_enroll_all", enroll_window_ms: [0, 30_000] });
    expect(errors).toEqual([]);
  });
});

describe("validator generator guards still reject genuinely missing values", () => {
  it("rejects staggered_enroll_all with neither window nor offsets", () => {
    const errors = errorsFor({ type: "staggered_enroll_all" });
    expect(errors.join(" ")).toMatch(/requires enroll_offsets_ms or enroll_window_ms/);
  });

  it("treats an explicit null as absent", () => {
    const errors = errorsFor({ type: "staggered_enroll_all", enroll_window_ms: null });
    expect(errors.join(" ")).toMatch(/requires enroll_offsets_ms or enroll_window_ms/);
  });

  it("treats an empty offsets array as absent — it supplies no offsets", () => {
    const errors = errorsFor({ type: "staggered_enroll_all", enroll_offsets_ms: [] });
    expect(errors.join(" ")).toMatch(/requires enroll_offsets_ms or enroll_window_ms/);
  });

  it("rejects staggered_control_sessions missing its stop window entirely", () => {
    const errors = errorsFor({ type: "staggered_control_sessions", start_window_ms: 0 });
    expect(errors.join(" ")).toMatch(/requires stop_offsets_ms or stop_window_ms/);
    expect(errors.join(" ")).not.toMatch(/requires start_offsets_ms/);
  });

  it("rejects staggered_enroll_then_session missing session_duration_ms", () => {
    const errors = errorsFor({ type: "staggered_enroll_then_session", enroll_window_ms: 0 });
    expect(errors.join(" ")).toMatch(/requires session_duration_ms/);
  });
});

describe("validator accepts the shipped demo scenarios that previously failed", () => {
  it("accepts a 1000-VCN aggressive-curtailment shape with enroll_window_ms: 0", () => {
    const { valid, errors } = validateScenario({
      name: "aggressive_curtailment_1000vcn",
      version: "1.0.0",
      vcn_cohort: { count: 1000 },
      generators: [
        { type: "staggered_enroll_all", enroll_window_ms: 0 },
        {
          type: "staggered_control_sessions",
          target: "all",
          start_window_ms: [60_000, 660_000],
          stop_window_ms: [660_000, 1_260_000],
        },
        { type: "program_unenroll_all", at_ms: 1_320_000 },
      ],
    });
    expect(errors).toEqual([]);
    expect(valid).toBe(true);
  });
});
