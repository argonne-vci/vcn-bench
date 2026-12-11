// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for useDisaggregation hook — CSV parsing, disaggregation, block generation.
 * Covers: file upload flow, column detection, error handling, getBlocks bridge.
 */
import { describe, it, expect, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useDisaggregation } from "./useDisaggregation.js";

// Mock papaparse to work synchronously in tests
vi.mock("papaparse", () => ({
  default: {
    parse: vi.fn((file: File, options: Record<string, unknown>) => {
      // Read file content and call complete synchronously
      const reader = new FileReader();
      reader.onload = () => {
        const text = reader.result as string;
        const lines = text.trim().split("\n");
        const headers = lines[0].split(",").map((h: string) => h.trim());
        const data = lines.slice(1).map((line: string) => {
          const values = line.split(",");
          const row: Record<string, unknown> = {};
          headers.forEach((h: string, i: number) => {
            const v = values[i]?.trim();
            row[h] = v != null && !isNaN(Number(v)) ? Number(v) : v;
          });
          return row;
        });
        (options.complete as (result: { data: Record<string, unknown>[]; meta: { fields: string[] } }) => void)({
          data,
          meta: { fields: headers },
        });
      };
      reader.readAsText(file);
    }),
  },
}));

function createCsvFile(content: string, name = "test.csv"): File {
  return new File([content], name, { type: "text/csv" });
}

