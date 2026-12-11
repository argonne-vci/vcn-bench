// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  STATE_VISUALS,
  CHARGING_STATE_COLOR,
  buildVcnModelMap,
  modelDisplayName,
  groupActiveVcnsByModel,
  perVcnLimitSummary,
  vcnBarSegments,
  orderedStateCounts,
  gridColumns,
  displayVcnId,
} from "./fleet-view-model";
import type { VcnStateSlice } from "@/types/dashboard";
import type { ModelEntry } from "@/lib/evModels";

function vcn(overrides: Partial<VcnStateSlice> & { vcnId: string }): VcnStateSlice {
  return {
    state: "active",
    powerKw: 0,
    meterPowerKw: null,
    energyKwh: null,
    setpointKw: 0,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
    errorReason: null,
    cohortIndex: null,
    ...overrides,
  };
}

describe("STATE_VISUALS", () => {
  it("has exactly the six real VCN states, in order, with the reference labels", () => {
    expect(Object.keys(STATE_VISUALS)).toEqual([
      "active",
      "finishing",
      "enrolled",
      "idle",
      "error",
      "offline",
    ]);
    expect(STATE_VISUALS.active.label).toBe("Active");
    expect(STATE_VISUALS.finishing.label).toBe("Finishing");
    expect(STATE_VISUALS.enrolled.label).toBe("Enrolled");
    expect(STATE_VISUALS.idle.label).toBe("Idle");
    expect(STATE_VISUALS.error.label).toBe("Error");
    expect(STATE_VISUALS.offline.label).toBe("Offline");
  });

  it("uses CHARGING_STATE_COLOR for active's fill", () => {
    expect(CHARGING_STATE_COLOR).toBe("#6b6461");
    expect(STATE_VISUALS.active.fillClass).toContain(CHARGING_STATE_COLOR);
  });

  it("uses the status-fail fill for error", () => {
    expect(STATE_VISUALS.error.fillClass).toContain("status-fail");
  });

  it("uses a status-warn ring for offline", () => {
    expect(STATE_VISUALS.offline.ringClass).toContain("status-warn");
  });

  it("uses a CHARGING_STATE_COLOR ring for idle", () => {
    expect(STATE_VISUALS.idle.ringClass).toContain(CHARGING_STATE_COLOR);
  });
});

describe("buildVcnModelMap", () => {
  it("maps vcnIds by index: overrides win, default fills the rest", () => {
    const map = buildVcnModelMap({
      default: "Chevy_Bolt_2017",
      overrides: { "1": "Tesla_Model3_2024" },
      vcnIds: ["vcn_a", "vcn_b", "vcn_c"],
    });
    expect(map.get("vcn_a")).toBe("Chevy_Bolt_2017");
    expect(map.get("vcn_b")).toBe("Tesla_Model3_2024");
    expect(map.get("vcn_c")).toBe("Chevy_Bolt_2017");
  });

  it("falls back to a scorecard vcn_model_map when evModelConfig is null", () => {
    const scorecardMap = new Map([["vcn_x", "Nissan_Leaf_2022"]]);
    const map = buildVcnModelMap(null, scorecardMap);
    expect(map.get("vcn_x")).toBe("Nissan_Leaf_2022");
  });

  it("returns an empty map when neither source is available", () => {
    const map = buildVcnModelMap(null, null);
    expect(map.size).toBe(0);
  });
});

describe("modelDisplayName", () => {
  const models: ModelEntry[] = [
    {
      name: "Chevy_Bolt_2017",
      displayName: "Chevrolet Bolt EV (2017)",
      capacityKwh: 60,
      maxChargeA: 32,
      maxPowerKw: 7.7,
      rampRateUpAPerS: 1,
      rampRateDownAPerS: 1,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0,
      latencyDownS: 0,
    },
  ];

  it("returns the ModelEntry displayName when found", () => {
    expect(modelDisplayName("Chevy_Bolt_2017", models)).toBe("Chevrolet Bolt EV (2017)");
  });

  it("falls back to a humanized name when not found", () => {
    expect(modelDisplayName("Chevy_Bolt_2017", [])).toBe("Chevy Bolt 2017");
    expect(modelDisplayName("Chevy_Bolt_2017")).toBe("Chevy Bolt 2017");
  });
});

