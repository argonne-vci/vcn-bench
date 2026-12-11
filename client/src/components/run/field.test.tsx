// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Phase 42 plan 07 task 1 — the promoted `Field` / `MissingValue` helpers.
 *
 * The load-bearing test here is the contrast guard. Phase 41 shipped the caption
 * at 70 percent muted-foreground, which measures 3.05:1 in light and 3.75:1 in
 * dark against a 4.5:1 bar. This phase's primary unverified disclosure is styled
 * by that exact class, and a disclosure nobody can read is not a disclosure.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { render, screen } from "@testing-library/react";

import { Field, MissingValue } from "./field";

describe("MissingValue", () => {
  it("renders an em dash with the accessible name and native tooltip", () => {
    render(<MissingValue />);
    const dash = screen.getByLabelText("Not recorded");
    expect(dash).toHaveTextContent("—");
    expect(dash).toHaveAttribute("title", "Not recorded");
  });
});

describe("Field", () => {
  it("renders the label, the value and the optional caption", () => {
    render(<Field label="Site Cap" value="50 kW" caption="min of active schedule" />);
    expect(screen.getByText("Site Cap")).toBeInTheDocument();
    expect(screen.getByText("50 kW")).toBeInTheDocument();
    expect(screen.getByText("min of active schedule")).toBeInTheDocument();
  });

  it("omits the caption element entirely when no caption is given", () => {
    const { container } = render(<Field label="Seed" value="48213" />);
    expect(container.querySelector(".text-\\[11px\\]")).toBeNull();
  });

  it("renders the value in monospace by default and in sans when mono is false", () => {
    const { rerender } = render(<Field label="Seed" value="48213" />);
    expect(screen.getByText("48213").className).toContain("font-mono");

    rerender(<Field label="Operator" value="demo_operator" mono={false} />);
    expect(screen.getByText("demo_operator").className).not.toContain("font-mono");
  });

  it("accepts a React node as the value, so an unset field shows its own em dash", () => {
    render(<Field label="Ticket" value={<MissingValue />} />);
    expect(screen.getByLabelText("Not recorded")).toBeInTheDocument();
  });

  // CONTRAST REGRESSION GUARD — do not delete.
  //
  // A 70-percent muted-foreground fails WCAG AA (3.05:1 light, 3.75:1 dark). The
  // caption must render at FULL muted-foreground opacity. If someone reaches for
  // the opacity modifier again to "calm the caption down", this test bites.
  it("renders the caption at full muted-foreground opacity, never a reduced one", () => {
    render(<Field label="Site Cap" value="50 kW" caption="min of active schedule" />);
    const caption = screen.getByText("min of active schedule");
    expect(caption.className).toContain("text-muted-foreground");
    expect(caption.className).not.toMatch(/text-muted-foreground\/\d+/);
  });
});
