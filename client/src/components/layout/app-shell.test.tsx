// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * app-shell.test.tsx — Phase 48 Plan 04 Task 2 (SHELL-01 / SHELL-02).
 *
 * Proves, in jsdom, what Plan 48-01's tracer built but did not assert:
 *   - Exactly one nav link is active on every authenticated route (and none
 *     on a 404 / near-miss path), sub-routes rolling up to their section.
 *   - The nav structure (logo, link order, accessible names, D-03 sideways
 *     scroll wrapper) matches the reference.
 *   - D-01: no clock / LIVE / IDLE badge anywhere in the shell.
 *   - The closed account trigger and the open account panel match the
 *     reference spec exactly, now that Task 1's v3-aware cn() lets the v3
 *     overrides survive the shadcn DropdownMenu defaults — including D-02
 *     (host is window.location.host) and the long-host backstop.
 *   - The sign-out wiring contract (success and failed-logout paths) that
 *     sign-out-flow.test.tsx proves end-to-end against real providers is
 *     also exercised here against a mocked useAuth, so this file stands on
 *     its own as the styling + wiring-contract proof for AppShell.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell } from "./app-shell";

const { logoutMock } = vi.hoisted(() => ({ logoutMock: vi.fn() }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    auth: { user: { id: "u1", username: "demo_operator", orgId: "o1" } },
    logout: logoutMock,
  }),
}));

function setRoute(path: string) {
  window.history.replaceState(null, "", path);
}

function renderShell() {
  return render(
    <AppShell>
      <div>content</div>
    </AppShell>,
  );
}

async function openAccountMenu() {
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "demo_operator" });
  await user.click(trigger);
  const menu = await screen.findByRole("menu");
  return { user, trigger, menu };
}

afterEach(() => {
  logoutMock.mockReset();
  window.history.replaceState(null, "", "/runs");
});

describe("AppShell — route matrix (SHELL-01)", () => {
  const NAV_LABELS = ["Live", "Scenarios", "Runs", "Audit packs"] as const;

  const cases: Array<[string, (typeof NAV_LABELS)[number] | null]> = [
    ["/", "Live"],
    ["/dashboard", "Live"],
    ["/runs", "Runs"],
    ["/runs/compare", "Runs"],
    ["/runs/abc", "Runs"],
    ["/scenarios", "Scenarios"],
    ["/scenarios/new", "Scenarios"],
    ["/scenarios/abc", "Scenarios"],
    ["/scenarios/abc/edit", "Scenarios"],
    ["/scenarios/fleet-from-profile", "Scenarios"],
    ["/audit-packs", "Audit packs"],
    ["/no-such-route", null],
    ["/runsx", null],
  ];

  for (const [path, expected] of cases) {
    it(`"${path}" highlights ${expected ?? "nothing"}`, () => {
      setRoute(path);
      renderShell();
      const nav = screen.getByRole("navigation", { name: "Primary" });

      const linksByLabel = Object.fromEntries(
        NAV_LABELS.map((label) => [label, within(nav).getByRole("link", { name: label })]),
      ) as Record<(typeof NAV_LABELS)[number], HTMLElement>;

      for (const label of NAV_LABELS) {
        const link = linksByLabel[label];
        if (label === expected) {
          expect(link).toHaveAttribute("aria-current", "page");
          expect(link).toHaveClass("text-text-1");
        } else {
          expect(link).not.toHaveAttribute("aria-current");
          expect(link.className).not.toMatch(/(?<!hover:)\btext-text-\d\b/);
          expect(link).toHaveClass("hover:text-text-1");
        }
      }
    });
  }
});

