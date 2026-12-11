// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * trackGeometry — geometry unit tests at the two label-column widths the
 * timeline supports (190px desktop default, 112px phone breakpoint) plus
 * the narrow-container degenerate case. Pure module, no DOM needed — runs
 * in the plain node environment (vitest.config.ts does not collect
 * `client/src/components/**\/*.test.ts`, hence `.test.tsx` here even though
 * nothing in this file is JSX).
 */
import { describe, it, expect } from "vitest";
import { trackGeometry } from "./trackGeometry";

describe("trackGeometry at labelWidth 190", () => {
  const rect = { left: 10, width: 1000 };
  const geom = trackGeometry(rect, 190);

  it("computes trackLeft and trackWidth", () => {
    expect(geom.trackLeft).toBe(200);
    expect(geom.trackWidth).toBe(810);
  });

  it("fractionAt the track edges is 0 and 1", () => {
    expect(geom.fractionAt(200)).toBeCloseTo(0, 10);
    expect(geom.fractionAt(1010)).toBeCloseTo(1, 10);
  });

  it("fractionAt a point left of the track is negative", () => {
    expect(geom.fractionAt(150)).toBeLessThan(0);
  });

  it("timeAt the track midpoint is the view midpoint", () => {
    expect(geom.timeAt(605, { start: 0, end: 60_000 })).toBeCloseTo(30_000, 5);
  });
});

describe("trackGeometry at labelWidth 112", () => {
  const rect = { left: 10, width: 1000 };
  const geom = trackGeometry(rect, 112);

  it("computes trackLeft and trackWidth", () => {
    expect(geom.trackLeft).toBe(122);
    expect(geom.trackWidth).toBe(888);
  });

  it("fractionAt the track edges is 0 and 1", () => {
    expect(geom.fractionAt(122)).toBeCloseTo(0, 10);
    expect(geom.fractionAt(1010)).toBeCloseTo(1, 10);
  });

  it("fractionAt a point left of the track is negative", () => {
    expect(geom.fractionAt(50)).toBeLessThan(0);
  });

  it("timeAt the track midpoint is the view midpoint", () => {
    expect(geom.timeAt(566, { start: 0, end: 60_000 })).toBeCloseTo(30_000, 5);
  });
});

describe("trackGeometry degenerate case: container narrower than the label column", () => {
  it("returns trackWidth 0 and fractionAt NaN regardless of clientX", () => {
    const geom = trackGeometry({ left: 0, width: 100 }, 190);
    expect(geom.trackWidth).toBe(0);
    expect(Number.isNaN(geom.fractionAt(50))).toBe(true);
    expect(Number.isNaN(geom.fractionAt(0))).toBe(true);
  });

  it("returns trackWidth 0 when width equals labelWidth exactly", () => {
    const geom = trackGeometry({ left: 0, width: 190 }, 190);
    expect(geom.trackWidth).toBe(0);
    expect(Number.isNaN(geom.fractionAt(10))).toBe(true);
  });
});
