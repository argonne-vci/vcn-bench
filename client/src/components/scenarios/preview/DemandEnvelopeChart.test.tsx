// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * DemandEnvelopeChart — Plan 15-09 / ENV-02; migrated to chart-theme.ts in
 * Plan 51-01 (D-04); hover crosshair box added in Plan 51-10 (D-02, chart
 * side).
 *
 * Component tests now pass a pre-computed `envelope` prop directly
 * (PD-51-03 — the hook lives in builder.tsx) instead of waiting on the
 * hook. The former Recharts SVG/class-name assertions ("Test 4"/"Test 4b")
 * are replaced: line structure is asserted directly against the pure
 * `previewLineSpecs`/`buildPreviewSeries` exports, and one lightweight
 * integration render checks the panel test id, the HTML legend, and that an
 * `svg` exists (review finding 51-01 LOW).
 *
 * Hover crosshair tests (Plan 51-10): jsdom does not compute real pixel
 * positions for Recharts' synthetic pointer tracking, so the mouse-move
 * behaviours are driven through a `recharts` mock that captures the real
 * `LineChart`'s `onMouseMove`/`onMouseLeave` props (while still rendering
 * the real component via `React.createElement`, so axis/legend/svg
 * assertions are unaffected) and invokes them directly with the exact
 * `activeLabel` shapes Recharts can produce.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act, within } from "@testing-library/react";
import type { BuilderState } from "@/lib/scenarioBuilder";
import { makeDefaultEvModelConfig, type ModelEntry } from "@/lib/evModels";

void React;

// useContainerWidth relies on ResizeObserver which jsdom doesn't implement.
// Stub it to return a fixed 800px width so the chart always renders in tests.
vi.mock("./useContainerWidth.js", () => ({
  useContainerWidth: () => [{ current: null }, 800],
}));

// Captures the real LineChart's onMouseMove/onMouseLeave props so tests can
// invoke them directly with exact activeLabel shapes, bypassing jsdom's lack
// of real Recharts pointer-position tracking. The real LineChart is still
// rendered (via React.createElement) so every other assertion (legend, svg,
// axis ticks) is unaffected.
const captured = vi.hoisted(() => ({
  lineChartProps: null as { onMouseMove?: (s: unknown) => void; onMouseLeave?: () => void } | null,
}));

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    LineChart: (props: Record<string, unknown>) => {
      captured.lineChartProps = props as typeof captured.lineChartProps;
      return React.createElement(actual.LineChart, props);
    },
  };
});

// Import AFTER the mocks so DemandEnvelopeChart picks up the stubbed hook
// and the LineChart passthrough.
const {
  DemandEnvelopeChart,
  mergeSetpoints,
  mergeSiteLimit,
  buildPreviewSeries,
  previewLineSpecs,
  normalizeActiveLabel,
  hoverBoxLeft,
} = await import("./DemandEnvelopeChart.js");
const { computeEnvelopeForState } = await import("./useDemandEnvelope.js");

const modelsMap = new Map<string, ModelEntry>([
  [
    "Chevy_Bolt_2017",
    {
      name: "Chevy_Bolt_2017",
      displayName: "Chevy Bolt 2017",
      capacityKwh: 60,
      maxChargeA: 32,
      maxPowerKw: 7.7,
      rampRateUpAPerS: 5,
      rampRateDownAPerS: 5,
      deadBandUpA: 0,
      deadBandDownA: 0,
      latencyUpS: 0.5,
      latencyDownS: 0.5,
    },
  ],
]);

function makeState(blocks: BuilderState["blocks"]): BuilderState {
  return {
    name: "Test",
    description: "",
    vcnCount: 2,
    startTime: 0,
    mode: "fleet",
    blocks,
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
  };
}

const siteLimitBlock = (id: string, startMs: number, kw: number) => ({
  id,
  action: "control.site_limit",
  target: "all",
  rowId: "__site_limit__",
  span: { start: startMs, end: startMs + 1 },
  params: { kw },
  label: `Site Limit ${kw}kW`,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  captured.lineChartProps = null;
});

