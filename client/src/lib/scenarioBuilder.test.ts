// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BuilderState,
  ScenarioBlock,
  addBlock,
  removeBlock,
  moveBlock,
  resizeBlock,
  updateBlock,
  builderStateToYaml,
  yamlToBuilderState,
  computeSmartSpans,
} from "./scenarioBuilder.js";
import { SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID } from "./siteLimitConstants.js";
import { validateBuilderState } from "./scenarioValidation.js";
// @ts-expect-error — JS module without type declarations (F094)
import { validateScenario } from "../../../scenario/validator.js";
import { parse as yamlParse } from "yaml";
// Plan 15-11: import seed templates as DATA-ONLY (only yamlContent fields are
// used; seedTemplates is never called from this test). The relative path
// crosses the client → server tree to source the YAML strings under test.
import { TEMPLATES } from "../../../server/seed-templates.js";

// Mock globalThis.crypto.randomUUID for deterministic IDs
let uuidCounter = 0;
beforeEach(() => {
  uuidCounter = 0;
  vi.stubGlobal("crypto", {
    randomUUID: () => `mock-uuid-${String(++uuidCounter).padStart(4, "0")}`,
  });
});

function makeState(overrides: Partial<BuilderState> = {}): BuilderState {
  return {
    name: "Test Scenario",
    description: "Test",
    vcnCount: 3,
    blocks: [],
    startTime: 0,
    mode: "fleet",
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: 240,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
    ...overrides,
  };
}

function makeBlock(overrides: Partial<ScenarioBlock> = {}): Omit<ScenarioBlock, "id"> {
  return {
    action: "control.setpoint",
    target: "vcn_0",
    rowId: "vcn_0",
    span: { start: 0, end: 5000 },
    params: { kw: 10 },
    label: "Setpoint",
    ...overrides,
  };
}

// ─── addBlock ────────────────────────────────────────────────────────────────

describe("addBlock", () => {
  it("appends a block with a unique ID", () => {
    const state = makeState();
    const template = makeBlock();
    const next = addBlock(state, template);
    expect(next.blocks).toHaveLength(1);
    expect(next.blocks[0].id).toBe("mock-uuid-0001"); // first call returns 0001
  });

  it("returns new state (does not mutate original)", () => {
    const state = makeState();
    const next = addBlock(state, makeBlock());
    expect(state.blocks).toHaveLength(0);
    expect(next.blocks).toHaveLength(1);
  });

  it("grows vcnCount when the target is a new VCN past the current cohort", () => {
    // Matches TimelineToolbar's nextVcnId, which deliberately targets one past
    // the highest vcn_<N> in use — the fleet must grow to match, or the adapter
    // never instantiates the VCN this block targets.
    const state = makeState({ vcnCount: 3 });
    const next = addBlock(state, makeBlock({ target: "vcn_3", rowId: "vcn_3" }));
    expect(next.vcnCount).toBe(4);
  });

  it("does not shrink vcnCount for a target within the existing cohort", () => {
    const state = makeState({ vcnCount: 3 });
    const next = addBlock(state, makeBlock({ target: "vcn_1", rowId: "vcn_1" }));
    expect(next.vcnCount).toBe(3);
  });

  it("leaves vcnCount unchanged for a non-VCN target", () => {
    const state = makeState({ vcnCount: 3 });
    const next = addBlock(state, makeBlock({ target: "all", rowId: "all" }));
    expect(next.vcnCount).toBe(3);
  });
});

// ─── removeBlock ─────────────────────────────────────────────────────────────

describe("removeBlock", () => {
  it("removes the block with the given ID", () => {
    const state = makeState({
      blocks: [
        { id: "a", action: "control.setpoint", target: "all", rowId: "all", span: { start: 0, end: 5000 }, params: {}, label: "A" },
        { id: "b", action: "control.setpoint", target: "all", rowId: "all", span: { start: 0, end: 5000 }, params: {}, label: "B" },
      ],
    });
    const next = removeBlock(state, "a");
    expect(next.blocks).toHaveLength(1);
    expect(next.blocks[0].id).toBe("b");
  });

  it("returns same state if ID not found", () => {
    const state = makeState();
    const next = removeBlock(state, "non-existent");
    expect(next.blocks).toHaveLength(0);
  });
});

// ─── moveBlock ────────────────────────────────────────────────────────────────

describe("moveBlock", () => {
  it("updates span start and end preserving duration", () => {
    const state = makeState({
      blocks: [
        { id: "x", action: "control.setpoint", target: "all", rowId: "all", span: { start: 1000, end: 6000 }, params: {}, label: "X" },
      ],
    });
    // duration = 5000, move to start=3000 → end=8000
    const next = moveBlock(state, "x", 3000);
    expect(next.blocks[0].span.start).toBe(3000);
    expect(next.blocks[0].span.end).toBe(8000);
  });
});

// ─── resizeBlock ──────────────────────────────────────────────────────────────

describe("resizeBlock", () => {
  it("updates block span end", () => {
    const state = makeState({
      blocks: [
        { id: "x", action: "control.setpoint", target: "all", rowId: "all", span: { start: 1000, end: 6000 }, params: {}, label: "X" },
      ],
    });
    const next = resizeBlock(state, "x", { start: 1000, end: 9000 });
    expect(next.blocks[0].span.end).toBe(9000);
    expect(next.blocks[0].span.start).toBe(1000);
  });

  it("supports left-resize (updating start)", () => {
    const state = makeState({
      blocks: [
        { id: "x", action: "control.setpoint", target: "all", rowId: "all", span: { start: 1000, end: 6000 }, params: {}, label: "X" },
      ],
    });
    const next = resizeBlock(state, "x", { start: 500, end: 6000 });
    expect(next.blocks[0].span.start).toBe(500);
    expect(next.blocks[0].span.end).toBe(6000);
  });
});

// ─── updateBlock ─────────────────────────────────────────────────────────────

describe("updateBlock", () => {
  it("merges partial params into block", () => {
    const state = makeState({
      blocks: [
        { id: "x", action: "control.setpoint", target: "all", rowId: "all", span: { start: 0, end: 5000 }, params: { kw: 10, extra: "foo" }, label: "X" },
      ],
    });
    const next = updateBlock(state, "x", { kw: 20 });
    expect(next.blocks[0].params.kw).toBe(20);
    expect(next.blocks[0].params.extra).toBe("foo");
  });
});

// ─── builderStateToYaml ───────────────────────────────────────────────────────

describe("builderStateToYaml", () => {
  it("serializes empty state to valid YAML with name/version/vcn_cohort", () => {
    const state = makeState({ name: "My Scenario", vcnCount: 5 });
    const yaml = builderStateToYaml(state);
    expect(yaml).toContain("name: My Scenario");
    expect(yaml).toContain("vcn_cohort");
    expect(yaml).toContain("count: 5");
    expect(yaml).toContain("timeline:");
  });

  it("sorts blocks by span.start in output", () => {
    const state = makeState({
      blocks: [
        { id: "b", action: "control.setpoint", target: "all", rowId: "all", span: { start: 10000, end: 15000 }, params: { kw: 20 }, label: "B" },
        { id: "a", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 5000 }, params: {}, label: "A" },
      ],
    });
    const yaml = builderStateToYaml(state);
    const startIdx = yaml.indexOf("control.session.start");
    const setpointIdx = yaml.indexOf("control.setpoint");
    expect(startIdx).toBeLessThan(setpointIdx);
  });

  it("maps span.start to offset_ms (canonical scenario YAML key)", () => {
    const state = makeState({
      blocks: [
        { id: "a", action: "control.setpoint", target: "all", rowId: "all", span: { start: 30000, end: 35000 }, params: { kw: 15 }, label: "A" },
      ],
    });
    const yaml = builderStateToYaml(state);
    expect(yaml).toContain("offset_ms: 30000");
    // Validator requires canonical "control.*" action names, not bare "setpoint".
    expect(yaml).toContain("action: control.setpoint");
  });
});

