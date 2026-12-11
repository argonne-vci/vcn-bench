// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F093 — `compliance_pct` was `totalSetpoints > 0 ? 100 : 0`. A field named
 * "compliance" that never measured compliance, rendered as a green
 * "Compliance rate 100%" tile on every run that had any setpoint, and written
 * into the `ai-summary.json` evidence artifact.
 *
 * These drive the real computeAiSummary() over real telemetry files. The point
 * is that the number now MOVES with the data — a fixture where a VCN ignores
 * its setpoint must not report 100.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { computeAiSummary } from "./aiAnalysis.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vcn-bench-f093-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Ev = Record<string, unknown>;

/** Write events to a fresh telemetry file and return its path. */
function fixture(name: string, events: Ev[]): string {
  const p = join(dir, `${name}.jsonl`);
  writeFileSync(p, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

/** Bring `vcnId` up to `powerKw` and leave it there. */
function bringUp(vcnId: string, powerKw: number, atS: number): Ev[] {
  return [
    { event_type: "vcn.state_transition", vcn_id: vcnId, ts: { logical_s: atS }, payload: { from_state: "idle", to_state: "enrolled" } },
    { event_type: "vcn.state_transition", vcn_id: vcnId, ts: { logical_s: atS }, payload: { from_state: "enrolled", to_state: "active" } },
    { event_type: "model.power_output", vcn_id: vcnId, ts: { logical_s: atS + 1 }, payload: { power_kw: powerKw } },
  ];
}

function setpoint(vcnId: string, kw: number, atS: number): Ev {
  return { event_type: "control.setpoint_received", vcn_id: vcnId, ts: { logical_s: atS }, payload: { setpoint_kw: kw } };
}

function power(vcnId: string, kw: number, atS: number): Ev {
  return { event_type: "model.power_output", vcn_id: vcnId, ts: { logical_s: atS }, payload: { power_kw: kw } };
}

const START: Ev = { event_type: "runtime.run_started", ts: { logical_s: 0 }, payload: {} };
const END = (s: number): Ev => ({ event_type: "runtime.run_completed", ts: { logical_s: s }, payload: {} });

describe("F093 — compliance_pct measures something", () => {
  it("is 100 when every curtailment demand is met", async () => {
    const p = fixture("all-met", [
      START,
      ...bringUp("v1", 10, 1),
      ...bringUp("v2", 10, 1),
      setpoint("v1", 5, 10),
      setpoint("v2", 5, 10),
      power("v1", 5, 20),
      power("v2", 5, 20),
      END(60),
    ]);
    const s = await computeAiSummary("run-all-met", p);
    expect(s.compliance_pct).toBe(100);
  });

  it("is 50 when one of two VCNs ignores its setpoint", async () => {
    // The old hardcoded version reported 100 here — a green tile over a fleet
    // that was half out of compliance.
    const p = fixture("half-met", [
      START,
      ...bringUp("v1", 10, 1),
      ...bringUp("v2", 10, 1),
      setpoint("v1", 5, 10),
      setpoint("v2", 5, 10),
      power("v1", 5, 20),   // complies
      power("v2", 10, 20),  // ignores it, stays at 10 kW
      END(60),
    ]);
    const s = await computeAiSummary("run-half-met", p);
    expect(s.compliance_pct).toBe(50);
  });

  it("is 0 when nothing complies", async () => {
    const p = fixture("none-met", [
      START,
      ...bringUp("v1", 10, 1),
      setpoint("v1", 5, 10),
      power("v1", 10, 20),
      END(60),
    ]);
    const s = await computeAiSummary("run-none-met", p);
    expect(s.compliance_pct).toBe(0);
  });

  it("is null — not 0, not 100 — when no setpoint demanded a reduction", async () => {
    // A setpoint ABOVE current power asks for nothing, so there is no
    // compliance to measure. The old code returned 100 here (setpoints > 0).
    const p = fixture("nothing-to-do", [
      START,
      ...bringUp("v1", 5, 1),
      setpoint("v1", 50, 10),
      END(60),
    ]);
    const s = await computeAiSummary("run-nothing", p);
    expect(s.compliance_pct).toBeNull();
  });

  it("is null on a run with no setpoints at all", async () => {
    // The old code returned 0 here, which reads as total failure rather than
    // "not applicable".
    const p = fixture("no-setpoints", [START, ...bringUp("v1", 10, 1), END(60)]);
    const s = await computeAiSummary("run-no-sp", p);
    expect(s.compliance_pct).toBeNull();
  });

  it("counts a slow responder as compliant even though the lag percentiles drop it", async () => {
    // responseLags keeps only lags < 120 s. Compliance must not inherit that
    // window, or a slow-but-successful fleet silently vanishes from both the
    // numerator and the denominator.
    const p = fixture("slow", [
      START,
      ...bringUp("v1", 10, 1),
      setpoint("v1", 5, 10),
      power("v1", 5, 200), // 190 s later — complied, but outside the lag window
      END(300),
    ]);
    const s = await computeAiSummary("run-slow", p);
    expect(s.compliance_pct).toBe(100);
    expect(s.response_lag_median_s).toBeNull(); // dropped from the percentiles
  });

  it("does not blame a VCN whose session ended while a demand was pending", async () => {
    // The run stopped; the EV did not refuse. v2 leaves active before it can
    // comply and must land in neither bucket, leaving v1's success at 100.
    const p = fixture("session-ended", [
      START,
      ...bringUp("v1", 10, 1),
      ...bringUp("v2", 10, 1),
      setpoint("v1", 5, 10),
      setpoint("v2", 5, 10),
      power("v1", 5, 20),
      { event_type: "vcn.state_transition", vcn_id: "v2", ts: { logical_s: 25 }, payload: { from_state: "active", to_state: "idle" } },
      END(60),
    ]);
    const s = await computeAiSummary("run-ended", p);
    expect(s.compliance_pct).toBe(100);
  });
});