/** A fleet session block active from `startMs` to `endMs`. */
const sessionBlock = (id: string, startMs: number, endMs: number) => ({
  id,
  action: "control.session.start" as const,
  target: `vcn_${id}`,
  rowId: `vcn_${id}`,
  span: { start: startMs, end: endMs },
  params: {},
  label: "Session Start",
  blockKind: "duration" as const,
});

describe("DemandEnvelopeChart", () => {
  it("Test 1: renders the Power preview panel + HTML legend with a site-limit block present", () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState([
      {
        id: "a",
        action: "control.session.start",
        target: "vcn_0",
        rowId: "vcn_0",
        span: { start: 0, end: 60_000 },
        params: {},
        label: "Session Start",
        blockKind: "duration" as const,
      },
      siteLimitBlock("sl", 0, 20),
    ]);
    const buckets = computeEnvelopeForState(state, cfg, modelsMap);

    const { container } = render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(container.querySelector('[data-testid="demand-envelope"]')).not.toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Power preview")).toBeTruthy();
    expect(screen.getByText("Expected if the CSMS follows the limit")).toBeTruthy();
    expect(screen.getByText("Uncurtailed demand")).toBeTruthy();
    expect(screen.getByText("Limit")).toBeTruthy();
  });

  it("Test 2: with no site-limit block, the legend has no 'Limit' item and no Limit series is drawn", () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState([
      {
        id: "a",
        action: "control.session.start",
        target: "vcn_0",
        rowId: "vcn_0",
        span: { start: 0, end: 60_000 },
        params: {},
        label: "Session Start",
        blockKind: "duration" as const,
      },
    ]);
    const buckets = computeEnvelopeForState(state, cfg, modelsMap);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.getByText("Expected if the CSMS follows the limit")).toBeTruthy();
    expect(screen.getByText("Uncurtailed demand")).toBeTruthy();
    expect(screen.queryByText("Limit")).toBeNull();
  });

  it("Test 2b (SB103): demand exceeding a low site limit shows the 'LMS must curtail up to X kW' label", () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState([
      sessionBlock("0", 0, 60_000),
      sessionBlock("1", 0, 60_000),
      siteLimitBlock("sl", 0, 5),
    ]);
    const buckets = computeEnvelopeForState(state, cfg, modelsMap);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    const label = screen.getByTestId("curtailment-label");
    expect(label.textContent).toMatch(/^LMS must curtail up to \d+\.\d kW$/);
    expect(label.textContent).not.toMatch(/CSMS/);
  });

  it("Test 2c (SB103): no site-limit block -> no curtailment label", () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState([sessionBlock("0", 0, 60_000), sessionBlock("1", 0, 60_000)]);
    const buckets = computeEnvelopeForState(state, cfg, modelsMap);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.queryByTestId("curtailment-label")).toBeNull();
  });

  it("Test 2d (SB103): a site limit demand never exceeds -> no curtailment label", () => {
    const cfg = makeDefaultEvModelConfig();
    const state = makeState([sessionBlock("0", 0, 60_000), siteLimitBlock("sl", 0, 50)]);
    const buckets = computeEnvelopeForState(state, cfg, modelsMap);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.queryByTestId("curtailment-label")).toBeNull();
  });

  it("Test 3: empty buckets renders 'Add charging sessions' empty state", () => {
    const state = makeState([]);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets: [], isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.getByText(/add charging sessions to preview demand/i)).toBeTruthy();
  });

  it("Test 4: isLoading with no buckets yet renders the chart skeleton", () => {
    const state = makeState([]);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets: [], isLoading: true, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.getByRole("status", { name: /loading chart/i })).toBeTruthy();
  });

  it("Test 5: a computation error shows an alert message", () => {
    const state = makeState([]);

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets: [], isLoading: false, error: "simulated envelope failure" }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.getByRole("alert").textContent).toMatch(/simulated envelope failure/);
  });
});