// ─── yamlToBuilderState ───────────────────────────────────────────────────────

const SIMPLE_YAML = `
name: Simple Test
version: "1.0"
vcn_cohort:
  count: 2
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
    params:
      session_id: sess_001
  - offset_ms: 5000
    action: control.setpoint
    target: vcn_0
    params:
      kw: 22
  - offset_ms: 60000
    action: control.session.stop
    target: vcn_0
`;

describe("yamlToBuilderState", () => {
  it("parses a simple YAML with 3 events into 3 blocks", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    expect(state.blocks).toHaveLength(3);
  });

  it("maps action types correctly", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    const actions = state.blocks.map((b) => b.action);
    expect(actions).toContain("control.session.start");
    expect(actions).toContain("control.setpoint");
    expect(actions).toContain("control.session.stop");
  });

  it("maps offset_ms to span.start", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    const setpointBlock = state.blocks.find((b) => b.action === "control.setpoint");
    expect(setpointBlock?.span.start).toBe(5000);
  });

  it("assigns rowId from target", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    for (const block of state.blocks) {
      expect(block.rowId).toBe("vcn_0");
    }
  });

  it("sets vcnCount from vcn_cohort.count", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    expect(state.vcnCount).toBe(2);
  });

  it("sets name from YAML name field", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    expect(state.name).toBe("Simple Test");
  });

  it("throws on a bare scalar (plain text imported as .yaml)", () => {
    expect(() => yamlToBuilderState("This is a plain text file, not a scenario or CSV.")).toThrow();
  });

  it("throws on a top-level YAML list", () => {
    expect(() => yamlToBuilderState("- a\n- b\n- c")).toThrow();
  });
});

const GENERATOR_YAML = `
name: Generator Test
vcn_cohort:
  count: 2
  config: {}
generators:
  - type: staggered_control_sessions
    target: all
    start_offsets_ms: [0, 1000]
    stop_offsets_ms: [30000, 31000]
`;

// Generator expansion requires Node fs (ev_models.js) and is now server-side only.
// The client-side yamlToBuilderState passes generators through as-is (no expansion).
describe("yamlToBuilderState with generators", () => {
  it("returns empty blocks when YAML has only generators (no timeline)", () => {
    const state = yamlToBuilderState(GENERATOR_YAML);
    // Client-side does not expand generators — no timeline means no blocks
    expect(state.blocks).toEqual([]);
    expect(state.name).toBe("Generator Test");
    expect(state.vcnCount).toBe(2);
  });
});

describe("round-trip", () => {
  it("import then export produces equivalent timeline (same actions + offsets)", () => {
    const state = yamlToBuilderState(SIMPLE_YAML);
    const exported = builderStateToYaml(state);
    const reimported = yamlToBuilderState(exported);
    expect(reimported.blocks.map((b) => b.action)).toEqual(state.blocks.map((b) => b.action));
    expect(reimported.blocks.map((b) => b.span.start)).toEqual(state.blocks.map((b) => b.span.start));
  });

  it("UAT #35 happy-path: name, desc, vcnCount, and all block types/params/offsets round-trip", () => {
    // Simulate the UAT script: blank → set metadata → add session + setpoint + enroll → save → reload
    let state = makeState({
      name: "UAT-35-roundtrip",
      description: "round trip test",
      vcnCount: 2,
      blocks: [],
    });

    // Add paired Session blocks (matches "+ Session" toolbar button)
    state = addBlock(state, {
      action: "control.session.start",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 0, end: 2000 },
      params: {},
      label: "Session Start",
    });
    state = addBlock(state, {
      action: "control.session.stop",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 60000, end: 62000 },
      params: {},
      label: "Session Stop",
    });

    // Add a Setpoint block at 25 kW between the session bookends
    state = addBlock(state, {
      action: "control.setpoint",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 10000, end: 30000 },
      params: { kw: 25 },
      label: "Setpoint 25kW",
    });

    // Add paired Enroll blocks
    state = addBlock(state, {
      action: "program.enroll",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 5000, end: 7000 },
      params: {},
      label: "Enroll",
    });
    state = addBlock(state, {
      action: "program.unenroll",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 55000, end: 57000 },
      params: {},
      label: "Unenroll",
    });

    // Export to YAML (Save) → re-import (Edit page load)
    const yaml = builderStateToYaml(state);
    const reloaded = yamlToBuilderState(yaml);

    // Header metadata
    expect(reloaded.name).toBe("UAT-35-roundtrip");
    expect(reloaded.description).toBe("round trip test");
    expect(reloaded.vcnCount).toBe(2);

    // All 5 blocks present and ordered by offset
    expect(reloaded.blocks).toHaveLength(5);
    const byOffset = [...reloaded.blocks].sort((a, b) => a.span.start - b.span.start);
    expect(byOffset.map((b) => b.action)).toEqual([
      "control.session.start", // 0
      "program.enroll",         // 5000
      "control.setpoint",       // 10000
      "program.unenroll",       // 55000
      "control.session.stop",   // 60000
    ]);

    // Setpoint preserves 25 kW (and round-trips through setpoint_kw alias)
    const setpoint = byOffset.find((b) => b.action === "control.setpoint")!;
    expect(setpoint.params.kw).toBe(25);
    expect(setpoint.span.start).toBe(10000);

    // Targets preserved
    for (const b of reloaded.blocks) {
      expect(b.target).toBe("vcn_0");
    }
  });

  it("second-save edit: adding a block then re-roundtripping preserves prior blocks", () => {
    let state = yamlToBuilderState(SIMPLE_YAML);
    const initialCount = state.blocks.length;

    state = addBlock(state, {
      action: "control.setpoint",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 45000, end: 50000 },
      params: { kw: 17 },
      label: "Setpoint 17kW",
    });
    const yaml = builderStateToYaml(state);
    const reloaded = yamlToBuilderState(yaml);

    expect(reloaded.blocks).toHaveLength(initialCount + 1);
    const added = reloaded.blocks.find((b) => b.span.start === 45000)!;
    expect(added.action).toBe("control.setpoint");
    expect(added.params.kw).toBe(17);
  });

  it("preserves user-resized setpoint end time through save/reload", () => {
    // A setpoint whose end was dragged shorter than the gap to the next event
    // must survive round-trip — otherwise computeSmartSpans would silently
    // recompute the end as next.start and erase the user's resize.
    const state: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "resize-roundtrip",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "s",
          action: "control.session.start",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 2000 },
          params: {},
          label: "Session Start",
        },
        {
          id: "a",
          action: "control.setpoint",
          target: "all",
          rowId: "all",
          // User dragged the end from the default-extended ~28000 down to 8000
          span: { start: 3000, end: 8000 },
          params: { kw: 10 },
          label: "Setpoint 10kW",
        },
        {
          id: "b",
          action: "control.setpoint",
          target: "all",
          rowId: "all",
          span: { start: 30000, end: 45000 },
          params: { kw: 20 },
          label: "Setpoint 20kW",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };
    const yaml = builderStateToYaml(state);
    expect(yaml).toContain("duration_ms: 5000");
    const reloaded = yamlToBuilderState(yaml);
    const a = reloaded.blocks.find((b) => b.params.kw === 10)!;
    expect(a.span.start).toBe(3000);
    expect(a.span.end).toBe(8000); // <- NOT 30000 (the next event's start)
  });
});

// ─── computeSmartSpans (blockKind discriminator — FLEET-03 gate) ─────────────