describe("groupActiveVcnsByModel", () => {
  it("ignores non-active VCNs and groups the rest by model, worst group first", () => {
    const vcns = [
      vcn({ vcnId: "vcn_1", state: "active", setpointKw: 7, meterPowerKw: 8 }), // +1
      vcn({ vcnId: "vcn_2", state: "active", setpointKw: 7, meterPowerKw: 7.1 }), // +0.1
      vcn({ vcnId: "vcn_3", state: "idle", setpointKw: 7, meterPowerKw: 20 }), // excluded
      vcn({ vcnId: "vcn_4", state: "active", setpointKw: 7, meterPowerKw: 7 }), // 0
    ];
    const modelMap = new Map([
      ["vcn_1", "Tesla_Model3_2024"],
      ["vcn_2", "Tesla_Model3_2024"],
      ["vcn_4", "Chevy_Bolt_2017"],
    ]);
    const groups = groupActiveVcnsByModel(vcns, modelMap);
    expect(groups).toHaveLength(2);
    // Tesla group has more excess (vcn_1 is +1 over, well above 5% of 7=0.35) than Chevy (0 excess).
    expect(groups[0].model).toBe("Tesla_Model3_2024");
    expect(groups[0].vcns.map((v) => v.vcn.vcnId)).toEqual(["vcn_1", "vcn_2"]);
    // Sorted descending by errKw within the group.
    expect(groups[0].vcns[0].errKw).toBeCloseTo(1, 5);
    expect(groups[0].vcns[1].errKw).toBeCloseTo(0.1, 5);
    expect(groups[1].model).toBe("Chevy_Bolt_2017");
  });

  it("puts all active VCNs into one 'All VCNs' group when the model map is empty", () => {
    const vcns = [
      vcn({ vcnId: "vcn_1", state: "active", setpointKw: 7, meterPowerKw: 7 }),
      vcn({ vcnId: "vcn_2", state: "active", setpointKw: 7, meterPowerKw: 7 }),
    ];
    const groups = groupActiveVcnsByModel(vcns, new Map());
    expect(groups).toHaveLength(1);
    expect(groups[0].model).toBe("All VCNs");
    expect(groups[0].vcns).toHaveLength(2);
  });

  it("marks a group bad when excess exceeds half the group's median limit", () => {
    const vcns = [
      vcn({ vcnId: "vcn_1", state: "active", setpointKw: 10, meterPowerKw: 20 }), // +10 excess
      vcn({ vcnId: "vcn_2", state: "active", setpointKw: 10, meterPowerKw: 10 }),
    ];
    const groups = groupActiveVcnsByModel(vcns, new Map([["vcn_1", "M"], ["vcn_2", "M"]]));
    expect(groups[0].medianLimitKw).toBe(10);
    expect(groups[0].excessKw).toBeGreaterThan(5); // half of median limit (10)
    expect(groups[0].bad).toBe(true);
  });
});

describe("perVcnLimitSummary", () => {
  it("four active VCNs all at 7.33 kW: value 7.33, divided-evenly explanation", () => {
    const vcns = [
      vcn({ vcnId: "v1", setpointKw: 7.33 }),
      vcn({ vcnId: "v2", setpointKw: 7.33 }),
      vcn({ vcnId: "v3", setpointKw: 7.33 }),
      vcn({ vcnId: "v4", setpointKw: 7.33 }),
    ];
    const result = perVcnLimitSummary(vcns, 29.32);
    expect(result.valueKw).toBeCloseTo(7.33, 2);
    expect(result.explanation).toBe(
      "Fleet limit 29.32 kW divided by 4 active VCNs is 7.33 kW each.",
    );
  });

  it("mixed limits: median value, median explanation", () => {
    const vcns = [
      vcn({ vcnId: "v1", setpointKw: 5 }),
      vcn({ vcnId: "v2", setpointKw: 7 }),
      vcn({ vcnId: "v3", setpointKw: 9 }),
    ];
    const result = perVcnLimitSummary(vcns, 21);
    expect(result.valueKw).toBe(7);
    expect(result.explanation).toBe("Median of 3 active VCNs' limits.");
  });
});

describe("vcnBarSegments", () => {
  it("8 kW against a 7 kW limit: base 7, over 1, tone warn", () => {
    const segments = vcnBarSegments(vcn({ vcnId: "v1", setpointKw: 7, meterPowerKw: 8 }), false);
    expect(segments.baseKw).toBe(7);
    expect(segments.overKw).toBe(1);
    expect(segments.tone).toBe("warn");
  });

  it("the same reading with a profile rejection: tone fail", () => {
    const segments = vcnBarSegments(vcn({ vcnId: "v1", setpointKw: 7, meterPowerKw: 8 }), true);
    expect(segments.tone).toBe("fail");
  });

  it("7.2 kW against a 7 kW limit (within 5%): tone normal", () => {
    const segments = vcnBarSegments(vcn({ vcnId: "v1", setpointKw: 7, meterPowerKw: 7.2 }), false);
    expect(segments.tone).toBe("normal");
  });
});

describe("orderedStateCounts", () => {
  it("returns all six states in STATE_VISUALS order, including zeros", () => {
    const counts = orderedStateCounts({ active: 3, error: 1 });
    expect(counts.map((c) => c.key)).toEqual([
      "active",
      "finishing",
      "enrolled",
      "idle",
      "error",
      "offline",
    ]);
    expect(counts.find((c) => c.key === "active")?.count).toBe(3);
    expect(counts.find((c) => c.key === "finishing")?.count).toBe(0);
  });
});

describe("gridColumns", () => {
  it("30 columns below 1000 VCNs, 50 at 1000+", () => {
    expect(gridColumns(240)).toBe(30);
    expect(gridColumns(1000)).toBe(50);
  });
});

describe("displayVcnId", () => {
  it("shows the Scenario Builder's vcn_<index> label when a cohort index is known", () => {
    expect(displayVcnId("vcn_9ab2cd3f", 0)).toBe("vcn_0");
    expect(displayVcnId("vcn_9ab2cd3f", 5)).toBe("vcn_5");
  });

  it("falls back to the real id when no cohort index is known (null or undefined)", () => {
    expect(displayVcnId("vcn_9ab2cd3f", null)).toBe("vcn_9ab2cd3f");
    expect(displayVcnId("vcn_9ab2cd3f", undefined)).toBe("vcn_9ab2cd3f");
  });
});