describe("AppShell — nav structure", () => {
  it("links in order with the expected accessible names", () => {
    setRoute("/");
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const links = within(nav).getAllByRole("link");
    const names = links.map((l) => l.textContent?.trim());
    expect(names).toEqual(["VCN Bench", "Live", "Scenarios", "Runs", "Audit packs"]);
  });

  it("VCN Bench logo link targets /runs and renders the mark svg", () => {
    setRoute("/");
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const logoLink = within(nav).getByRole("link", { name: "VCN Bench" });
    expect(logoLink).toHaveAttribute("href", "/runs");
    const svg = logoLink.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("viewBox", "0 0 32 32");
    expect(svg).toHaveAttribute("width", "28");
  });

  it("links wrapper carries overflow-x-auto, min-w-0 and text-text-4 (D-03)", () => {
    setRoute("/");
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const linksWrapper = within(nav).getByRole("link", { name: "Live" }).parentElement as HTMLElement;
    expect(linksWrapper).toHaveClass("overflow-x-auto", "min-w-0", "text-text-4");
  });

  it("nav carries h-16, border-b, border-line-1, bg-bg-page", () => {
    setRoute("/");
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav).toHaveClass("h-16", "border-b", "border-line-1", "bg-bg-page");
  });

  it("nav contains no heading element", () => {
    setRoute("/");
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).queryByRole("heading")).toBeNull();
  });
});

describe("AppShell — D-01: no clock or run-status badge", () => {
  it("renders no LIVE/IDLE text and no HH:MM:SS clock text", () => {
    setRoute("/");
    renderShell();
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toMatch(/\b(LIVE|IDLE)\b/);
    expect(bodyText).not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
  });
});

describe("AppShell — route-change announcer", () => {
  // Every routed page renders its own real <h1> (A11Y-01 /
  // copy-rules.shell.test.ts) — the shell itself must never also render one,
  // or a page would carry two. It still announces the route change for
  // screen readers via a non-heading live region.
  it.each([
    ["/", "Live Dashboard"],
    ["/runs/abc", "Run Detail"],
    ["/runs/compare", "Compare Runs"],
    ["/scenarios/fleet-from-profile", "Fleet From Profile"],
    ["/runs", "Run History"],
    ["/scenarios", "Scenarios"],
    ["/audit-packs", "Audit Packs"],
    ["/scenarios/new", "New Scenario"],
    ["/scenarios/abc", "Scenario Detail"],
    ["/scenarios/abc/edit", "Edit Scenario"],
  ])("on %s the shell renders no h1, only an sr-only announcer reading %j", (path, title) => {
    setRoute(path);
    renderShell();
    expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
    const announcer = screen.getByTestId("route-announcer");
    expect(announcer).toHaveClass("sr-only");
    expect(announcer).toHaveTextContent(title);
  });

  it("the announcer lives inside main#main-content", () => {
    setRoute("/");
    renderShell();
    const main = document.getElementById("main-content");
    expect(main).not.toBeNull();
    expect(within(main as HTMLElement).getByTestId("route-announcer")).toBeInTheDocument();
  });

  it("the Skip to content link targets #main-content", () => {
    setRoute("/");
    renderShell();
    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip).toHaveAttribute("href", "#main-content");
  });
});

