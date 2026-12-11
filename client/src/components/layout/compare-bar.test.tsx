// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for CompareBar — v3 sticky selection bar (Phase 50 Plan 09).
 *
 * Covers:
 * - selectionNote() message precedence (hasActive wins, then count bounds)
 * - CompareBar renders nothing at count 0
 * - CompareBar at count >= 1: region, "{N} selected", note, Compare (disabled
 *   unless canCompare), Delete, Clear
 * - Compare/Delete/Clear callbacks
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CompareBar, selectionNote } from "./compare-bar";

afterEach(cleanup);

describe("selectionNote", () => {
  it("count 1, not active -> 'Compare needs 2–4 runs'", () => {
    expect(selectionNote({ count: 1, hasActive: false })).toBe("Compare needs 2–4 runs");
  });

  it("count 5, not active -> 'Compare takes up to 4 runs'", () => {
    expect(selectionNote({ count: 5, hasActive: false })).toBe("Compare takes up to 4 runs");
  });

  it("hasActive -> 'Running runs can't be compared', regardless of count", () => {
    expect(selectionNote({ count: 3, hasActive: true })).toBe("Running runs can't be compared");
    expect(selectionNote({ count: 1, hasActive: true })).toBe("Running runs can't be compared");
  });

  it("count 3, not active -> '' (within the 2-4 compare range)", () => {
    expect(selectionNote({ count: 3, hasActive: false })).toBe("");
  });
});

const noop = () => {};

describe("CompareBar", () => {
  it("renders nothing at count 0", () => {
    const { container } = render(
      <CompareBar count={0} note="" canCompare={false} onClear={noop} onCompare={noop} onDelete={noop} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("region", { name: "Selection actions" })).toBeNull();
  });

  it("at count 1 renders the region with '1 selected', the note, a disabled Compare, Delete and Clear", () => {
    render(
      <CompareBar
        count={1}
        note="Compare needs 2–4 runs"
        canCompare={false}
        onClear={noop}
        onCompare={noop}
        onDelete={noop}
      />,
    );
    const region = screen.getByRole("region", { name: "Selection actions" });
    expect(region).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByText("Compare needs 2–4 runs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compare" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
  });

  it("Compare is enabled at counts 2-4 with canCompare true", () => {
    render(
      <CompareBar count={3} note="" canCompare={true} onClear={noop} onCompare={noop} onDelete={noop} />,
    );
    expect(screen.getByRole("button", { name: "Compare" })).not.toBeDisabled();
  });

  it("clicking Compare calls onCompare", async () => {
    const onCompare = vi.fn();
    render(
      <CompareBar count={3} note="" canCompare={true} onClear={noop} onCompare={onCompare} onDelete={noop} />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Compare" }));
    expect(onCompare).toHaveBeenCalledTimes(1);
  });

  it("clicking Delete calls onDelete", async () => {
    const onDelete = vi.fn();
    render(
      <CompareBar count={2} note="" canCompare={true} onClear={noop} onCompare={noop} onDelete={onDelete} />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("clicking Clear calls onClear", async () => {
    const onClear = vi.fn();
    render(
      <CompareBar count={1} note="" canCompare={false} onClear={onClear} onCompare={noop} onDelete={noop} />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
