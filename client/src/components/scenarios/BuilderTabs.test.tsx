// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * BuilderTabs — Phase 51 Plan 06 / Task 1.
 * Tests cover: tablist/tabpanel semantics, arrow-key navigation, PD-51-20
 * keep-mounted/hidden behavior, localStorage persistence and fallback, and
 * readStoredTab's exception/malformed-value handling (review finding 51-06).
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BuilderTabs, readStoredTab, type BuilderTabDef } from "./BuilderTabs.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function UncontrolledInput({ testId }: { testId: string }) {
  return <input data-testid={testId} defaultValue="" />;
}

function makeTabs(overrides: Partial<Record<string, Partial<BuilderTabDef>>> = {}): BuilderTabDef[] {
  const base: BuilderTabDef[] = [
    {
      id: "fleet",
      label: "Fleet",
      count: "10 settings",
      render: () => <div data-testid="fleet-body">Fleet body</div>,
    },
    {
      id: "ev",
      label: "EV models",
      render: () => <UncontrolledInput testId="ev-input" />,
    },
    {
      id: "id",
      label: "Identities",
      render: () => <div data-testid="id-body">Identities body</div>,
    },
    {
      id: "yaml",
      label: "YAML",
      keepMounted: false,
      render: () => <div data-testid="yaml-body">YAML body</div>,
    },
  ];
  return base.map((t) => ({ ...t, ...(overrides[t.id] ?? {}) }));
}

describe("BuilderTabs — tablist/tabpanel semantics", () => {
  it("renders role=tablist with one role=tab per entry, aria-selected on the active one", () => {
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);
    const tablist = screen.getByRole("tablist", { name: /scenario settings/i });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");
  });

  it("every tab's aria-controls resolves to an existing tabpanel labelled by that tab", () => {
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);
    const tabs = screen.getAllByRole("tab");
    for (const tab of tabs) {
      const controls = tab.getAttribute("aria-controls");
      expect(controls).toBeTruthy();
      const panel = document.getElementById(controls!);
      expect(panel).toBeTruthy();
      expect(panel).toHaveAttribute("role", "tabpanel");
      expect(panel).toHaveAttribute("aria-labelledby", tab.id);
    }
  });

  it("ArrowRight/ArrowLeft move selection and focus, wrapping at both ends", async () => {
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);
    const fleetTab = screen.getByRole("tab", { name: /^fleet/i });
    fleetTab.focus();

    await user.keyboard("{ArrowRight}");
    const evTab = screen.getByRole("tab", { name: /ev models/i });
    expect(evTab).toHaveAttribute("aria-selected", "true");
    expect(evTab).toHaveFocus();

    // Wrap backward from Fleet (index 0) to YAML (index 3).
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    const yamlTab = screen.getByRole("tab", { name: /^yaml/i });
    expect(yamlTab).toHaveAttribute("aria-selected", "true");
    expect(yamlTab).toHaveFocus();

    // Wrap forward from YAML (index 3) back to Fleet (index 0).
    await user.keyboard("{ArrowRight}");
    expect(fleetTab).toHaveAttribute("aria-selected", "true");
    expect(fleetTab).toHaveFocus();
  });
});