// ─── Hover crosshair box (Plan 51-10, D-02 chart side) ─────────────────────────

describe("DemandEnvelopeChart hover crosshair box", () => {
  it("Test 6: hoverTimeMs inside the visible range renders the box with time/sessions/demand/limit/expected", () => {
    const state = makeState([sessionBlock("0", 0, 120_000), siteLimitBlock("sl", 0, 20)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          hoverTimeMs={60_000}
        />
      </div>,
    );

    const box = screen.getByTestId("power-preview-hover-box");
    expect(screen.getByText("t+1:00")).toBeTruthy();
    // Point at t<=60_000 is the t=60_000 row: kw 30, siteLimitKw 20, expectedKw min(30,20)=20.
    const kwValues = within(box).getAllByText(/ kW$/).map((el) => el.textContent);
    expect(kwValues).toEqual(["30.0 kW", "20.0 kW", "20.0 kW"]);
    expect(screen.getByText("Active sessions").parentElement?.textContent).toBe("Active sessions1");
  });

  it("Test 7: with no site-limit block, the box's Limit row reads 'None' and Expected equals Demand", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          hoverTimeMs={60_000}
        />
      </div>,
    );

    const box = screen.getByTestId("power-preview-hover-box");
    expect(within(box).getByText("Limit").parentElement?.textContent).toBe("LimitNone");
    expect(within(box).getByText("Expected").parentElement?.textContent).toBe("Expected30.0 kW");
    expect(within(box).getByText("Demand").parentElement?.textContent).toBe("Demand30.0 kW");
  });

  it("Test 8: hoverTimeMs outside the visible range renders no crosshair box", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          hoverTimeMs={70_000}
        />
      </div>,
    );

    expect(screen.queryByTestId("power-preview-hover-box")).toBeNull();
  });

  it("Test 9: mouse-move with a numeric activeLabel calls onHoverTimeChange once per distinct value; a repeat is deduped; mouse leave clears it", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];
    const onHoverTimeChange = vi.fn();

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          onHoverTimeChange={onHoverTimeChange}
        />
      </div>,
    );

    expect(captured.lineChartProps?.onMouseMove).toBeTypeOf("function");
    act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: 60_000 }));
    expect(onHoverTimeChange).toHaveBeenCalledTimes(1);
    expect(onHoverTimeChange).toHaveBeenLastCalledWith(60_000);

    act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: 60_000 }));
    expect(onHoverTimeChange).toHaveBeenCalledTimes(1); // deduped — same value, no second call

    act(() => captured.lineChartProps!.onMouseLeave!());
    expect(onHoverTimeChange).toHaveBeenCalledTimes(2);
    expect(onHoverTimeChange).toHaveBeenLastCalledWith(null);
  });

  it("Test 10: a numeric-string activeLabel is parsed and also calls onHoverTimeChange", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];
    const onHoverTimeChange = vi.fn();

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          onHoverTimeChange={onHoverTimeChange}
        />
      </div>,
    );

    act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: "60000" }));
    expect(onHoverTimeChange).toHaveBeenLastCalledWith(60_000);
  });

  it("Test 11: an unusable or out-of-range activeLabel clears hover instead of leaving a stale value", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];
    const onHoverTimeChange = vi.fn();

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          onHoverTimeChange={onHoverTimeChange}
        />
      </div>,
    );

    const unusable: unknown[] = [undefined, "", "abc", 70_000]; // 70_000 is outside [0, 60_000]
    for (const label of unusable) {
      act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: 60_000 }));
      onHoverTimeChange.mockClear();
      act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: label }));
      expect(onHoverTimeChange).toHaveBeenCalledTimes(1); // deduped — once, not ignored
      expect(onHoverTimeChange).toHaveBeenLastCalledWith(null);
    }
  });

  it("Test 12: without hoverTimeMs or onHoverTimeChange, hover is local state and the box appears after a mouse-move", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
        />
      </div>,
    );

    expect(screen.queryByTestId("power-preview-hover-box")).toBeNull();
    act(() => captured.lineChartProps!.onMouseMove!({ activeLabel: 60_000 }));
    expect(screen.getByTestId("power-preview-hover-box")).toBeTruthy();
  });

  it("Test 13: the rendered box's inline left matches hoverBoxLeft and sits inside the measured wrapper, not the padded outer plot div", () => {
    const state = makeState([sessionBlock("0", 0, 120_000)]);
    const buckets = [
      { t: 0, kw: 10 },
      { t: 60_000, kw: 30 },
    ];

    render(
      <div style={{ width: 800, height: 260 }}>
        <DemandEnvelopeChart
          state={state}
          envelope={{ buckets, isLoading: false, error: null }}
          timeRangeMs={{ start: 0, end: 60_000 }}
          hoverTimeMs={30_000}
        />
      </div>,
    );

    const box = screen.getByTestId("power-preview-hover-box") as HTMLElement;
    const expectedLeft = hoverBoxLeft({ fraction: 0.5, labelWidth: 190, width: 800 });
    expect(box.style.left).toBe(`${expectedLeft}px`);
    // Sits directly inside the `relative`, `useContainerWidth`-tracked wrapper
    // (pt-5/pr-6/pb-9) — not the padded outer plot div's own pr-6 offset.
    expect(box.parentElement?.className).toContain("relative");
    expect(box.parentElement?.className).toContain("pt-5");
  });
});

