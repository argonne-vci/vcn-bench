// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom

/**
 * login-scope.test.tsx — Plan 47-03 Task 3.
 *
 * Mocks ONLY `ResponsiveContainer` (per research Assumption A2, probed at
 * planning time: Recharts 2.15.2 renders real `.recharts-line-curve` paths
 * in jsdom once the chart has an explicit width/height; ResponsiveContainer
 * itself measures a zero-size jsdom container and renders nothing). Every
 * other Recharts element renders for real, so the DOM assertions below are
 * checking actual Recharts output, not a stand-in.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement }) =>
      React.cloneElement(children, { width: 600, height: 240 } as never),
  };
});

import { LoginScope } from "./login-scope";

function stubMatchMedia(reduced: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduced,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("LoginScope", () => {
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cafSpy: ReturnType<typeof vi.spyOn>;
  let nextRafId: number;

  beforeEach(() => {
    nextRafId = 0;
    // Never invoke the callback: the "populated" assertions below check the
    // component's first synchronous render, not a running animation loop.
    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => {
      nextRafId += 1;
      return nextRafId;
    });
    cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    rafSpy.mockRestore();
    cafSpy.mockRestore();
  });

  describe("populated render (reduce-motion off, animation loop never actually ticks)", () => {
    beforeEach(() => {
      stubMatchMedia(false);
    });

    it("renders no grid nodes and no gradient defs", () => {
      const { container } = render(<LoginScope />);
      expect(container.querySelectorAll(".recharts-cartesian-grid").length).toBe(0);
      expect(container.querySelectorAll("linearGradient").length).toBe(0);
    });

    it("renders exactly 2 line curves: cyan actual, chalk dashed limit, both fill none", () => {
      const { container } = render(<LoginScope />);
      const curves = container.querySelectorAll(".recharts-line-curve");
      expect(curves.length).toBe(2);

      const actualCurve = Array.from(curves).find(
        (curve) => curve.getAttribute("stroke") === "var(--data-primary)",
      );
      const limitCurve = Array.from(curves).find(
        (curve) => curve.getAttribute("stroke") === "var(--data-limit)",
      );
      expect(actualCurve).toBeTruthy();
      expect(limitCurve).toBeTruthy();
      expect(limitCurve?.getAttribute("stroke-dasharray")).toBe("6 4");

      for (const curve of Array.from(curves)) {
        const fill = curve.getAttribute("fill");
        expect(fill === null || fill === "none").toBe(true);
      }
    });

    it("renders y-axis ticks exactly 150/100/50/'0 kW'", () => {
      const { container } = render(<LoginScope />);
      const tickTexts = Array.from(container.querySelectorAll(".recharts-cartesian-axis-tick-value")).map(
        (el) => el.textContent,
      );
      expect(tickTexts.sort()).toEqual(["0 kW", "100", "150", "50"].sort());
    });

    it("renders Limit/Actual/Deviation readouts, each value ending in ' kW'", () => {
      render(<LoginScope />);
      expect(screen.getAllByText("Limit").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Actual").length).toBeGreaterThan(0);
      expect(screen.getByText("Deviation")).toBeInTheDocument();
      expect(screen.getByText(/^105\.0 kW$/)).toBeInTheDocument();
      expect(screen.getByText(/^104\.0 kW$/)).toBeInTheDocument();
      const deviationValues = screen.getAllByText(/^[-+−]?\d+\.\d kW$/);
      // All three readout values (Limit, Actual, Deviation) match the generic
      // "<number> kW" shape; at least the deviation value must be among them.
      expect(deviationValues.length).toBeGreaterThanOrEqual(3);
    });

    it("renders the Limit/Actual/Over limit legend before the plot's svg", () => {
      const { container } = render(<LoginScope />);
      const svg = container.querySelector("svg");
      expect(svg).toBeTruthy();
      // Both "Limit" text nodes (the readout label and the legend item) must
      // precede the plot's svg in document order — the legend sits above the plot.
      const allLegendLabels = screen.getAllByText("Limit");
      for (const label of allLegendLabels) {
        const precedesSvg = !!(svg!.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_PRECEDING);
        expect(precedesSvg).toBe(true);
      }
      expect(screen.getByText("Over limit")).toBeInTheDocument();
    });

    it("renders the ticker with the boot message and no raw-HTML-injected subtree", () => {
      const { container } = render(<LoginScope />);
      expect(screen.getByText(/BootNotification\.conf/)).toBeInTheDocument();

      const tickerGrid = container.querySelector(".pt-2\\.5");
      expect(tickerGrid).toBeTruthy();
      const messageSpans = Array.from(tickerGrid?.querySelectorAll("span") ?? []).filter((span) =>
        span.textContent?.includes("BootNotification"),
      );
      expect(messageSpans.length).toBe(1);
      const messageSpan = messageSpans[0];
      expect(messageSpan.childNodes.length).toBe(1);
      expect(messageSpan.childNodes[0].nodeType).toBe(Node.TEXT_NODE);
    });

    it("carries min-w-0 on both the outer wrapper and the plot wrapper", () => {
      const { container } = render(<LoginScope />);
      const outer = container.firstElementChild;
      expect(outer?.className).toMatch(/\bmin-w-0\b/);
      const plotWrapper = container.querySelector(".relative.flex-1.min-w-0");
      expect(plotWrapper).toBeTruthy();
    });
  });

  describe("reduced motion", () => {
    it("never calls requestAnimationFrame when prefers-reduced-motion is set", () => {
      stubMatchMedia(true);
      render(<LoginScope />);
      expect(rafSpy).not.toHaveBeenCalled();
    });
  });

  describe("full motion", () => {
    it("calls requestAnimationFrame and cancels the last frame id on unmount", () => {
      stubMatchMedia(false);
      const { unmount } = render(<LoginScope />);
      expect(rafSpy).toHaveBeenCalled();
      const lastReturnedId = rafSpy.mock.results[rafSpy.mock.results.length - 1]?.value;
      unmount();
      expect(cafSpy).toHaveBeenCalledWith(lastReturnedId);
    });
  });
});