describe("computeSmartSpans blockKind discriminator", () => {
  const MARKER_WIDTH_MS = 2000;

  it("Test 1: tags session.start/stop without explicit duration as 'marker' and clamps to MARKER_WIDTH_MS", () => {
    const sessionStart: ScenarioBlock = {
      id: "s1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0",
      span: { start: 0, end: 50000 }, params: {}, label: "Session Start",
    };
    const sessionStop: ScenarioBlock = {
      id: "s2", action: "control.session.stop", target: "vcn_0", rowId: "vcn_0",
      span: { start: 60000, end: 90000 }, params: {}, label: "Session Stop",
    };
    const result = computeSmartSpans([sessionStart, sessionStop]);
    expect(result[0].blockKind).toBe("marker");
    expect(result[0].span.end - result[0].span.start).toBe(MARKER_WIDTH_MS);
    expect(result[1].blockKind).toBe("marker");
    expect(result[1].span.end - result[1].span.start).toBe(MARKER_WIDTH_MS);
  });

  it("Test 2: tags lone setpoint as 'duration' and does NOT clamp to MARKER_WIDTH_MS", () => {
    const setpoint: ScenarioBlock & { _hasExplicitDuration?: boolean } = {
      id: "p1", action: "control.setpoint", target: "vcn_0", rowId: "vcn_0",
      span: { start: 0, end: 20000 }, params: { kw: 10 }, label: "Setpoint",
      _hasExplicitDuration: true,
    };
    const result = computeSmartSpans([setpoint]);
    expect(result[0].blockKind).toBe("duration");
    expect(result[0].span.end - result[0].span.start).toBe(20000);
  });

  it("Test 3: session.start with explicit duration_ms > MARKER_WIDTH_MS (fleet-mode signature) is tagged 'duration' and span preserved", () => {
    const fleetSession: ScenarioBlock & { _hasExplicitDuration?: boolean } = {
      id: "f1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0",
      span: { start: 0, end: 3_600_000 }, params: {}, label: "Session Start",
      _hasExplicitDuration: true,
    };
    const result = computeSmartSpans([fleetSession]);
    expect(result[0].blockKind).toBe("duration");
    expect(result[0].span.start).toBe(0);
    expect(result[0].span.end).toBe(3_600_000);
  });

  it("Test 4 (FLEET-03 round trip): 3-VCN fleet scenario preserves all six (start, end) values exactly through YAML serialization", () => {
    // vcn_0: 0 → 3_600_000ms (1h)
    // vcn_1: 600_000 → 4_200_000ms (1h, +10min staggered)
    // vcn_2: 1_200_000 → 5_400_000ms (70min, +20min staggered)
    const original: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "Fleet round-trip",
      description: "",
      vcnCount: 3,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "v0", action: "control.session.start", target: "vcn_0", rowId: "vcn_0",
          span: { start: 0, end: 3_600_000 }, params: { arrival_ms: 0, departure_ms: 3_600_000 },
          label: "Session Start",
        },
        {
          id: "v1", action: "control.session.start", target: "vcn_1", rowId: "vcn_1",
          span: { start: 600_000, end: 4_200_000 }, params: { arrival_ms: 600_000, departure_ms: 4_200_000 },
          label: "Session Start",
        },
        {
          id: "v2", action: "control.session.start", target: "vcn_2", rowId: "vcn_2",
          span: { start: 1_200_000, end: 5_400_000 }, params: { arrival_ms: 1_200_000, departure_ms: 5_400_000 },
          label: "Session Start",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };

    const yaml = builderStateToYaml(original);
    const reloaded = yamlToBuilderState(yaml);

    expect(reloaded.blocks).toHaveLength(3);
    const byTarget = new Map(reloaded.blocks.map((b) => [b.target, b]));

    const v0 = byTarget.get("vcn_0")!;
    expect(v0.span.start).toBe(0);
    expect(v0.span.end).toBe(3_600_000);
    expect(v0.blockKind).toBe("duration");

    const v1 = byTarget.get("vcn_1")!;
    expect(v1.span.start).toBe(600_000);
    expect(v1.span.end).toBe(4_200_000);
    expect(v1.blockKind).toBe("duration");

    const v2 = byTarget.get("vcn_2")!;
    expect(v2.span.start).toBe(1_200_000);
    expect(v2.span.end).toBe(5_400_000);
    expect(v2.blockKind).toBe("duration");
  });

  it("Test 5: bare session.start in YAML (no duration_ms) still clamps to MARKER_WIDTH_MS on import", () => {
    const bareYaml = `
name: Bare Session
version: "1.0"
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
`;
    const state = yamlToBuilderState(bareYaml);
    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0];
    expect(block.span.end - block.span.start).toBe(MARKER_WIDTH_MS);
    expect(block.blockKind).toBe("marker");
  });

  it("Test 6 (regression): CSMS Injection session.start targeting 'all' round-trips as marker, not row block", () => {
    // CSMS Injection scenarios add session.start with target='all'. Before this fix,
    // builderStateToYaml emitted duration_ms for all blocks, causing the block to be
    // promoted to blockKind='duration' on reload (appearing as a row in the timeline).
    const state: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "CSMS Injection Test",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "csms-injection",
      blocks: [
        {
          id: "s1",
          action: "control.session.start",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 30_000 },
          params: {},
          label: "Session Start",
          blockKind: "marker",
        },
        {
          id: "e1",
          action: "program.enroll",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 5_000 },
          params: {},
          label: "Enroll",
          blockKind: "marker",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };

    const yaml = builderStateToYaml(state);
    // Verify duration_ms is NOT emitted for marker blocks
    expect(yaml).not.toMatch(/duration_ms:/);

    const reloaded = yamlToBuilderState(yaml);
    expect(reloaded.blocks).toHaveLength(2);
    const sessionStart = reloaded.blocks.find((b) => b.action === "control.session.start")!;
    const enroll = reloaded.blocks.find((b) => b.action === "program.enroll")!;
    expect(sessionStart.blockKind).toBe("marker");
    expect(sessionStart.span.end - sessionStart.span.start).toBe(MARKER_WIDTH_MS);
    expect(enroll.blockKind).toBe("marker");
    expect(enroll.span.end - enroll.span.start).toBe(MARKER_WIDTH_MS);
  });

  it("Test 7 (regression): session.start target='all' with duration_ms in legacy YAML stays marker on import", () => {
    // Legacy YAML (saved before the fix) emitted duration_ms for marker blocks.
    // The import path must still classify target='all' session.start as a marker
    // even when duration_ms is present.
    const legacyYaml = `
name: Legacy CSMS Scenario
builder_mode: csms-injection
version: "1.0"
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    duration_ms: 30000
    action: control.session.start
    target: all
  - offset_ms: 0
    duration_ms: 5000
    action: program.enroll
    target: all
  - offset_ms: 5000
    duration_ms: 10000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 11
`;
    const state = yamlToBuilderState(legacyYaml);
    const sessionStart = state.blocks.find((b) => b.action === "control.session.start")!;
    const enroll = state.blocks.find((b) => b.action === "program.enroll")!;
    const setpoint = state.blocks.find((b) => b.action === "control.setpoint")!;
    expect(sessionStart.blockKind).toBe("marker");
    expect(sessionStart.span.end - sessionStart.span.start).toBe(MARKER_WIDTH_MS);
    expect(enroll.blockKind).toBe("marker");
    expect(enroll.span.end - enroll.span.start).toBe(MARKER_WIDTH_MS);
    // Setpoint must still be a duration block
    expect(setpoint.blockKind).toBe("duration");
  });
});

// ─── validateBuilderState ────────────────────────────────────────────────────

