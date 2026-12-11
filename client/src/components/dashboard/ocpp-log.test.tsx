// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ocpp-log.test.tsx — Phase 49 Plan 06 Task 2 (DASH-01).
 */
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, cleanup, screen, fireEvent, within } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { OcppLog } from "./ocpp-log";
import type { OcppMessage } from "@/types/dashboard";

void React;

afterEach(() => {
  cleanup();
});

function wrap(node: React.ReactNode) {
  return <TooltipProvider>{node}</TooltipProvider>;
}

function ts(offsetSeconds: number): string {
  return new Date(offsetSeconds * 1000).toISOString();
}

function buildMessages(): OcppMessage[] {
  return [
    // 2 issues
    {
      vcnId: "vcn_a",
      direction: "sent",
      messageType: "StatusNotification.req",
      timestamp: ts(1),
      payload: { payload_full: { status: "Unavailable" } },
    },
    {
      vcnId: "vcn_b",
      direction: "received",
      messageType: "Authorize.conf",
      timestamp: ts(2),
      payload: { payload_full: { idTagInfo: { status: "Invalid" } } },
    },
    // 3 profiles (non-issue)
    {
      vcnId: "vcn_a",
      direction: "sent",
      messageType: "SetChargingProfile.req",
      timestamp: ts(3),
      payload: {
        payload_full: {
          csChargingProfiles: { chargingSchedule: { chargingRateUnit: "A", chargingSchedulePeriod: [{ limit: 16 }] } },
        },
      },
    },
    {
      vcnId: "vcn_b",
      direction: "received",
      messageType: "SetChargingProfile.conf",
      timestamp: ts(4),
      payload: { payload_full: { status: "Accepted" } },
    },
    {
      vcnId: "vcn_b",
      direction: "received",
      messageType: "ClearChargingProfile.conf",
      timestamp: ts(5),
      payload: { payload_full: { status: "Accepted" } },
    },
    // 4 meter (non-issue)
    {
      vcnId: "vcn_a",
      direction: "sent",
      messageType: "MeterValues.req",
      timestamp: ts(6),
      payload: { payload_full: { meterValue: [] } },
    },
    {
      vcnId: "vcn_a",
      direction: "sent",
      messageType: "MeterValues.req",
      timestamp: ts(7),
      payload: { payload_full: { meterValue: [] } },
    },
    {
      vcnId: "vcn_b",
      direction: "sent",
      messageType: "MeterValues.req",
      timestamp: ts(8),
      payload: { payload_full: { meterValue: [] } },
    },
    {
      vcnId: "vcn_b",
      direction: "sent",
      messageType: "MeterValues.req",
      timestamp: ts(9),
      payload: { payload_full: { meterValue: [] } },
    },
    // 1 other
    {
      vcnId: "vcn_a",
      direction: "sent",
      messageType: "Heartbeat.req",
      timestamp: ts(10),
      payload: { payload_full: {} },
    },
  ];
}

describe("OcppLog tabs", () => {
  it("counts messages per tab and filters rows on tab click", () => {
    const messages = buildMessages();
    render(wrap(<OcppLog messages={messages} />));

    const tabs = screen.getAllByRole("tab");
    const tabText = tabs.map((t) => t.textContent);
    expect(tabText.some((t) => t === "All10")).toBe(true);
    expect(tabText.some((t) => t === "Issues2")).toBe(true);
    expect(tabText.some((t) => t === "Profiles3")).toBe(true);
    expect(tabText.some((t) => t === "Meter4")).toBe(true);

    const issuesTab = tabs.find((t) => t.textContent === "Issues2")!;
    fireEvent.click(issuesTab);

    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("Warning")).toBeTruthy();
    // Only the 2 issue rows' message types should be present.
    expect(screen.getByText("StatusNotification.req")).toBeTruthy();
    expect(screen.getByText("Authorize.conf")).toBeTruthy();
    expect(screen.queryByText("Heartbeat.req")).toBeNull();
  });
});

describe("OcppLog filter chip", () => {
  it("shows only matching-VCN rows and clears on chip click", () => {
    const messages = buildMessages();
    const onClearFilter = vi.fn();
    render(
      wrap(
        <OcppLog
          messages={messages}
          filterVcnIds={new Set(["vcn_a"])}
          filterLabel="vcn_a"
          onClearFilter={onClearFilter}
        />,
      ),
    );

    expect(screen.queryByText("Authorize.conf")).toBeNull(); // vcn_b-only message filtered out

    const chip = screen.getByRole("button", { name: "Clear filter vcn_a" });
    fireEvent.click(chip);
    expect(onClearFilter).toHaveBeenCalledTimes(1);
  });
});

describe("OcppLog VCN id search", () => {
  it("filters rows by a typed VCN id, independent of the selection filter chip", () => {
    const messages = buildMessages();
    render(wrap(<OcppLog messages={messages} />));

    expect(screen.getByText("Authorize.conf")).toBeTruthy(); // vcn_b, visible before filtering

    const input = screen.getByPlaceholderText("Filter by VCN id…");
    fireEvent.change(input, { target: { value: "vcn_a" } });

    expect(screen.queryByText("Authorize.conf")).toBeNull(); // vcn_b-only message filtered out
    expect(screen.getByText("StatusNotification.req")).toBeTruthy(); // vcn_a message still shown
  });

  it("matches the resolved vcn_<index> display label, not just the raw id", () => {
    const messages = buildMessages();
    render(wrap(<OcppLog messages={messages} vcnLabel={(id) => (id === "vcn_a" ? "vcn_1" : "vcn_2")} />));

    const input = screen.getByPlaceholderText("Filter by VCN id…");
    fireEvent.change(input, { target: { value: "vcn_1" } });

    expect(screen.queryByText("Authorize.conf")).toBeNull(); // vcn_b -> "vcn_2", filtered out
    expect(screen.getByText("StatusNotification.req")).toBeTruthy(); // vcn_a -> "vcn_1", kept
  });
});

describe("OcppLog status line", () => {
  it("renders stopped when isDone", () => {
    render(wrap(<OcppLog messages={buildMessages()} isDone />));
    expect(screen.getByText("stopped")).toBeTruthy();
  });

  it("renders paused with Resume after scrolling away from the newest row, and Resume returns to following", () => {
    const messages = buildMessages();
    render(wrap(<OcppLog messages={messages} />));

    const scrollEl = screen.getByTestId("ocpp-log-scroll");
    Object.defineProperty(scrollEl, "scrollTop", { value: 200, writable: true, configurable: true });
    fireEvent.scroll(scrollEl);

    expect(screen.getByText("paused")).toBeTruthy();
    const resumeButton = screen.getByRole("button", { name: "Resume" });

    fireEvent.click(resumeButton);
    expect(screen.queryByText("paused")).toBeNull();
    expect(screen.getByText(/msg\/s, following/)).toBeTruthy();
  });
});

describe("OcppLog row expand", () => {
  it("expands the JSON payload on row click", () => {
    const messages = buildMessages();
    render(wrap(<OcppLog messages={messages} />));

    const row = screen.getByText("Heartbeat.req").closest("button")!;
    fireEvent.click(row);

    const pre = document.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(within(pre as HTMLElement).getByText(/\{/)).toBeTruthy();
  });
});
