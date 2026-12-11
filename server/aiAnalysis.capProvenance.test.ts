// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F138 — ai-summary.json must state whether the cap it reports was actually dispatched, and
 * the LLM prompt built from it must not certify compliance against a cap that was not.
 *
 * These drive the real computeAiSummary() over a real telemetry file and then the real
 * buildSystemPrompt() over its output — the summary object is never hand-built, because the
 * thing under test is exactly the mapping from (schedule present?, injection outcome) to
 * `verified`, and to the wording that depends on it.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { computeAiSummary, buildSystemPrompt } from "./aiAnalysis.js";
import type { ScenarioTimeline } from "./aiAnalysis.js";

let dir: string;
let telemetryPath: string;

/** Fleet peaks at 30 kW, which is over the 25 kW step and under the 100 kW step. */
const EVENTS = [
  { event_type: "runtime.run_started", ts: { logical_s: 0 }, payload: {} },
  { event_type: "vcn.state_transition", vcn_id: "v1", ts: { logical_s: 1 }, payload: { from_state: "idle", to_state: "enrolled" } },
  { event_type: "vcn.state_transition", vcn_id: "v1", ts: { logical_s: 2 }, payload: { from_state: "enrolled", to_state: "active" } },
  { event_type: "model.power_output", vcn_id: "v1", ts: { logical_s: 10 }, payload: { power_kw: 30 } },
  { event_type: "model.power_output", vcn_id: "v1", ts: { logical_s: 70 }, payload: { power_kw: 20 } },
  { event_type: "runtime.run_completed", ts: { logical_s: 120 }, payload: {} },
];

const SCHEDULE = [{ offset_s: 0, kw: 25 }, { offset_s: 60, kw: 100 }];

function timelineWith(schedule: Array<{ offset_s: number; kw: number }> | null): ScenarioTimeline {
  return {
    enroll_window_s: null,
    start_window_s: null,
    stop_window_s: null,
    vcn_count: 1,
    peak_uncurtailed_kw: null,
    oversubscription: null,
    meter_values_interval_s: null,
    site_limit_schedule: schedule,
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "f138-"));
  telemetryPath = join(dir, "events.jsonl");
  writeFileSync(telemetryPath, EVENTS.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("F138: cap_provenance", () => {
  it("marks the cap verified only when a schedule was pushed AND the sidecar acknowledged it", async () => {
    const s = await computeAiSummary("run-a", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: 25,
      timeline: timelineWith(SCHEDULE),
      site_limit_injection_status: "applied",
    });
    expect(s.cap_provenance).toEqual({ source: "site_limit_schedule", injection: "applied", verified: true });
    // Verified cap ⇒ the prompt reads exactly as it did before F138.
    const prompt = buildSystemPrompt(s);
    expect(prompt).not.toContain("UNVERIFIED CAP");
    expect(prompt).toContain("✓ cap");
    // Guard against vacuous negatives elsewhere in this file: prove the verified prompt really
    // does emit the "(compliant)" verdict and the unqualified "cap 100 kW" label, so the
    // `not.toMatch(/\(compliant\)/)` / "requested cap" assertions below are meaningful.
    expect(prompt).toMatch(/\(compliant\)/);
    expect(prompt).toContain("| cap 100 kW |");
    expect(prompt).not.toContain("requested cap");
  });

  it("refuses to verify — and warns the model — when injection failed", async () => {
    const s = await computeAiSummary("run-b", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: 25,
      timeline: timelineWith(SCHEDULE),
      site_limit_injection_status: "failed",
    });
    expect(s.cap_provenance.verified).toBe(false);
    expect(s.cap_provenance.injection).toBe("failed");

    const prompt = buildSystemPrompt(s);
    expect(prompt).toContain("UNVERIFIED CAP");
    expect(prompt).toContain("FAILED to reach the dispatch service");
    // No compliance tick anywhere, and no bare "compliant" verdict in the window table.
    expect(prompt).not.toContain("✓ cap");
    expect(prompt).toContain("compliance NOT established");
    // The cap numbers are still reported — they are just relabelled as requested.
    expect(s.cap_kw).toBe(25);
    expect(prompt).toContain("requested");
  });

  it("treats a missing injection record as unknown, never as applied (pre-F138 runs)", async () => {
    const s = await computeAiSummary("run-c", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: 25,
      timeline: timelineWith(SCHEDULE),
      // site_limit_injection_status deliberately omitted
    });
    expect(s.cap_provenance.injection).toBe("unknown");
    expect(s.cap_provenance.verified).toBe(false);
    expect(buildSystemPrompt(s)).toContain("not recorded whether this cap was ever dispatched to the CSMS");
  });

  it("never verifies a scenario-declared cap — nothing dispatches it", async () => {
    const s = await computeAiSummary("run-d", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: 25,
      timeline: timelineWith(null),
      // Even an "applied" record must not launder a cap that came from the scenario text.
      site_limit_injection_status: "applied",
    });
    expect(s.cap_provenance).toEqual({ source: "scenario_declared", injection: "applied", verified: false });
    expect(buildSystemPrompt(s)).toContain("Nothing dispatches it to the CSMS");
  });

  it("reports source none and adds no caveat when the run had no cap at all", async () => {
    const s = await computeAiSummary("run-e", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: null,
      timeline: timelineWith(null),
      site_limit_injection_status: "not_attempted",
    });
    expect(s.cap_provenance).toEqual({ source: "none", injection: "not_attempted", verified: false });
    expect(buildSystemPrompt(s)).not.toContain("UNVERIFIED CAP");
  });

  it("keeps window_violations but strips the compliance verdict when unverified", async () => {
    const s = await computeAiSummary("run-f", telemetryPath, undefined, {
      name: "n", description: null, cap_kw: 25,
      timeline: timelineWith(SCHEDULE),
      site_limit_injection_status: "failed",
    });
    expect(s.window_violations).toHaveLength(2);
    // Second window (100 kW cap) is not exceeded — pre-F138 this row read "compliant".
    const prompt = buildSystemPrompt(s);
    expect(prompt).toContain("requested cap 100 kW");
    expect(prompt).not.toMatch(/\(compliant\)/);
  });
});