describe("validateBuilderState", () => {
  it("returns empty errors for valid state", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 5000 }, params: {}, label: "" },
        { id: "2", action: "control.setpoint", target: "vcn_0", rowId: "vcn_0", span: { start: 5000, end: 10000 }, params: { kw: 10 }, label: "" },
        { id: "3", action: "control.session.stop", target: "vcn_0", rowId: "vcn_0", span: { start: 20000, end: 25000 }, params: {}, label: "" },
      ],
    });
    const errors = validateBuilderState(state);
    expect(errors).toHaveLength(0);
  });

  it("catches overlapping session.start blocks on same target", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 10000 }, params: {}, label: "" },
        { id: "2", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 5000, end: 15000 }, params: {}, label: "" },
      ],
    });
    const errors = validateBuilderState(state);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.blockId === "2")).toBe(true);
  });

  it("catches control.setpoint after session.stop for same target", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.session.start", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 5000 }, params: {}, label: "" },
        { id: "2", action: "control.session.stop", target: "vcn_0", rowId: "vcn_0", span: { start: 10000, end: 15000 }, params: {}, label: "" },
        { id: "3", action: "control.setpoint", target: "vcn_0", rowId: "vcn_0", span: { start: 12000, end: 17000 }, params: { kw: 10 }, label: "" },
      ],
    });
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.blockId === "3")).toBe(true);
  });

  it("catches setpoint kW exceeding model maxPowerKw", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.setpoint", target: "vcn_0", rowId: "vcn_0", span: { start: 0, end: 5000 }, params: { kw: 100 }, label: "" },
      ],
    });
    const evModelConfig = { vcn_0: { maxPowerKw: 50 } };
    const errors = validateBuilderState(state, evModelConfig);
    expect(errors.some((e) => e.blockId === "1")).toBe(true);
  });

  it("catches missing required fields: setpoint without kw param", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.setpoint", target: "all", rowId: "all", span: { start: 0, end: 5000 }, params: {}, label: "" },
      ],
    });
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.blockId === "1")).toBe(true);
  });

  it("catches missing required fields: envelope without max_kw/min_kw", () => {
    const state = makeState({
      blocks: [
        { id: "1", action: "control.envelope", target: "all", rowId: "all", span: { start: 0, end: 5000 }, params: {}, label: "" },
      ],
    });
    const errors = validateBuilderState(state);
    expect(errors.some((e) => e.blockId === "1")).toBe(true);
  });
});

// ─── builder_mode YAML round-trip (Plan 15-07: FLEET-01 / FLEET-02 / FLEET-08) ─