// ─── normalizeActiveLabel unit tests (Plan 51-10, review finding 51-10 MEDIUM) ──

describe("normalizeActiveLabel", () => {
  const range = { start: 0, end: 120_000 };

  it.each([
    [60_000, 60_000],
    ["60000", 60_000],
    [" 60000 ", 60_000],
    [undefined, null],
    ["", null],
    ["abc", null],
    [NaN, null],
    [Infinity, null],
    [-1, null],
    [120_001, null],
  ] as const)("normalizeActiveLabel(%p, range) -> %p", (input, expected) => {
    expect(normalizeActiveLabel(input, range)).toBe(expected);
  });
});

// ─── hoverBoxLeft unit tests (Plan 51-10, review finding 51-10 MEDIUM) ──────────

describe("hoverBoxLeft", () => {
  it("fraction 0, labelWidth 190, width 800 -> 202", () => {
    expect(hoverBoxLeft({ fraction: 0, labelWidth: 190, width: 800 })).toBe(202);
  });

  it("fraction 0.5, labelWidth 190, width 800 -> 507", () => {
    expect(hoverBoxLeft({ fraction: 0.5, labelWidth: 190, width: 800 })).toBe(507);
  });

  it("fraction 0.8 flips to the left of the crosshair -> 436", () => {
    expect(hoverBoxLeft({ fraction: 0.8, labelWidth: 190, width: 800 })).toBe(436);
  });

  it("fraction 1 flips and clamps to width - boxWidth -> 558", () => {
    const left = hoverBoxLeft({ fraction: 1, labelWidth: 190, width: 800 });
    expect(left).toBe(558);
    expect(left).toBeLessThanOrEqual(800 - 230);
  });

  it("labelWidth 112, fraction 0 -> 124", () => {
    expect(hoverBoxLeft({ fraction: 0, labelWidth: 112, width: 800 })).toBe(124);
  });

  it("never below labelWidth nor above width - boxWidth across a fraction sweep, including out-of-[0,1] input", () => {
    for (let f = -0.2; f <= 1.2; f += 0.1) {
      const left = hoverBoxLeft({ fraction: f, labelWidth: 190, width: 800 });
      expect(left).toBeGreaterThanOrEqual(190);
      expect(left).toBeLessThanOrEqual(800 - 230);
    }
  });
});

// ─── mergeSetpoints unit tests (unchanged) ────────────────────────────────────

