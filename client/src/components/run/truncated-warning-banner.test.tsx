// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import React from "react";
import { render, screen } from "@testing-library/react";
import { TruncatedWarningBanner } from "./truncated-warning-banner";

describe("TruncatedWarningBanner", () => {
  it("renders D-03 title and body copy with no label", () => {
    render(<TruncatedWarningBanner />);
    expect(screen.getByText("Showing first 50,000 events")).toBeInTheDocument();
    expect(screen.getByText("Large run was truncated. Charts may be incomplete.")).toBeInTheDocument();
  });

  it("renders the label-prefixed title when label prop is provided", () => {
    render(<TruncatedWarningBanner label="Fleet DR Scenario" />);
    expect(screen.getByText("Fleet DR Scenario: Showing first 50,000 events")).toBeInTheDocument();
  });

  it("applies amber Pattern A classes and renders an AlertTriangle SVG icon", () => {
    render(<TruncatedWarningBanner />);
    const root = screen.getByTestId("truncated-warning-banner");
    expect(root.className).toContain("border-amber-500/40");
    // AlertTriangle is rendered as an SVG element inside the banner
    const svg = root.querySelector("svg");
    expect(svg).not.toBeNull();
  });
});