describe("BuilderTabs — PD-51-20 keep-mounted / hidden behavior", () => {
  it("clicking a tab shows its panel and hides the previous one via the hidden attribute", async () => {
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);

    const fleetPanel = screen.getByTestId("fleet-body").closest('[role="tabpanel"]')!;
    expect(fleetPanel).toBeVisible();

    await user.click(screen.getByRole("tab", { name: /identities/i }));

    expect(fleetPanel).not.toBeVisible();
    const idPanel = screen.getByTestId("id-body").closest('[role="tabpanel"]')!;
    expect(idPanel).toBeVisible();
  });

  it("a keepMounted (default) body keeps its DOM instance and local state across switches", async () => {
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);

    await user.click(screen.getByRole("tab", { name: /ev models/i }));
    const input = screen.getByTestId("ev-input") as HTMLInputElement;
    await user.type(input, "hello");
    expect(input.value).toBe("hello");

    await user.click(screen.getByRole("tab", { name: /^fleet/i }));
    // Still in the DOM (hidden, not unmounted) — same node identity.
    const stillThere = screen.getByTestId("ev-input") as HTMLInputElement;
    expect(stillThere).toBe(input);

    await user.click(screen.getByRole("tab", { name: /ev models/i }));
    expect((screen.getByTestId("ev-input") as HTMLInputElement).value).toBe("hello");
  });

  it("a keepMounted:false body is absent from the DOM while inactive and present while active", async () => {
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" />);

    expect(screen.queryByTestId("yaml-body")).toBeNull();

    await user.click(screen.getByRole("tab", { name: /^yaml/i }));
    expect(screen.getByTestId("yaml-body")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: /^fleet/i }));
    expect(screen.queryByTestId("yaml-body")).toBeNull();
  });
});

describe("BuilderTabs — localStorage persistence", () => {
  it("selecting a tab writes its id to storageKey", async () => {
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" storageKey="test.activeTab" />);
    await user.click(screen.getByRole("tab", { name: /identities/i }));
    expect(localStorage.getItem("test.activeTab")).toBe("id");
  });

  it("on mount, a stored id among the provided tabs is used", () => {
    localStorage.setItem("test.activeTab", "id");
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" storageKey="test.activeTab" />);
    expect(screen.getByRole("tab", { name: /identities/i })).toHaveAttribute("aria-selected", "true");
  });

  it("an unavailable stored id falls back to defaultTab when available", () => {
    localStorage.setItem("test.activeTab", "yaml");
    const tabsWithoutYaml = makeTabs().filter((t) => t.id !== "yaml");
    render(<BuilderTabs tabs={tabsWithoutYaml} defaultTab="fleet" storageKey="test.activeTab" />);
    expect(screen.getByRole("tab", { name: /^fleet/i })).toHaveAttribute("aria-selected", "true");
  });

  it("an unavailable stored id with no defaultTab falls back to the first tab", () => {
    localStorage.setItem("test.activeTab", "yaml");
    const tabsWithoutYaml = makeTabs().filter((t) => t.id !== "yaml");
    render(<BuilderTabs tabs={tabsWithoutYaml} storageKey="test.activeTab" />);
    expect(screen.getByRole("tab", { name: /^fleet/i })).toHaveAttribute("aria-selected", "true");
  });

  it("selecting a tab when setItem throws still switches the tab", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    const user = userEvent.setup();
    render(<BuilderTabs tabs={makeTabs()} defaultTab="fleet" storageKey="test.activeTab" />);
    await user.click(screen.getByRole("tab", { name: /identities/i }));
    expect(screen.getByRole("tab", { name: /identities/i })).toHaveAttribute("aria-selected", "true");
  });
});

describe("readStoredTab", () => {
  const allowed = ["fleet", "ev", "id", "yaml"] as const;

  it("returns null when localStorage.getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readStoredTab("k", allowed)).toBeNull();
  });

  it("returns null for a malformed value", () => {
    localStorage.setItem("k", '{"x":1}');
    expect(readStoredTab("k", allowed)).toBeNull();
    localStorage.setItem("k", "");
    expect(readStoredTab("k", allowed)).toBeNull();
    localStorage.setItem("k", "FLEET");
    expect(readStoredTab("k", allowed)).toBeNull();
  });

  it("returns null for an id not in allowed", () => {
    localStorage.setItem("k", "yaml");
    expect(readStoredTab("k", ["fleet", "ev", "id"])).toBeNull();
  });

  it("returns the id when valid and allowed", () => {
    localStorage.setItem("k", "ev");
    expect(readStoredTab("k", allowed)).toBe("ev");
  });
});