describe("mergeSetpoints", () => {
  const makeBuckets = (ts: number[]) => ts.map((t) => ({ t, kw: 10 }));
  const makeSetpointBlock = (id: string, start: number, end: number, kw: number) => ({
    id,
    action: "control.setpoint" as const,
    target: "all",
    rowId: "all",
    span: { start, end },
    params: { kw },
    label: `Setpoint ${kw}kW`,
  });

  it("no setpoint blocks → all setpointKw are null", () => {
    const buckets = makeBuckets([0, 1000, 2000]);
    const result = mergeSetpoints(buckets, [], 3);
    expect(result.every((r) => r.setpointKw === null)).toBe(true);
    expect(result.map((r) => r.kw)).toEqual([10, 10, 10]);
  });

  it("setpointKw = kw × vcnCount inside the setpoint window", () => {
    const buckets = makeBuckets([0, 5_000, 10_000, 15_000]);
    const blocks = [makeSetpointBlock("sp1", 0, 10_000, 5)];
    const result = mergeSetpoints(buckets, blocks, 4);
    const byT = (t: number) => result.find((r) => r.t === t)!;
    // t=0,5000 inside [0,10000); t=10000,15000 outside
    expect(byT(0).setpointKw).toBe(20); // 5 × 4
    expect(byT(5_000).setpointKw).toBe(20);
    expect(byT(10_000).setpointKw).toBeNull(); // t=10000 is the open end
    expect(byT(15_000).setpointKw).toBeNull();
  });

  it("multiple setpoint blocks produce correct values per window", () => {
    const buckets = makeBuckets([0, 5_000, 10_000, 15_000]);
    const blocks = [
      makeSetpointBlock("sp1", 0, 5_000, 10),     // 10 kW × 2 = 20
      makeSetpointBlock("sp2", 10_000, 20_000, 6), // 6 kW × 2 = 12
    ];
    const result = mergeSetpoints(buckets, blocks, 2);
    const byT = (t: number) => result.find((r) => r.t === t)!;
    expect(byT(0).setpointKw).toBe(20);
    expect(byT(5_000).setpointKw).toBeNull(); // t=5000 is the open end of sp1, not in sp2
    expect(byT(10_000).setpointKw).toBe(12);
    expect(byT(15_000).setpointKw).toBe(12);
  });

  it("adjacent setpoints each produce ≥ 2 non-null setpointKw points", () => {
    // Two back-to-back setpoints: [0, 5000) and [5000, 10000).
    // Without a closing anchor the second window only gets its start=5000
    // boundary point (which resolveKw(5000) returns null for since 5000 is
    // sp1's open end), leaving it with ≤ 1 non-null point and an invisible line.
    const buckets = makeBuckets([0, 5_000, 10_000]);
    const blocks = [
      makeSetpointBlock("sp1", 0, 5_000, 10),    // 10 × 1 = 10
      makeSetpointBlock("sp2", 5_000, 10_000, 6), // 6 × 1 = 6
    ];
    const result = mergeSetpoints(buckets, blocks, 1);
    const sp2Points = result.filter((r) => r.setpointKw === 6);
    expect(sp2Points.length).toBeGreaterThanOrEqual(2);
  });

  it("preserves existing kw values unchanged", () => {
    const buckets = [{ t: 0, kw: 42 }];
    const result = mergeSetpoints(buckets, [], 1);
    expect(result[0].kw).toBe(42);
  });
});

// ─── mergeSiteLimit unit tests (new — D-04, PD-51-19) ─────────────────────────

