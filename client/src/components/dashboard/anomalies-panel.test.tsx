// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * anomalies-panel.test.tsx — Phase 49 Plan 06 Task 1 (DASH-01).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import { AnomaliesPanel } from "./anomalies-panel";
import type { Anomaly } from "@/lib/anomalies";

void React;

afterEach(() => {
  cleanup();
});

function makeAnomalies(count: number): Anomaly[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `vcn:${i}`,
    label: `vcn_${i}`,
    tone: i % 2 === 0 ? "fail" : "warn",
    what: i % 2 === 0 ? "Faulted" : "Offline",
    detail: `detail ${i}`,
    atS: i,
    target: { kind: "vcn", vcnId: `vcn_${i}` },
  }));
}

describe("AnomaliesPanel", () => {
  it("renders at most 6 row buttons with a '+N more' toggle for 8 anomalies", () => {
    const anomalies = makeAnomalies(8);
    render(<AnomaliesPanel anomalies={anomalies} isDone={false} />);

    const rowButtons = anomalies
      .slice(0, 6)
      .map((a) => screen.getByRole("button", { name: `${a.what}: ${a.label}, ${a.detail}` }));
    expect(rowButtons).toHaveLength(6);

    const moreButton = screen.getByRole("button", { name: "+2 more" });
    fireEvent.click(moreButton);

    for (const a of anomalies) {
      expect(screen.getByRole("button", { name: `${a.what}: ${a.label}, ${a.detail}` })).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
  });

  it("renders 'Nothing needs attention.' when there are no anomalies", () => {
    render(<AnomaliesPanel anomalies={[]} isDone={false} />);
    expect(screen.getByText("Nothing needs attention.")).toBeTruthy();
    expect(screen.getByText("none")).toBeTruthy();
  });

  it("calls onPick with the clicked anomaly", () => {
    const anomalies = makeAnomalies(1);
    const onPick = vi.fn();
    render(<AnomaliesPanel anomalies={anomalies} isDone={false} onPick={onPick} />);

    const button = screen.getByRole("button", {
      name: `${anomalies[0].what}: ${anomalies[0].label}, ${anomalies[0].detail}`,
    });
    fireEvent.click(button);

    expect(onPick).toHaveBeenCalledWith(anomalies[0]);
  });

  it("renders the done-state count wording", () => {
    const anomalies = makeAnomalies(3);
    render(<AnomaliesPanel anomalies={anomalies} isDone={true} />);
    expect(screen.getByText("3 recorded")).toBeTruthy();
  });
});