describe("AppShell — closed account trigger", () => {
  it("renders a button named 'demo_operator' with the reference classes and chevron", () => {
    setRoute("/");
    renderShell();
    const trigger = screen.getByRole("button", { name: "demo_operator" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveClass(
      "text-text-3",
      "hover:text-text-1",
      "hover:bg-surface-3",
      "data-[state=open]:bg-surface-3",
      "h-10",
      "px-2.5",
      "-mr-2.5",
    );
    const svg = trigger.querySelector('svg[aria-hidden="true"]');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("viewBox", "0 0 10 6");
    const path = svg?.querySelector("path");
    expect(path).toHaveAttribute("d", "M1 1L5 5L9 1");
  });
});

describe("AppShell — open account panel", () => {
  it("expands aria-expanded and matches the reference panel classes", async () => {
    setRoute("/");
    renderShell();
    const { trigger, menu } = await openAccountMenu();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(menu).toHaveClass("w-[240px]", "rounded-panel", "border-line-3", "bg-surface-3", "p-1.5", "shadow-none");
    expect(menu.className).not.toMatch(/\brounded-md\b/);
    expect(menu.className).not.toMatch(/\bbg-popover\b/);
    expect(menu.className).not.toMatch(/\bshadow-md\b/);
    expect(menu.className).not.toMatch(/\brounded-sm\b/);
  });

  it("shows the username and 'Signed in to <host>' with host in font-mono equal to window.location.host (D-02)", async () => {
    setRoute("/");
    renderShell();
    const { menu } = await openAccountMenu();
    expect(within(menu).getByText("demo_operator")).toBeInTheDocument();
    expect(menu).toHaveTextContent("Signed in to");
    const hostEl = menu.querySelector(".font-mono");
    expect(hostEl).not.toBeNull();
    expect(hostEl?.textContent).toBe(window.location.host);
  });

  it("long-host backstop: the host element carries [overflow-wrap:anywhere]", async () => {
    setRoute("/");
    renderShell();
    const { menu } = await openAccountMenu();
    const hostEl = menu.querySelector(".font-mono");
    expect(hostEl).toHaveClass("[overflow-wrap:anywhere]");
  });

  it("the label block carries font-normal, not font-semibold", async () => {
    setRoute("/");
    renderShell();
    const { menu } = await openAccountMenu();
    const label = menu.querySelector(".font-normal");
    expect(label).not.toBeNull();
    expect(label?.className).not.toMatch(/\bfont-semibold\b/);
  });

  it("the separator carries bg-line-2", async () => {
    setRoute("/");
    renderShell();
    const { menu } = await openAccountMenu();
    const separator = within(menu).getByRole("separator");
    expect(separator).toHaveClass("bg-line-2");
  });

  it("exactly one 'Sign out' menuitem with the reference classes", async () => {
    setRoute("/");
    renderShell();
    const { menu } = await openAccountMenu();
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Sign out");
    expect(items[0]).toHaveClass("h-10", "px-3", "rounded-control", "text-fs-label", "text-text-1");
    expect(items[0].className).not.toMatch(/\btext-sm\b/);
    expect(items[0].className).not.toMatch(/\brounded-sm\b/);
  });
});

describe("AppShell — sign-out wiring contract", () => {
  it("selecting Sign out calls logout once with a function afterClear, which navigates to /login#signed-out", async () => {
    setRoute("/runs");
    logoutMock.mockImplementation(async (opts?: { afterClear?: () => void }) => {
      opts?.afterClear?.();
    });
    renderShell();
    const { user } = await openAccountMenu();
    const item = screen.getByRole("menuitem", { name: "Sign out" });
    await user.click(item);

    expect(logoutMock).toHaveBeenCalledTimes(1);
    const callArg = logoutMock.mock.calls[0]?.[0];
    expect(typeof callArg?.afterClear).toBe("function");

    await waitFor(() => {
      expect(window.location.pathname).toBe("/login");
      expect(window.location.hash).toBe("#signed-out");
    });
  });

  it("error contract: a rejecting logout (after calling afterClear) produces no unhandled rejection and the same URL", async () => {
    setRoute("/runs");
    logoutMock.mockImplementation(async (opts?: { afterClear?: () => void }) => {
      opts?.afterClear?.();
      throw new Error("logout failed");
    });
    const onUnhandledRejection = vi.fn();
    process.on("unhandledRejection", onUnhandledRejection);

    renderShell();
    const { user } = await openAccountMenu();
    const item = screen.getByRole("menuitem", { name: "Sign out" });
    await user.click(item);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/login");
      expect(window.location.hash).toBe("#signed-out");
    });

    // Give the rejected `logout()` promise a tick to surface as an
    // unhandled rejection if handleSignOut's catch failed to swallow it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onUnhandledRejection).not.toHaveBeenCalled();

    process.off("unhandledRejection", onUnhandledRejection);
  });
});
