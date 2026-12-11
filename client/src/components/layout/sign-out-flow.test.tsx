// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * sign-out-flow.test.tsx — Phase 48 Plan 01 Task 1 (SHELL-03).
 *
 * End-to-end sign-out proof against the REAL AuthProvider, ProtectedRoute,
 * AppShell and LoginPage — only global fetch and LoginPage's chart-backed
 * LoginScope are mocked. RESEARCH Pattern 3 (`await logout(); navigate(...)`)
 * is falsified by the planning-time experiment recorded in 48-01-PLAN.md;
 * this test proves the flushSync-based fix instead: logout always clears
 * auth and runs `afterClear` in the same commit, so ProtectedRoute's
 * unauthenticated redirect never interleaves and LoginPage's mount-time
 * hash check always sees "#signed-out".
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Switch, Route } from "wouter";
import { AuthProvider } from "@/context/auth-context";
import { ProtectedRoute } from "@/components/layout/protected-route";
import { AppShell } from "@/components/layout/app-shell";
import LoginPage from "@/pages/login";

vi.mock("@/components/login/login-scope", () => ({
  LoginScope: () => <div data-testid="login-scope" />,
}));

const AUTH_USER = { id: "u1", username: "demo_operator", orgId: "org1" };

interface FetchMockOptions {
  logoutStatus?: number;
  /** When true, the logout response only resolves once `releaseLogout()` is called. */
  deferLogout?: boolean;
}

function createFetchMock(options: FetchMockOptions = {}) {
  let releaseLogout: (() => void) | undefined;
  const logoutGate = options.deferLogout
    ? new Promise<void>((resolve) => {
        releaseLogout = resolve;
      })
    : Promise.resolve();

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";

    if (url.includes("/api/auth/me") && method === "GET") {
      return new Response(JSON.stringify({ user: AUTH_USER }), { status: 200 });
    }
    if (url.includes("/api/auth/token") && method === "GET") {
      return new Response(JSON.stringify({ token: "test-token" }), { status: 200 });
    }
    if (url.includes("/api/auth/logout") && method === "POST") {
      await logoutGate;
      const status = options.logoutStatus ?? 200;
      return new Response(status < 400 ? "{}" : "logout failed", { status });
    }

    throw new Error(`Unhandled fetch in sign-out-flow.test.tsx: ${method} ${url}`);
  });

  return { fetchMock, releaseLogout: () => releaseLogout?.() };
}

function TestTree() {
  return (
    <AuthProvider>
      <Switch>
        <Route path="/login" component={LoginPage} />
        <Route>
          <ProtectedRoute>
            <AppShell>
              <div>Protected content</div>
            </AppShell>
          </ProtectedRoute>
        </Route>
      </Switch>
    </AuthProvider>
  );
}

async function openAccountMenuAndSignOut(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("navigation", { name: "Primary" });
  const trigger = await screen.findByRole("button", { name: AUTH_USER.username });
  await user.click(trigger);
  await screen.findByRole("menu");
  const signOutItem = await screen.findByRole("menuitem", { name: "Sign out" });
  await user.click(signOutItem);
}

describe("sign-out flow (SHELL-03)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/runs");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Test A: success — lands on Login with the signed-out note, nav gone, URL exact", async () => {
    const { fetchMock } = createFetchMock({ logoutStatus: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<TestTree />);

    await openAccountMenuAndSignOut(user);

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("You've signed out.");

    expect(window.location.pathname).toBe("/login");
    expect(window.location.hash).toBe("#signed-out");
    expect(window.location.search).toBe("");

    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("Test B: no redirect race — history.replaceState is never called with /login?redirect=", async () => {
    const { fetchMock } = createFetchMock({ logoutStatus: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    render(<TestTree />);

    await openAccountMenuAndSignOut(user);
    await screen.findByRole("status");

    const redirectCalls = replaceStateSpy.mock.calls.filter((call) =>
      String(call[2] ?? "").includes("/login?redirect="),
    );
    expect(redirectCalls).toEqual([]);
  });

  it("Test C: failed logout POST — identical outcome, no uncaught rejection", async () => {
    const { fetchMock } = createFetchMock({ logoutStatus: 500 });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const onUnhandledRejection = vi.fn();
    process.on("unhandledRejection", onUnhandledRejection);

    render(<TestTree />);

    await openAccountMenuAndSignOut(user);

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("You've signed out.");
    expect(window.location.pathname).toBe("/login");
    expect(window.location.hash).toBe("#signed-out");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();

    // Give the rejected `logout()` promise a tick to surface as an
    // unhandled rejection if the handler failed to swallow it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onUnhandledRejection).not.toHaveBeenCalled();

    process.off("unhandledRejection", onUnhandledRejection);
  });

  it("Test D: ordering — nothing moves until the logout POST settles", async () => {
    const { fetchMock, releaseLogout } = createFetchMock({ logoutStatus: 200, deferLogout: true });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<TestTree />);

    const nav = await screen.findByRole("navigation", { name: "Primary" });
    const trigger = await screen.findByRole("button", { name: AUTH_USER.username });
    await user.click(trigger);
    const signOutItem = await screen.findByRole("menuitem", { name: "Sign out" });
    await user.click(signOutItem);

    expect(window.location.pathname).toBe("/runs");
    expect(nav).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();

    releaseLogout();

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("You've signed out.");
    expect(window.location.pathname).toBe("/login");
  });
});
