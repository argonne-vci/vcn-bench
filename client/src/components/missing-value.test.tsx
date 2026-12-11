// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * missing-value.test.tsx — Phase 47 Plan 02 Task 1.
 *
 * The shared COPY-01 missing-value primitive: a visible, aria-hidden em dash
 * plus a screen-reader-only "Not available" label, so an empty value never
 * reads to assistive tech as a stray punctuation mark.
 */
import React from "react";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";

import { MissingValue } from "./missing-value";
import { MISSING_DASH } from "@/lib/format";

describe("MissingValue", () => {
  it("renders the aria-hidden em dash and an sr-only 'Not available' label, with the default muted colour", () => {
    const { container } = render(<MissingValue />);
    const dash = container.querySelector('[aria-hidden="true"]');
    expect(dash).toHaveTextContent(MISSING_DASH);

    const srLabel = screen.getByText("Not available");
    expect(srLabel.className).toContain("sr-only");

    const wrapper = srLabel.parentElement;
    expect(wrapper?.className).toContain("text-muted-foreground");
  });

  it("carries a custom className instead of the default muted colour", () => {
    const { container } = render(<MissingValue className="text-text-4" />);
    const wrapper = container.firstElementChild;
    expect(wrapper?.className).toContain("text-text-4");
    expect(wrapper?.className).not.toContain("text-muted-foreground");
  });
});
