// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  useViewportWidth,
  PHONE_BELOW,
  NARROW_BELOW,
  TABLET_BELOW,
  WIDE_FROM,
} from "./useViewportWidth";

function setInnerWidth(value: number) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useViewportWidth", () => {
  it("returns window.innerWidth initially", () => {
    setInnerWidth(1024);
    const { result } = renderHook(() => useViewportWidth());
    expect(result.current).toBe(1024);
  });

  it("updates after setting innerWidth and dispatching resize", () => {
    setInnerWidth(1024);
    const { result } = renderHook(() => useViewportWidth());
    act(() => {
      setInnerWidth(500);
      window.dispatchEvent(new Event("resize"));
    });
    expect(result.current).toBe(500);
  });

  it("removes the same resize listener it added, on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderHook(() => useViewportWidth());

    const resizeCall = addSpy.mock.calls.find((call) => call[0] === "resize");
    expect(resizeCall).toBeDefined();
    const handler = resizeCall?.[1];

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("resize", handler);
  });

  it("exports the four shared numeric cutoffs", () => {
    expect(PHONE_BELOW).toBe(640);
    expect(NARROW_BELOW).toBe(760);
    expect(TABLET_BELOW).toBe(1024);
    expect(WIDE_FROM).toBe(1180);
  });
});