describe("useDisaggregation", () => {
  const defaultProps = {
    vcnCount: 2,
    maxPowerKwPerVcn: [50, 50],
  };

  it("initializes with null state", () => {
    const { result } = renderHook(() => useDisaggregation(defaultProps));
    expect(result.current.rawCsv).toBeNull();
    expect(result.current.result).toBeNull();
    expect(result.current.fitQuality).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.isProcessing).toBe(false);
  });

  it("parses CSV with timestamp,kw columns", async () => {
    const csv = `timestamp,kw
0,100
5000,200
10000,150`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      // Allow FileReader to complete
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.rawCsv).not.toBeNull();
      expect(result.current.rawCsv).toHaveLength(3);
    });
  });

  it("parses CSV with time,power column names", async () => {
    const csv = `time,power
0,100
5000,200`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.rawCsv).toHaveLength(2);
    });
  });

  it("runs disaggregation after CSV parse", async () => {
    const csv = `timestamp,kw
0,100
5000,200`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.result).not.toBeNull();
      expect(result.current.result).toHaveLength(2); // 2 VCNs
      expect(result.current.fitQuality).toBeGreaterThan(0);
    });
  });

  it("distributes proportionally — each VCN gets half", async () => {
    const csv = `timestamp,kw
0,100`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.result).not.toBeNull();
      // 100kW / 2 VCNs = 50kW each
      expect(result.current.result![0].setpoints[0].kw).toBe(50);
      expect(result.current.result![1].setpoints[0].kw).toBe(50);
    });
  });

  it("respects per-VCN capacity caps", async () => {
    const csv = `timestamp,kw
0,100`;

    // VCN 0 capped at 30kW, VCN 1 uncapped
    const props = { vcnCount: 2, maxPowerKwPerVcn: [30, Infinity] };
    const { result } = renderHook(() => useDisaggregation(props));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.result).not.toBeNull();
      // VCN 0 capped at 30, VCN 1 gets remaining 70
      expect(result.current.result![0].setpoints[0].kw).toBe(30);
      expect(result.current.result![1].setpoints[0].kw).toBe(70);
    });
  });

  it("getBlocks returns ScenarioBlock templates", async () => {
    const csv = `timestamp,kw
0,100
5000,200`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.result).not.toBeNull();
    });

    const blocks = result.current.getBlocks();
    expect(blocks.length).toBeGreaterThan(0);
    // Disaggregation now wraps setpoints with a session.start / session.stop
    // pair per target so downstream consumers (preview, scheduler) actually
    // count the VCN's power (UAT bug fix). Verify both flavors are present.
    const actions = new Set(blocks.map((b) => b.action));
    expect(actions.has("control.setpoint")).toBe(true);
    expect(actions.has("control.session.start")).toBe(true);
    expect(actions.has("control.session.stop")).toBe(true);
    // Every setpoint block carries a numeric kw param.
    const setpoints = blocks.filter((b) => b.action === "control.setpoint");
    expect(setpoints.length).toBeGreaterThan(0);
    expect(setpoints.every((b) => typeof b.params.kw === "number")).toBe(true);
    // Targets should be vcn_0, vcn_1
    const targets = new Set(blocks.map((b) => b.target));
    expect(targets.has("vcn_0")).toBe(true);
    expect(targets.has("vcn_1")).toBe(true);
  });

  it("reset clears all state", async () => {
    const csv = `timestamp,kw
0,100`;

    const { result } = renderHook(() => useDisaggregation(defaultProps));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.result).not.toBeNull();
    });

    act(() => {
      result.current.reset();
    });

    expect(result.current.rawCsv).toBeNull();
    expect(result.current.result).toBeNull();
    expect(result.current.fitQuality).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("fit quality is 100% when no caps constrain distribution", async () => {
    const csv = `timestamp,kw
0,100
5000,100`;

    const props = { vcnCount: 2, maxPowerKwPerVcn: [Infinity, Infinity] };
    const { result } = renderHook(() => useDisaggregation(props));

    await act(async () => {
      result.current.handleFileUpload(createCsvFile(csv));
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      expect(result.current.fitQuality).toBe(100);
    });
  });

  // ── Plan 15-04 (HARD-06 / HARD-07) ──────────────────────────────────────
  // The hook does not compute caps itself — it receives `maxPowerKwPerVcn`
  // from its caller. These tests pin the contract that the builder uses
  // computeMaxPowerKwPerVcn to derive the prop value from evModelConfig +
  // a /api/models lookup map (null cfg → DEFAULT, real cfg → real values,
  // empty map → DEFAULT fallback).
  describe("integration with computeMaxPowerKwPerVcn (Plan 15-04)", () => {
    it("null evModelConfig + populated modelsMap → DEFAULT_MAX_POWER_KW per VCN", async () => {
      const { computeMaxPowerKwPerVcn, DEFAULT_MAX_POWER_KW } = await import(
        "../../../lib/maxPower.js"
      );
      const modelsMap = new Map<string, { maxPowerKw: number }>([
        ["Tesla_Cybertruck_2024", { maxPowerKw: 250 }],
      ]);
      const caps = computeMaxPowerKwPerVcn(null, 3, modelsMap);
      expect(caps).toEqual([
        DEFAULT_MAX_POWER_KW,
        DEFAULT_MAX_POWER_KW,
        DEFAULT_MAX_POWER_KW,
      ]);
      const { result } = renderHook(() =>
        useDisaggregation({ vcnCount: 3, maxPowerKwPerVcn: caps }),
      );
      expect(result.current.error).toBeNull();
    });

    it("populated evModelConfig + populated modelsMap → real per-VCN maxPowerKw values", async () => {
      const { computeMaxPowerKwPerVcn } = await import("../../../lib/maxPower.js");
      const modelsMap = new Map<string, { maxPowerKw: number }>([
        ["Tesla_Cybertruck_2024", { maxPowerKw: 250 }],
        ["Chevy_Bolt_2017", { maxPowerKw: 7.7 }],
      ]);
      const cfg = {
        default: "Tesla_Cybertruck_2024",
        overrides: { "0": "Chevy_Bolt_2017" },
        seed: null,
        pool: null,
      };
      const caps = computeMaxPowerKwPerVcn(cfg, 2, modelsMap);
      expect(caps).toEqual([7.7, 250]);

      // Per-VCN caps drive the disaggregation: VCN 0 (7.7 kW cap) saturates,
      // VCN 1 (250 kW cap) absorbs the rest of the 100 kW demand.
      const { result } = renderHook(() =>
        useDisaggregation({ vcnCount: 2, maxPowerKwPerVcn: caps }),
      );
      await act(async () => {
        result.current.handleFileUpload(createCsvFile(`timestamp,kw\n0,100`));
        await new Promise((r) => setTimeout(r, 50));
      });
      await waitFor(() => {
        expect(result.current.result).not.toBeNull();
        expect(result.current.result![0].setpoints[0].kw).toBe(7.7);
        expect(result.current.result![1].setpoints[0].kw).toBeCloseTo(92.3, 5);
      });
    });

    it("empty modelsMap (e.g. /api/models still loading) → DEFAULT_MAX_POWER_KW", async () => {
      const { computeMaxPowerKwPerVcn, DEFAULT_MAX_POWER_KW } = await import(
        "../../../lib/maxPower.js"
      );
      const cfg = {
        default: "Tesla_Cybertruck_2024",
        overrides: {},
        seed: null,
        pool: null,
      };
      const caps = computeMaxPowerKwPerVcn(cfg, 4, new Map());
      expect(caps).toEqual([
        DEFAULT_MAX_POWER_KW,
        DEFAULT_MAX_POWER_KW,
        DEFAULT_MAX_POWER_KW,
        DEFAULT_MAX_POWER_KW,
      ]);
      const { result } = renderHook(() =>
        useDisaggregation({ vcnCount: 4, maxPowerKwPerVcn: caps }),
      );
      expect(result.current.error).toBeNull();
    });
  });
});
