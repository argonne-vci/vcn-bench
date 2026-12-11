// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * PhysicsPreviewChart — migrated onto chart-theme.ts in Plan 51-10
 * (PD-51-04). Covers render/loading/error/empty states and the
 * `labelWidth` → Y-axis-width wiring. Line structure (PRIMARY_LINE_PROPS,
 * no grid/legend, one kept-and-themed Tooltip) is asserted from source via
 * the plan's acceptance greps, not by counting Recharts SVG paths or
 * querying Recharts class names (same anti-fragility rule as Plan 51-01,
 * review finding 51-01 LOW).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

void React;

// useContainerWidth relies on ResizeObserver which jsdom doesn't implement.
// Stub it to return a fixed 800px width so the chart always renders in tests.
vi.mock("./useContainerWidth.js", () => ({
  useContainerWidth: () => [{ current: null }, 800],
}));

// Captures the real YAxis's `width` prop so the labelWidth → Y-axis-width
// wiring can be asserted without depending on Recharts' internal SVG
// geometry. The real YAxis (and every other recharts export) still renders.
const captured = vi.hoisted(() => ({ yAxisWidth: undefined as number | undefined }));

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  const RealYAxisUntyped = actual.YAxis as unknown as React.ComponentType<Record<string, unknown>>;
  function MockYAxis(props: Record<string, unknown>) {
    captured.yAxisWidth = props.width as number | undefined;
    return React.createElement(RealYAxisUntyped, props);
  }
  // Recharts' internal child-type matching (generateCategoricalChart) looks
  // up axis children by `displayName` and reads `defaultProps.yAxisId` (0)
  // to key its axis map — without copying both, Recharts can't find a
  // registered YAxis for the Line's implicit yAxisId and throws at mount.
  const realYAxis = actual.YAxis as unknown as { displayName: string; defaultProps: unknown };
  MockYAxis.displayName = realYAxis.displayName;
  MockYAxis.defaultProps = realYAxis.defaultProps;
  return { ...actual, YAxis: MockYAxis };
});

// Import AFTER the mocks so PhysicsPreviewChart picks up the stubbed hook
// and the YAxis passthrough.
const { PhysicsPreviewChart } = await import("./PhysicsPreviewChart.js");

const TIME_RANGE = { start: 0, end: 60_000 };
const POINTS = [
  { t: 0, kw: 10 },
  { t: 30_000, kw: 25 },
  { t: 60_000, kw: 15 },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  captured.yAxisWidth = undefined;
});

describe("PhysicsPreviewChart", () => {
  it("Test 1: renders the panel (svg present) and the 'Aggregate power' legend under 'Power preview'", () => {
    const { container } = render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={POINTS}
          isLoading={false}
          error={null}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(container.querySelector('[data-testid="physics-preview"]')).not.toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Power preview")).toBeTruthy();
    expect(screen.getByText("Aggregate power")).toBeTruthy();
  });

  it("Test 2: isLoading with no points yet renders the chart skeleton", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={undefined}
          isLoading={true}
          error={null}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(screen.getByRole("status", { name: /loading chart/i })).toBeTruthy();
  });

  it("Test 3: an error renders a role=alert message", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={undefined}
          isLoading={false}
          error={new Error("simulated physics preview failure")}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(screen.getByRole("alert").textContent).toMatch(/simulated physics preview failure/);
  });

  it("Test 3b: an error with no message falls back to 'Preview failed'", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={undefined}
          isLoading={false}
          error={new Error("")}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(screen.getByRole("alert").textContent).toMatch(/Preview failed/);
  });

  it("Test 4: no points (and not loading) renders the 'Add blocks' empty state", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={[]}
          isLoading={false}
          error={null}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(screen.getByText(/add blocks to see power preview/i)).toBeTruthy();
  });

  it("Test 5: labelWidth 112 sets the Y-axis width to 112", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={POINTS}
          isLoading={false}
          error={null}
          timeRangeMs={TIME_RANGE}
          labelWidth={112}
        />
      </div>,
    );

    expect(captured.yAxisWidth).toBe(112);
  });

  it("Test 6: an omitted labelWidth defaults the Y-axis width to 190", () => {
    render(
      <div style={{ width: 800, height: 260 }}>
        <PhysicsPreviewChart
          points={POINTS}
          isLoading={false}
          error={null}
          timeRangeMs={TIME_RANGE}
        />
      </div>,
    );

    expect(captured.yAxisWidth).toBe(190);
  });
});