describe("mergeSiteLimit", () => {
  it("points with kw 30 and a 20 kW step active from t=0 return expectedKw 20 and siteLimitKw 20", () => {
    const chartData = [{ tMs: 0, kw: 30 }];
    const blocks = [siteLimitBlock("sl", 0, 20)];
    const result = mergeSiteLimit(chartData, blocks);
    expect(result[0].siteLimitKw).toBe(20);
    expect(result[0].expectedKw).toBe(20);
  });

  it("PD-51-19 (review finding 51-01 HIGH): a single site-limit block starting at 60s is in force from 0s", () => {
    const chartData = [
      { tMs: 0, kw: 30 },
      { tMs: 30_000, kw: 30 },
      { tMs: 60_000, kw: 30 },
      { tMs: 90_000, kw: 30 },
    ];
    const blocks = [siteLimitBlock("sl", 60_000, 20)];
    const result = mergeSiteLimit(chartData, blocks);
    for (const pt of result) {
      expect(pt.siteLimitKw).toBe(20);
      expect(pt.expectedKw).toBe(20);
    }
  });

  it("two blocks (60s@20kW, 120s@40kW): siteLimitKw 20,20,40 and expectedKw 20,20,30", () => {
    const chartData = [
      { tMs: 0, kw: 30 },
      { tMs: 90_000, kw: 30 },
      { tMs: 150_000, kw: 30 },
    ];
    const blocks = [
      siteLimitBlock("sl1", 60_000, 20),
      siteLimitBlock("sl2", 120_000, 40),
    ];
    const result = mergeSiteLimit(chartData, blocks);
    expect(result.map((r) => r.siteLimitKw)).toEqual([20, 20, 40]);
    expect(result.map((r) => r.expectedKw)).toEqual([20, 20, 30]);
  });

  it("a 0 kW site-limit block produces siteLimitKw 0 (not null) and expectedKw 0 at every point", () => {
    const chartData = [
      { tMs: 0, kw: 30 },
      { tMs: 30_000, kw: 30 },
    ];
    const blocks = [siteLimitBlock("sl", 10_000, 0)];
    const result = mergeSiteLimit(chartData, blocks);
    for (const pt of result) {
      expect(pt.siteLimitKw).toBe(0);
      expect(pt.expectedKw).toBe(0);
    }
  });

  it("with zero site-limit blocks every point has siteLimitKw null and expectedKw === kw", () => {
    const chartData = [
      { tMs: 0, kw: 30 },
      { tMs: 30_000, kw: 42 },
    ];
    const result = mergeSiteLimit(chartData, []);
    expect(result.map((r) => r.siteLimitKw)).toEqual([null, null]);
    expect(result.map((r) => r.expectedKw)).toEqual([30, 42]);
  });
});

// ─── buildPreviewSeries unit tests ─────────────────────────────────────────────

describe("buildPreviewSeries", () => {
  it("returns points in ascending t order carrying kw, expectedKw, siteLimitKw, t, tMs", () => {
    const buckets = [
      { t: 0, kw: 10 },
      { t: 1000, kw: 20 },
    ];
    const blocks = [siteLimitBlock("sl", 0, 15)];
    const result = buildPreviewSeries(buckets, blocks, 1);
    expect(result.map((r) => r.t)).toEqual([0, 1000]);
    for (const pt of result) {
      expect(pt).toHaveProperty("kw");
      expect(pt).toHaveProperty("expectedKw");
      expect(pt).toHaveProperty("siteLimitKw");
      expect(pt).toHaveProperty("tMs");
    }
    expect(result[0].expectedKw).toBe(10);
    expect(result[1].expectedKw).toBe(15);
  });
});

// ─── previewLineSpecs unit tests ───────────────────────────────────────────────

describe("previewLineSpecs", () => {
  it("previewLineSpecs(true) returns three specs with expected dataKeys and names", () => {
    const specs = previewLineSpecs(true);
    expect(specs.map((s) => s.dataKey)).toEqual(["expectedKw", "kw", "siteLimitKw"]);
    expect(specs.map((s) => s.name)).toEqual([
      "Expected if the CSMS follows the limit",
      "Uncurtailed demand",
      "Limit",
    ]);
  });

  it("previewLineSpecs(false) returns only the first two", () => {
    const specs = previewLineSpecs(false);
    expect(specs.map((s) => s.dataKey)).toEqual(["expectedKw", "kw"]);
  });
});
