// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for RunSparkline — Phase 50 Plan 09 Task 2 (PD-50-26).
 *
 * Covers:
 * - sparklinePoints() pure mapping (x 0..100, y 0..36, higher kW -> smaller y)
 * - RunSparkline: completed run with samples (limit + metered polylines),
 *   failed/cancelled run (end dot), 404/empty series ("No power recorded"),
 *   active run ("In progress", no request)
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunSparkline, sparklinePoints } from "./run-sparkline";

afterEach(cleanup);

describe("sparklinePoints", () => {
  it("maps x into 0..100 and y into 0..36, with higher kW producing a smaller y", () => {
    const result = sparklinePoints([
      { t: 0, actual: 10, setpoint: 20 },
      { t: 60000, actual: 20, setpoint: 20 },
    ]);
    expect(result.metered).toHaveLength(2);
    expect(result.limit).toHaveLength(2);

    expect(result.metered[0]!.x).toBe(0);
    expect(result.metered[1]!.x).toBe(100);
    expect(result.limit[0]!.x).toBe(0);
    expect(result.limit[1]!.x).toBe(100);

    // actual=10 is half of the max observed (20) -> larger y than actual=20.
    expect(result.metered[0]!.y).toBeGreaterThan(result.metered[1]!.y);
    expect(result.metered[0]!.y).toBeGreaterThanOrEqual(0);
    expect(result.metered[0]!.y).toBeLessThanOrEqual(36);
    expect(result.metered[1]!.y).toBeGreaterThanOrEqual(0);
    expect(result.metered[1]!.y).toBeLessThanOrEqual(36);

    // setpoint is constant at the observed max -> both limit points at y=0.
    expect(result.limit[0]!.y).toBe(0);
    expect(result.limit[1]!.y).toBe(0);

    expect(result.end).toEqual(result.metered[1]);
  });

  it("returns empty arrays and a null end for an empty series", () => {
    expect(sparklinePoints([])).toEqual({ metered: [], limit: [], end: null });
  });
});

function renderWithClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function mockFetchOnce(body: unknown, ok = true, status = 200) {
  global.fetch = vi.fn(() =>
    Promise.resolve({
      ok,
      status,
      json: () => Promise.resolve(body),
    } as Response),
  ) as any;
}

describe("RunSparkline", () => {
  it("renders a dashed limit polyline and a metered polyline for a completed run with samples", async () => {
    mockFetchOnce({
      physics: [],
      meter: [
        { t: 0, actual: 5, setpoint: 10 },
        { t: 60000, actual: 8, setpoint: 10 },
      ],
    });
    const { container } = renderWithClient(<RunSparkline runId="run-aaaaaaaa" status="completed" />);

    await waitFor(() => {
      expect(container.querySelectorAll("polyline")).toHaveLength(2);
    });
    const polylines = container.querySelectorAll("polyline");
    const dashed = Array.from(polylines).find(p => p.getAttribute("stroke-dasharray"));
    expect(dashed).toBeTruthy();
    expect(screen.getByRole("img", { name: /power versus limit for run run-aaaa/i })).toBeInTheDocument();
    // No end dot for a completed run.
    expect(container.querySelector('[data-testid="sparkline-end-dot"]')).toBeNull();
  });

  it("renders the end dot for a failed run", async () => {
    mockFetchOnce({
      physics: [],
      meter: [
        { t: 0, actual: 5, setpoint: 10 },
        { t: 60000, actual: 2, setpoint: 10 },
      ],
    });
    const { container } = renderWithClient(<RunSparkline runId="run-bbbbbbbb" status="failed" />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="sparkline-end-dot"]')).toBeInTheDocument();
    });
  });

  it('renders "No power recorded" on a 404', async () => {
    mockFetchOnce({ error: { code: "NO_TELEMETRY" } }, false, 404);
    renderWithClient(<RunSparkline runId="run-cccccccc" status="completed" />);

    await waitFor(() => {
      expect(screen.getByText("No power recorded")).toBeInTheDocument();
    });
  });

  it('renders "No power recorded" for an empty series', async () => {
    mockFetchOnce({ physics: [], meter: [] });
    renderWithClient(<RunSparkline runId="run-dddddddd" status="completed" />);

    await waitFor(() => {
      expect(screen.getByText("No power recorded")).toBeInTheDocument();
    });
  });

  it('renders "In progress" and makes no request for a running run', () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy as any;
    renderWithClient(<RunSparkline runId="run-eeeeeeee" status="running" />);

    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the physics series when meter is empty", async () => {
    mockFetchOnce({
      physics: [
        { t: 0, actual: 3, setpoint: 10 },
        { t: 60000, actual: 6, setpoint: 10 },
      ],
      meter: [],
    });
    const { container } = renderWithClient(<RunSparkline runId="run-ffffffff" status="completed" />);

    await waitFor(() => {
      expect(container.querySelectorAll("polyline")).toHaveLength(2);
    });
  });
});