describe("builder_mode YAML round-trip", () => {
  it("Test 1: builderStateToYaml writes builder_mode at the document root when mode='fleet'", () => {
    const state = makeState({ mode: "fleet", blocks: [] });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    expect(parsed.builder_mode).toBe("fleet");
    // Sibling of name, NOT nested under timeline
    expect((parsed.timeline as unknown as Record<string, unknown>)?.builder_mode).toBeUndefined();
  });

  it("Test 2: builderStateToYaml writes builder_mode='csms-injection' when set", () => {
    const state = makeState({
      mode: "csms-injection",
      blocks: [
        {
          id: "sp",
          action: "control.setpoint",
          target: "all",
          rowId: "all",
          span: { start: 0, end: 5_000 },
          params: { kw: 22 },
          label: "Setpoint",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    expect(parsed.builder_mode).toBe("csms-injection");
  });

  it("Test 3: yamlToBuilderState reads back the builder_mode key when present", () => {
    const original = makeState({ mode: "csms-injection" });
    const yaml = builderStateToYaml(original);
    const reloaded = yamlToBuilderState(yaml);
    expect(reloaded.mode).toBe("csms-injection");
  });

  it("Test 4 (FLEET-08): legacy YAML without builder_mode auto-detects via detectBuilderMode — setpoint-only opens in 'csms-injection'", () => {
    const legacy = `
name: Legacy v1.1
version: "1.0"
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
  - offset_ms: 5000
    action: control.setpoint
    target: vcn_0
    params:
      kw: 11
  - offset_ms: 60000
    action: control.session.stop
    target: vcn_0
`;
    const state = yamlToBuilderState(legacy);
    expect(state.mode).toBe("csms-injection");
  });

  it("Test 4b: legacy YAML without builder_mode and no injection blocks auto-detects to 'fleet'", () => {
    const legacy = `
name: Legacy session-only
version: "1.0"
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    action: control.session.start
    target: vcn_0
  - offset_ms: 60000
    action: control.session.stop
    target: vcn_0
`;
    const state = yamlToBuilderState(legacy);
    expect(state.mode).toBe("fleet");
  });

  it("Test 5 (round-trip): mode='fleet' → YAML → state.mode === 'fleet'", () => {
    const original = makeState({ mode: "fleet" });
    const yaml = builderStateToYaml(original);
    const reloaded = yamlToBuilderState(yaml);
    expect(reloaded.mode).toBe("fleet");
  });

  it("Test 5b: malformed builder_mode value in YAML falls back to detectBuilderMode (T-15-07-01 mitigation)", () => {
    // Tampered YAML: builder_mode is not a valid enum value
    const tampered = `
name: Tampered
version: "1.0"
builder_mode: not-a-real-mode
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    action: control.setpoint
    target: all
    params:
      kw: 5
`;
    const state = yamlToBuilderState(tampered);
    // detectBuilderMode picks csms-injection because the timeline has a setpoint
    expect(state.mode).toBe("csms-injection");
  });

  it("Test 6 (T-15-07-03 / FLEET-08): scenario/validator.js still accepts YAML carrying the new builder_mode key", () => {
    const state = makeState({
      mode: "csms-injection",
      blocks: [
        {
          id: "ss",
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 2000 },
          params: {},
          label: "Session Start",
        },
        {
          id: "sp",
          action: "control.setpoint",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 5000, end: 30000 },
          params: { kw: 22 },
          label: "Setpoint 22kW",
        },
        {
          id: "se",
          action: "control.session.stop",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 60000, end: 62000 },
          params: {},
          label: "Session Stop",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml);
    const result = validateScenario(parsed);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

// ─── Plan 15-11: seed-template round-trip (TPL-01 / TPL-02 / TPL-03) ────────
//
// These tests live co-located with the round-trip code under test (the
// project's co-located-tests convention) and import the seed templates as a
// data-only source. They guard the FLEET-03 invariant: the 3 fleet-mode
// seed templates must survive YAML → BuilderState → YAML → BuilderState
// with deep-equal state (blockKind, span endpoints, mode all preserved).

// v1.6: these lists used to be hardcoded template names and broke when the
// template set was culled from 13 to 6. They are now derived from the YAML
// itself, so the invariant under test — "a fleet-authored template survives a
// builder round trip" — applies to whatever templates happen to ship.
const FLEET_TEMPLATES = TEMPLATES.filter((t) =>
  /^builder_mode:\s*fleet\s*$/m.test(t.yamlContent),
);

// Timeline templates that author setpoints resolve to 'csms-injection' via
// detectBuilderMode (Plan 15-07). Generator-based templates have no timeline to
// import, so they are excluded here.
const NON_FLEET_TEMPLATES = TEMPLATES.filter(
  (t) =>
    !/^builder_mode:\s*fleet\s*$/m.test(t.yamlContent) &&
    /\baction:\s*control\.setpoint\b/.test(t.yamlContent),
);

describe("seed-template round-trip (Plan 15-11)", () => {
  it("has at least one fleet template and one setpoint-authoring template to exercise", () => {
    expect(FLEET_TEMPLATES.length).toBeGreaterThan(0);
    expect(NON_FLEET_TEMPLATES.length).toBeGreaterThan(0);
  });

  it("Test 3: every fleet template round-trips YAML → state → YAML → state with deep-equal state (sans block IDs)", () => {
    for (const tpl of FLEET_TEMPLATES) {
      const name = tpl.name;
      const state1 = yamlToBuilderState(tpl.yamlContent);
      expect(state1.mode, `'${name}' should load with mode='fleet'`).toBe("fleet");
      expect(state1.blocks.length, `'${name}' should have blocks`).toBeGreaterThan(0);

      const yaml2 = builderStateToYaml(state1);
      const state2 = yamlToBuilderState(yaml2);

      // Block IDs are regenerated UUIDs on every import; strip them before
      // comparing to assert deep-equal *content*. Everything else (mode,
      // counts, blockKind, span endpoints, params) must match exactly.
      const strip = (s: BuilderState) => ({
        name: s.name,
        description: s.description,
        vcnCount: s.vcnCount,
        startTime: s.startTime,
        mode: s.mode,
        blocks: s.blocks
          .map(({ id: _id, ...rest }) => rest)
          .sort((a, b) =>
            a.span.start - b.span.start || a.action.localeCompare(b.action),
          ),
      });

      expect(strip(state2), `'${name}' did not deep-equal round trip`).toEqual(
        strip(state1),
      );
    }
  });

  it("Test 4: every fleet template's session.start blocks have blockKind='duration' on import (FLEET-03 gate)", () => {
    for (const tpl of FLEET_TEMPLATES) {
      const name = tpl.name;
      const state = yamlToBuilderState(tpl.yamlContent);
      const sessionStarts = state.blocks.filter(
        (b) => b.action === "control.session.start",
      );
      expect(sessionStarts.length, `'${name}' should have session.start blocks`).toBeGreaterThan(0);
      for (const b of sessionStarts) {
        expect(
          b.blockKind,
          `'${name}' session.start block at offset ${b.span.start} expected blockKind='duration'`,
        ).toBe("duration");
        // The duration must be the user-meaningful arrival → departure value,
        // not the 2000 ms MARKER_WIDTH_MS clamp.
        expect(b.span.end - b.span.start).toBeGreaterThan(2000);
      }
    }
  });

  it("Test 5: setpoint-authoring templates still load as mode='csms-injection'", () => {
    for (const tpl of NON_FLEET_TEMPLATES) {
      const state = yamlToBuilderState(tpl.yamlContent);
      // A template that authors setpoints resolves to 'csms-injection' via
      // detectBuilderMode (Plan 15-07).
      expect(state.mode, `'${tpl.name}' expected mode='csms-injection'`).toBe("csms-injection");
    }
  });
});

// ─── Plan 29-02: BuilderState 4 new fields — YAML round-trip (D-08) ─────────

describe("BuilderState D-08 fields — yamlToBuilderState parsing", () => {
  it("Test 1: parses adapter.options.csms_url into state.csmsUrl", () => {
    const yaml = `
name: Custom CSMS
version: "1.0"
adapter:
  type: ocpp16j
  options:
    csms_url: wss://prod.example.com/ocpp
vcn_cohort:
  count: 1
timeline: []
`;
    const state = yamlToBuilderState(yaml);
    expect(state.csmsUrl).toBe("wss://prod.example.com/ocpp");
  });

  it("Test 2: defaults csmsUrl to 'ws://localhost:9000' when adapter.options.csms_url absent", () => {
    const yaml = `
name: No CSMS
version: "1.0"
vcn_cohort:
  count: 1
timeline: []
`;
    const state = yamlToBuilderState(yaml);
    expect(state.csmsUrl).toBe("ws://localhost:9000");
  });

  it("Test 3: parses time.duration_ms into durationMs; treats duration_ms=0 as null (Pitfall 6)", () => {
    const yamlWith = `
name: With Duration
vcn_cohort:
  count: 1
time:
  duration_ms: 300000
timeline: []
`;
    const stateWith = yamlToBuilderState(yamlWith);
    expect(stateWith.durationMs).toBe(300000);

    const yamlZero = `
name: Zero Duration
vcn_cohort:
  count: 1
time:
  duration_ms: 0
timeline: []
`;
    const stateZero = yamlToBuilderState(yamlZero);
    expect(stateZero.durationMs).toBeNull();
  });

  it("Test 4: parses model.seed and model.sample_interval_ms; defaults null/1000 when absent", () => {
    const yamlWith = `
name: With Model
vcn_cohort:
  count: 1
model:
  seed: 42
  sample_interval_ms: 500
timeline: []
`;
    const stateWith = yamlToBuilderState(yamlWith);
    expect(stateWith.seed).toBe(42);
    expect(stateWith.sampleIntervalMs).toBe(500);

    const yamlWithout = `
name: No Model
vcn_cohort:
  count: 1
timeline: []
`;
    const stateWithout = yamlToBuilderState(yamlWithout);
    expect(stateWithout.seed).toBeNull();
    expect(stateWithout.sampleIntervalMs).toBe(1000);
  });

  it("Test: parses adapter.options.auth === 'basic' into state.authBasic; defaults false otherwise", () => {
    const yamlWith = `
name: PartnerCsms
vcn_cohort:
  count: 1
adapter:
  type: ocpp16j
  options:
    auth: basic
timeline: []
`;
    expect(yamlToBuilderState(yamlWith).authBasic).toBe(true);

    const yamlWithout = `
name: No Auth
vcn_cohort:
  count: 1
timeline: []
`;
    expect(yamlToBuilderState(yamlWithout).authBasic).toBe(false);
  });
});

describe("BuilderState D-08 fields — builderStateToYaml emission", () => {
  it("Test: emits adapter.options.auth: 'basic' when authBasic is true; omits the key entirely otherwise (and never leaks a credential)", () => {
    const stateOn = makeState({ authBasic: true });
    const parsedOn = yamlParse(builderStateToYaml(stateOn)) as Record<string, unknown>;
    const optionsOn = (parsedOn.adapter as Record<string, unknown>).options as Record<string, unknown>;
    expect(optionsOn.auth).toBe("basic");

    const stateOff = makeState({ authBasic: false });
    const parsedOff = yamlParse(builderStateToYaml(stateOff)) as Record<string, unknown>;
    const optionsOff = (parsedOff.adapter as Record<string, unknown>).options as Record<string, unknown>;
    expect(optionsOff.auth).toBeUndefined();
  });

  it("Test: authBasic survives a save/reload round-trip (regression for the bug that silently dropped auth: basic)", () => {
    const saved = makeState({ authBasic: true, name: "PartnerCsms round-trip" });
    const reloaded = yamlToBuilderState(builderStateToYaml(saved));
    expect(reloaded.authBasic).toBe(true);
  });
});

describe("BuilderState D-08 fields — builderStateToYaml emission (continued)", () => {
  it("Test 5: emits state.csmsUrl not hardcoded ws://localhost:9000 when csmsUrl differs", () => {
    const state = makeState({ csmsUrl: "wss://custom.example.com/ocpp", durationMs: null, seed: null, sampleIntervalMs: 1000 });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const adapter = parsed.adapter as Record<string, unknown>;
    const options = adapter?.options as Record<string, unknown>;
    expect(options?.csms_url).toBe("wss://custom.example.com/ocpp");
    expect(yaml).not.toContain("ws://localhost:9000");
  });

  it("Test 6: emits time.duration_ms when durationMs !== null; omits time block when null", () => {
    const stateWith = makeState({ csmsUrl: "ws://localhost:9000", durationMs: 300000, seed: null, sampleIntervalMs: 1000 });
    const yamlWith = builderStateToYaml(stateWith);
    const parsedWith = yamlParse(yamlWith) as Record<string, unknown>;
    const timeBlock = parsedWith.time as Record<string, unknown>;
    expect(timeBlock?.duration_ms).toBe(300000);

    const stateNull = makeState({ csmsUrl: "ws://localhost:9000", durationMs: null, seed: null, sampleIntervalMs: 1000 });
    const yamlNull = builderStateToYaml(stateNull);
    const parsedNull = yamlParse(yamlNull) as Record<string, unknown>;
    expect(parsedNull.time).toBeUndefined();
  });

  it("Test 7: round-trip preserves all 4 new fields with non-default values", () => {
    const original = makeState({
      csmsUrl: "wss://round-trip.example.com/ocpp",
      durationMs: 180000,
      seed: 99,
      sampleIntervalMs: 500,
    });
    const yaml = builderStateToYaml(original);
    const restored = yamlToBuilderState(yaml);
    expect(restored.csmsUrl).toBe("wss://round-trip.example.com/ocpp");
    expect(restored.durationMs).toBe(180000);
    expect(restored.seed).toBe(99);
    expect(restored.sampleIntervalMs).toBe(500);
  });

  // Regression coverage for the partner CSMS smoke-test incident: per-VCN charge
  // box identity overrides set in the Identities tab were silently dropped
  // on Save for any non-generator scenario, because BuilderState had no
  // field for them at all. These pin cbidOverrides (and the previously-
  // untested cbidPrefix) as first-class, round-trippable BuilderState fields.

  it("Test 8: round-trips cbidOverrides through builderStateToYaml -> yamlToBuilderState", () => {
    const original = makeState({
      cbidOverrides: { "0": "TEST-CUSTOM-ID-000", "2": "TEST-CUSTOM-ID-002" },
    });
    const yaml = builderStateToYaml(original);
    const restored = yamlToBuilderState(yaml);
    expect(restored.cbidOverrides).toEqual({ "0": "TEST-CUSTOM-ID-000", "2": "TEST-CUSTOM-ID-002" });
  });

  it("Test 9: round-trips a non-default cbidPrefix through builderStateToYaml -> yamlToBuilderState", () => {
    const original = makeState({ cbidPrefix: "VCN" });
    const yaml = builderStateToYaml(original);
    const restored = yamlToBuilderState(yaml);
    expect(restored.cbidPrefix).toBe("VCN");
  });

  it("Test 10: omits cbid_overrides from the emitted YAML when the overrides map is empty", () => {
    const state = makeState({ cbidOverrides: {} });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const adapter = parsed.adapter as Record<string, unknown>;
    const options = adapter?.options as Record<string, unknown>;
    expect(options?.cbid_overrides).toBeUndefined();
    expect(yaml).not.toContain("cbid_overrides");
  });
});

// ─── Plan 29-02 Task 2: validateBuilderState — properties (D-09) ─────────────

describe("validateBuilderState — properties (D-09)", () => {
  it("Test 1: vcnCount=0 returns a properties error mentioning 'VCN count'", () => {
    const state = makeState({ vcnCount: 0 });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    expect(propErrors.length).toBeGreaterThan(0);
    expect(propErrors.some((e) => e.message.includes("VCN count"))).toBe(true);
  });

  it("Test 2: vcnCount=2001 returns a properties error (upper bound)", () => {
    const state = makeState({ vcnCount: 2001 });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    expect(propErrors.length).toBeGreaterThan(0);
    expect(propErrors.some((e) => e.message.includes("VCN count"))).toBe(true);
  });

  it("Test 3: vcnCount=3.5 returns a properties error (non-integer)", () => {
    const state = makeState({ vcnCount: 3.5 });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    expect(propErrors.length).toBeGreaterThan(0);
  });

  it("Test 4: csmsUrl='http://example.com' returns a properties error mentioning ws:// or wss://", () => {
    const state = makeState({ csmsUrl: "http://example.com" });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    expect(propErrors.length).toBeGreaterThan(0);
    const msg = propErrors[0].message;
    expect(msg.includes("ws://") || msg.includes("wss://")).toBe(true);
  });

  it("Test 5: csmsUrl='wss://prod.example.com/ocpp' produces NO properties error for csmsUrl", () => {
    const state = makeState({ csmsUrl: "wss://prod.example.com/ocpp" });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    // No csmsUrl error expected (valid wss:// URL)
    expect(propErrors.filter((e) => e.message.includes("ws://") || e.message.includes("wss://"))).toHaveLength(0);
  });

  it("Test 6: sampleIntervalMs=49 and 300001 return properties errors; 1000 does not", () => {
    const low = makeState({ sampleIntervalMs: 49 });
    const lowErrors = validateBuilderState(low).filter((e) => e.blockId === "properties");
    expect(lowErrors.length).toBeGreaterThan(0);

    const high = makeState({ sampleIntervalMs: 300001 });
    const highErrors = validateBuilderState(high).filter((e) => e.blockId === "properties");
    expect(highErrors.length).toBeGreaterThan(0);

    const valid = makeState({ sampleIntervalMs: 1000 });
    const validErrors = validateBuilderState(valid).filter(
      (e) => e.blockId === "properties" && (e.message.includes("50") || e.message.includes("interval"))
    );
    expect(validErrors).toHaveLength(0);
  });

  it("Test 7: durationMs=null produces no error; durationMs=0 and -100 produce errors; 60000 does not", () => {
    const nullState = makeState({ durationMs: null });
    const nullErrors = validateBuilderState(nullState).filter(
      (e) => e.blockId === "properties" && e.message.includes("Duration")
    );
    expect(nullErrors).toHaveLength(0);

    const zeroState = makeState({ durationMs: 0 });
    const zeroErrors = validateBuilderState(zeroState).filter((e) => e.blockId === "properties");
    expect(zeroErrors.length).toBeGreaterThan(0);

    const negState = makeState({ durationMs: -100 });
    const negErrors = validateBuilderState(negState).filter((e) => e.blockId === "properties");
    expect(negErrors.length).toBeGreaterThan(0);

    const validState = makeState({ durationMs: 60000 });
    const validErrors = validateBuilderState(validState).filter(
      (e) => e.blockId === "properties" && e.message.includes("Duration")
    );
    expect(validErrors).toHaveLength(0);
  });

  it("Test 8: seed=null produces no error; seed=42 produces none; seed=3.14 returns a properties error", () => {
    const nullSeed = makeState({ seed: null });
    const nullErrors = validateBuilderState(nullSeed).filter(
      (e) => e.blockId === "properties" && e.message.toLowerCase().includes("seed")
    );
    expect(nullErrors).toHaveLength(0);

    const intSeed = makeState({ seed: 42 });
    const intErrors = validateBuilderState(intSeed).filter(
      (e) => e.blockId === "properties" && e.message.toLowerCase().includes("seed")
    );
    expect(intErrors).toHaveLength(0);

    const floatSeed = makeState({ seed: 3.14 });
    const floatErrors = validateBuilderState(floatSeed).filter((e) => e.blockId === "properties");
    expect(floatErrors.length).toBeGreaterThan(0);
  });

  it("Test 9: valid state with all properties correct returns zero properties errors", () => {
    const state = makeState({
      vcnCount: 5,
      csmsUrl: "wss://valid.example.com/ocpp",
      sampleIntervalMs: 500,
      durationMs: 300000,
      seed: 7,
    });
    const errors = validateBuilderState(state);
    const propErrors = errors.filter((e) => e.blockId === "properties");
    expect(propErrors).toHaveLength(0);
  });
});

// ─── FLEET-09 block_kind YAML round-trip (Phase 26) ─────────────────────────
//
// Guards D-04 (export), D-05 (import + early-exit), D-06 (backward compat),
// and round-trip stability for fleet session blocks.

describe("FLEET-09 block_kind YAML round-trip", () => {
  it("Test 1 (D-04 export positive): fleet session block with blockKind='duration' emits block_kind: duration in YAML", () => {
    const state: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "Fleet Export Test",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "fs1",
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 3_600_000 },
          params: {},
          label: "Session Start",
          blockKind: "duration",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const timeline = parsed.timeline as Array<Record<string, unknown>>;
    expect(timeline).toHaveLength(1);
    expect(timeline[0].block_kind).toBe("duration");
  });

  it("Test 2 (D-04 export negative): setpoint block with blockKind='duration' does NOT emit block_kind in YAML", () => {
    const state: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "Setpoint Export Test",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "csms-injection",
      blocks: [
        {
          id: "sp1",
          action: "control.setpoint",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 3_600_000 },
          params: { kw: 22 },
          label: "Setpoint 22kW",
          blockKind: "duration",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };
    const yaml = builderStateToYaml(state);
    // Verify no block_kind field appears in the YAML at all
    expect(yaml).not.toContain("block_kind");
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const timeline = parsed.timeline as Array<Record<string, unknown>>;
    expect(timeline[0].block_kind).toBeUndefined();
  });

  it("Test 3 (D-05 import): YAML with block_kind: duration restores blockKind='duration' and preserves span", () => {
    const fleetYaml = `
name: Fleet Import Test
version: "1.0"
builder_mode: fleet
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    duration_ms: 3600000
    action: control.session.start
    target: vcn_0
    block_kind: duration
`;
    const state = yamlToBuilderState(fleetYaml);
    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0];
    expect(block.blockKind).toBe("duration");
    expect(block.span.end).toBe(3_600_000); // NOT clamped to MARKER_WIDTH_MS
    expect(block.span.start).toBe(0);
  });

  it("Test 4 (D-05 early-exit): computeSmartSpans honors blockKind='duration' without _hasExplicitDuration", () => {
    const fleetSessionBlock: ScenarioBlock & { _hasExplicitDuration?: boolean; blockKind?: 'marker' | 'duration' } = {
      id: "f1",
      action: "control.session.start",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 0, end: 3_600_000 },
      params: {},
      label: "Session Start",
      blockKind: "duration",
      _hasExplicitDuration: undefined,
    };
    const result = computeSmartSpans([fleetSessionBlock]);
    expect(result[0].blockKind).toBe("duration");
    expect(result[0].span.start).toBe(0);
    expect(result[0].span.end).toBe(3_600_000); // span preserved, NOT clamped
  });

  it("Test 5 (D-06 backward compat): YAML WITHOUT block_kind but WITH duration_ms still promotes to blockKind='duration'", () => {
    const legacyYaml = `
name: Legacy Fleet
version: "1.0"
builder_mode: fleet
vcn_cohort:
  count: 1
timeline:
  - offset_ms: 0
    duration_ms: 3600000
    action: control.session.start
    target: vcn_0
`;
    const state = yamlToBuilderState(legacyYaml);
    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0];
    // duration_ms > MARKER_WIDTH_MS + _hasExplicitDuration=true → promoted by computeSmartSpans
    expect(block.blockKind).toBe("duration");
    expect(block.span.end).toBe(3_600_000);
  });

  it("Test 6 (round-trip stability): double round-trip produces identical YAML for a fleet session block", () => {
    const originalState: BuilderState = {
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: null,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
      name: "Round Trip Fleet",
      description: "",
      vcnCount: 1,
      startTime: 0,
      mode: "fleet",
      blocks: [
        {
          id: "v0",
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 3_600_000 },
          params: {},
          label: "Session Start",
          blockKind: "duration",
        },
      ],
      csmsUrl: "ws://localhost:9000",
      durationMs: null,
      seed: null,
      sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
    };
    // First round-trip: state → yaml → state
    const yaml1 = builderStateToYaml(originalState);
    const state2 = yamlToBuilderState(yaml1);
    // Second round-trip: state2 → yaml → state
    const yaml2 = builderStateToYaml(state2);

    // The YAML must be identical across both trips (stable serialization)
    expect(yaml2).toBe(yaml1);
  });
});

// ─── Phase 31 Plan 03: site_limit_schedule YAML round-trip ───────────────────
//
// Tests 1–8: cover serialization, deserialization, round-trip integrity,
// no-schedule regression, label, timeline exclusion, and first-step auto-prepend
// (REVIEWS MED #9 — D-04 first-step-at-0 contract enforcement).

describe("site_limit_schedule YAML round-trip (Phase 31 Plan 03)", () => {
  // Test 1 — serialization: 3 site_limit blocks → top-level site_limit_schedule array
  it("Test 1 (serialization): 3 site_limit blocks produce site_limit_schedule with 3 entries sorted ascending", () => {
    const state = makeState({
      durationMs: 900_000,
      blocks: [
        {
          id: "sl1",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 0, end: 300_000 },
          params: { kw: 100 },
          label: "100 kW",
          blockKind: "duration",
        },
        {
          id: "sl2",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 300_000, end: 600_000 },
          params: { kw: 30 },
          label: "30 kW",
          blockKind: "duration",
        },
        {
          id: "sl3",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 600_000, end: 900_000 },
          params: { kw: 100 },
          label: "100 kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const schedule = parsed.site_limit_schedule as Array<{ offset_s: number; kw: number }>;
    expect(schedule).toBeDefined();
    expect(schedule).toHaveLength(3);
    // Sorted ascending by offset_s
    expect(schedule[0]).toEqual({ offset_s: 0, kw: 100 });
    expect(schedule[1]).toEqual({ offset_s: 300, kw: 30 });
    expect(schedule[2]).toEqual({ offset_s: 600, kw: 100 });
    // None appear in timeline
    const timeline = parsed.timeline as Array<Record<string, unknown>>;
    const siteInTimeline = timeline.filter((e) => e.action === SITE_LIMIT_ACTION);
    expect(siteInTimeline).toHaveLength(0);
  });

  // Test 2 — deserialization: YAML with site_limit_schedule → 2 blocks with correct props
  it("Test 2 (deserialization): YAML site_limit_schedule restores blocks with SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID, blockKind=duration", () => {
    const yaml = `
name: DR Schedule Test
version: "1.0"
vcn_cohort:
  count: 1
time:
  duration_ms: 1800000
timeline: []
site_limit_schedule:
  - offset_s: 0
    kw: 100
  - offset_s: 300
    kw: 30
`;
    const state = yamlToBuilderState(yaml);
    const siteLimitBlocks = state.blocks.filter((b) => b.action === SITE_LIMIT_ACTION);
    expect(siteLimitBlocks).toHaveLength(2);

    const first = siteLimitBlocks[0];
    expect(first.action).toBe(SITE_LIMIT_ACTION);
    expect(first.rowId).toBe(SITE_LIMIT_ROW_ID);
    expect(first.target).toBe(SITE_LIMIT_ROW_ID);
    expect(first.blockKind).toBe("duration");
    expect(first.params.kw).toBe(100);
    expect(first.label).toBe("100 kW");
    expect(first.span.start).toBe(0);

    const second = siteLimitBlocks[1];
    expect(second.params.kw).toBe(30);
    expect(second.span.start).toBe(300_000); // offset_s: 300 → 300000 ms
    expect(second.label).toBe("30 kW");
  });

  // Test 3 — round-trip integrity: state→YAML→state preserves count, offsets, kw exactly
  it("Test 3 (round-trip integrity): site_limit block count, offsets, and kw values preserved exactly", () => {
    const state = makeState({
      durationMs: 900_000,
      blocks: [
        {
          id: "sl1",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 0, end: 300_000 },
          params: { kw: 100 },
          label: "100 kW",
          blockKind: "duration",
        },
        {
          id: "sl2",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 300_000, end: 600_000 },
          params: { kw: 30 },
          label: "30 kW",
          blockKind: "duration",
        },
        {
          id: "sl3",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 600_000, end: 900_000 },
          params: { kw: 100 },
          label: "100 kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const restored = yamlToBuilderState(yaml);
    const blocks = restored.blocks
      .filter((b) => b.action === SITE_LIMIT_ACTION)
      .sort((a, b) => a.span.start - b.span.start);

    expect(blocks).toHaveLength(3);
    // Verify { offset_s, kw } tuples
    expect(Math.round(blocks[0].span.start / 1000)).toBe(0);
    expect(blocks[0].params.kw).toBe(100);
    expect(Math.round(blocks[1].span.start / 1000)).toBe(300);
    expect(blocks[1].params.kw).toBe(30);
    expect(Math.round(blocks[2].span.start / 1000)).toBe(600);
    expect(blocks[2].params.kw).toBe(100);
  });

  // Test 4 — no-schedule regression: zero blocks → no site_limit_schedule key; reverse round-trip clean
  it("Test 4 (no-schedule regression, SC4): state with zero site_limit blocks produces YAML without site_limit_schedule; reimport returns zero blocks", () => {
    const state = makeState({
      blocks: [
        {
          id: "sp",
          action: "control.setpoint",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 5_000 },
          params: { kw: 22 },
          label: "Setpoint 22kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    expect(yaml).not.toContain("site_limit_schedule");
    const restored = yamlToBuilderState(yaml);
    const siteLimitBlocks = restored.blocks.filter((b) => b.action === SITE_LIMIT_ACTION);
    expect(siteLimitBlocks).toHaveLength(0);
  });

  // Test 5 — label: deriveLabel returns "${kw} kW" for SITE_LIMIT_ACTION
  it("Test 5 (label): yamlToBuilderState restored block label is '${kw} kW' for site_limit action", () => {
    const yaml = `
name: Label Test
version: "1.0"
vcn_cohort:
  count: 1
time:
  duration_ms: 600000
timeline: []
site_limit_schedule:
  - offset_s: 0
    kw: 30
`;
    const state = yamlToBuilderState(yaml);
    const block = state.blocks.find((b) => b.action === SITE_LIMIT_ACTION)!;
    expect(block).toBeDefined();
    expect(block.label).toBe("30 kW");
  });

  // Test 6 — timeline exclusion: site_limit blocks NOT in YAML timeline array
  it("Test 6 (timeline exclusion, Pitfall 5): mixed builder with setpoint + site_limit produces timeline length 1 (site_limit excluded)", () => {
    const state = makeState({
      durationMs: 600_000,
      blocks: [
        {
          id: "sp",
          action: "control.setpoint",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 5_000 },
          params: { kw: 22 },
          label: "Setpoint 22kW",
          blockKind: "duration",
        },
        {
          id: "sl",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 0, end: 600_000 },
          params: { kw: 50 },
          label: "50 kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const timeline = parsed.timeline as Array<Record<string, unknown>>;
    // Only the setpoint should appear in timeline
    expect(timeline).toHaveLength(1);
    expect(timeline[0].action).toBe("control.setpoint");
    // site_limit_schedule is top-level, not inline
    expect(parsed.site_limit_schedule).toBeDefined();
  });

  // Test 7 — no phantom block: block starting at 60s serializes to exactly one step,
  // and round-tripping it via YAML does NOT inject a synthetic block at t=0.
  // Regression: the old normalizeSiteLimitSchedule call in builderStateToYaml was
  // auto-prepending a synthetic {offset_s:0} step, which yamlToBuilderState then
  // reconstructed as a phantom visual block at t=0 after every save→reload.
  it("Test 7 (no phantom block): site_limit block at 60s serializes to exactly 1 step; round-trip restores 1 block at 60s (no phantom at t=0)", () => {
    const state = makeState({
      durationMs: 600_000,
      blocks: [
        {
          id: "sl",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 60_000, end: 600_000 }, // starts at 60s, not 0
          params: { kw: 30 },
          label: "30 kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const schedule = parsed.site_limit_schedule as Array<{ offset_s: number; kw: number }>;
    // Only the user-authored step — no synthetic prepend
    expect(schedule).toHaveLength(1);
    expect(schedule[0]).toEqual({ offset_s: 60, kw: 30 });

    // Round-trip: reload must restore exactly 1 block at 60s, not 2
    const restored = yamlToBuilderState(yaml);
    const siteLimitBlocks = restored.blocks.filter((b) => b.action === SITE_LIMIT_ACTION);
    expect(siteLimitBlocks).toHaveLength(1);
    expect(Math.round(siteLimitBlocks[0].span.start / 1000)).toBe(60);
    expect(siteLimitBlocks[0].params.kw).toBe(30);
  });

  // Test 8 — no double-prepend: block already at offset_s=0 → no duplicate first step
  it("Test 8 (no double-prepend): first block at offset_s=0 does NOT get a synthetic prepend", () => {
    const state = makeState({
      durationMs: 600_000,
      blocks: [
        {
          id: "sl1",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 0, end: 300_000 },
          params: { kw: 100 },
          label: "100 kW",
          blockKind: "duration",
        },
        {
          id: "sl2",
          action: SITE_LIMIT_ACTION,
          target: SITE_LIMIT_ROW_ID,
          rowId: SITE_LIMIT_ROW_ID,
          span: { start: 300_000, end: 600_000 },
          params: { kw: 30 },
          label: "30 kW",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const schedule = parsed.site_limit_schedule as Array<{ offset_s: number; kw: number }>;
    // No duplicate prepend — length stays 2
    expect(schedule).toHaveLength(2);
    expect(schedule[0]).toEqual({ offset_s: 0, kw: 100 });
    expect(schedule[1]).toEqual({ offset_s: 300, kw: 30 });
  });
});

// ─── Fleet session stop regression ──────────────────────────────────────────
// builderStateToYaml must emit session_duration_ms in params for fleet-mode
// control.session.start duration blocks. Without it vcn.executeAction() has no
// stop timer and the session runs for ~9s instead of the intended duration.
describe("fleet session block — session_duration_ms emission", () => {
  it("emits session_duration_ms matching the block span", () => {
    const state = makeState({
      mode: "fleet",
      durationMs: 300_000,
      blocks: [
        {
          id: "s1",
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 240_000 },
          params: {},
          label: "vcn_0",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    const parsed = yamlParse(yaml) as Record<string, unknown>;
    const events = parsed.timeline as Array<Record<string, unknown>>;
    const sessionEvent = events.find(
      (e) => e.action === "control.session.start",
    );
    expect(sessionEvent).toBeDefined();
    const params = sessionEvent!.params as Record<string, unknown>;
    expect(params).toBeDefined();
    expect(params.session_duration_ms).toBe(240_000);
  });

  it("round-trip preserves session_duration_ms", () => {
    const state = makeState({
      mode: "fleet",
      durationMs: 300_000,
      blocks: [
        {
          id: "s1",
          action: "control.session.start",
          target: "vcn_0",
          rowId: "vcn_0",
          span: { start: 0, end: 180_000 },
          params: {},
          label: "vcn_0",
          blockKind: "duration",
        },
      ],
    });
    const yaml = builderStateToYaml(state);
    // Re-parse YAML and confirm session_duration_ms is intact after a
    // save→load round-trip (yamlToBuilderState strips session_duration_ms
    // from params on load; re-serializing must re-derive it from the span).
    const reloaded = yamlToBuilderState(yaml);
    const yaml2 = builderStateToYaml(reloaded);
    const parsed2 = yamlParse(yaml2) as Record<string, unknown>;
    const events = parsed2.timeline as Array<Record<string, unknown>>;
    const sessionEvent = events.find(
      (e) => e.action === "control.session.start",
    );
    expect(sessionEvent).toBeDefined();
    const params = sessionEvent!.params as Record<string, unknown>;
    expect(params.session_duration_ms).toBe(180_000);
  });
});

// ─── nominalVoltageV YAML round-trip ─────────────────────────────────────────

describe("nominalVoltageV YAML round-trip", () => {
  it("240 V survives builderStateToYaml → yamlToBuilderState", () => {
    const state = makeState({ nominalVoltageV: 240 });
    const yaml = builderStateToYaml(state);
    const parsed = yamlToBuilderState(yaml);
    expect(parsed.nominalVoltageV).toBe(240);
  });

  it("missing nominal_voltage_v in YAML parses to null", () => {
    // YAML without any model block — nominalVoltageV should be null
    const yaml = [
      "name: bare",
      "version: \"1.0\"",
      "builder_mode: fleet",
      "vcn_cohort:",
      "  count: 1",
      "timeline: []",
    ].join("\n");
    const parsed = yamlToBuilderState(yaml);
    expect(parsed.nominalVoltageV).toBeNull();
  });

  it("non-standard voltage (e.g. 150) in YAML parses to null", () => {
    const yaml = [
      "name: nonstandard",
      "version: \"1.0\"",
      "builder_mode: fleet",
      "vcn_cohort:",
      "  count: 1",
      "model:",
      "  nominal_voltage_v: 150",
      "timeline: []",
    ].join("\n");
    const parsed = yamlToBuilderState(yaml);
    expect(parsed.nominalVoltageV).toBeNull();
  });
});

// ─── nominalVoltageV validation ───────────────────────────────────────────────

describe("validateBuilderState — nominalVoltageV", () => {
  it("null nominalVoltageV → error mentioning 'voltage'", () => {
    const state = makeState({ nominalVoltageV: null });
    const errors = validateBuilderState(state);
    const voltageError = errors.find((e) =>
      e.message.toLowerCase().includes("voltage")
    );
    expect(voltageError).toBeDefined();
  });

  it("240 nominalVoltageV → no voltage error", () => {
    const state = makeState({ nominalVoltageV: 240 });
    const errors = validateBuilderState(state);
    const voltageError = errors.find((e) =>
      e.message.toLowerCase().includes("voltage")
    );
    expect(voltageError).toBeUndefined();
  });
});
