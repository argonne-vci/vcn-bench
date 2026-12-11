// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Login — v3 reskin (LOGIN-01 / A11Y-01 / COPY-01 / DSYS-03), Phase 47 Plan 09.
 *
 * Task 1 covers structure: one real h1 ("Sign in"), the headline panel with
 * the (mocked) chart-theme-backed LoginScope, the "VCN Bench" wordmark as a
 * plain span, real-button-only interactive markup, and the password toggle's
 * two states. Task 2 extends this file with busy/error/signed-out states.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const login = vi.fn();

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ login, auth: { user: null } }),
}));

vi.mock("@/components/login/login-scope", () => ({
  LoginScope: () => <div data-testid="login-scope" />,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function renderLogin() {
  const { default: LoginPage } = await import("./login");
  return render(<LoginPage />);
}

describe("Login structure (Task 1)", () => {
  it("has exactly one h1, reading 'Sign in'", async () => {
    await renderLogin();
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent("Sign in");
  });

  it("renders the headline as a non-heading element", async () => {
    await renderLogin();
    expect(
      screen.queryByRole("heading", { name: /Benchmark a Load Management System/i }),
    ).toBeNull();
    const headline = screen.getByText("Benchmark a Load Management System");
    expect(headline.tagName).toBe("P");
  });

  it("renders 'VCN Bench' as a span: once in the headline panel, plus a mobile-only lockup above 'Sign in'", async () => {
    await renderLogin();
    const matches = screen.getAllByText("VCN Bench");
    expect(matches).toHaveLength(2);
    for (const match of matches) {
      expect(match.tagName).toBe("SPAN");
    }
    // Exactly one of the two carries md:hidden (the phone-only lockup above the form);
    // the headline-panel lockup is always visible and never carries it.
    const mobileOnlyCount = matches.filter((match) => match.closest(".md\\:hidden")).length;
    expect(mobileOnlyCount).toBe(1);
  });

  it("removes legacy copy and never says cap/setpoint", async () => {
    await renderLogin();
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/Real-Time Flexible Load Validation Platform/);
    expect(text).not.toMatch(/Welcome back/);
    expect(text).not.toMatch(/Sign in to your account/);
    expect(text).not.toMatch(/\bcaps?\b/i);
    expect(text).not.toMatch(/\bsetpoints?\b/i);
  });

  it("renders the mocked LoginScope inside the headline panel", async () => {
    await renderLogin();
    expect(screen.getByTestId("login-scope")).toBeInTheDocument();
  });

  it("has no elements with an explicit role=button — every clickable is a real button", async () => {
    const { container } = await renderLogin();
    const explicitRoleButtons = container.querySelectorAll('[role="button"]');
    expect(explicitRoleButtons).toHaveLength(0);
    const buttons = container.querySelectorAll("button");
    buttons.forEach((button) => {
      expect(button).toBeInstanceOf(HTMLButtonElement);
    });
  });

  it("the password toggle starts hidden and flips to revealed on click, keyboard reachable", async () => {
    const user = userEvent.setup();
    await renderLogin();

    const toggle = screen.getByRole("button", { name: "Show password" });
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle).toHaveTextContent("Show");
    expect(toggle.tabIndex).not.toBe(-1);

    const passwordInput = screen.getByPlaceholderText("Password");
    expect(passwordInput).toHaveAttribute("type", "password");

    await user.click(toggle);

    const revealedToggle = screen.getByRole("button", { name: "Hide password" });
    expect(revealedToggle).toHaveTextContent("Hide");
    expect(passwordInput).toHaveAttribute("type", "text");
  });

  it("the submit button reads 'Sign in'", async () => {
    await renderLogin();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("the username input sits in the 376px-max column with the long-text backstop classes", async () => {
    await renderLogin();
    const usernameInput = screen.getByPlaceholderText("demo_operator");
    expect(usernameInput.className).toContain("w-full");
    expect(usernameInput.className).toContain("min-w-0");
    expect(usernameInput.closest(".max-w-\\[376px\\]")).not.toBeNull();
  });
});

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByPlaceholderText("demo_operator"), "demo_operator");
  await user.type(screen.getByPlaceholderText("Password"), "wrongpass");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("Login states (Task 2)", () => {
  afterEach(() => {
    window.location.hash = "";
  });

  it("busy: disables the submit button and relabels it 'Signing in…' while pending", async () => {
    const user = userEvent.setup();
    login.mockImplementation(() => new Promise(() => {}));
    await renderLogin();

    await fillAndSubmit(user);

    await waitFor(() => {
      const button = screen.getByRole("button", { name: "Signing in…" });
      expect(button).toBeDisabled();
    });
  });

  it("401 error: shows the credentials callout and marks both inputs invalid", async () => {
    const user = userEvent.setup();
    login.mockRejectedValue(new Error("401: Unauthorized"));
    await renderLogin();

    await fillAndSubmit(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Username or password is incorrect.");
    expect(alert).toHaveTextContent("Check both and try again. Ask your admin if you've lost access.");

    const usernameInput = screen.getByPlaceholderText("demo_operator");
    const passwordInput = screen.getByPlaceholderText("Password");
    expect(usernameInput.className).toContain("border-status-fail");
    expect(usernameInput).toHaveAttribute("aria-invalid", "true");
    expect(passwordInput.className).toContain("border-status-fail");
    expect(passwordInput).toHaveAttribute("aria-invalid", "true");

    expect(screen.queryByRole("status")).toBeNull();
  });

  it("other error: shows the generic sign-in-failed callout", async () => {
    const user = userEvent.setup();
    login.mockRejectedValue(new Error("500"));
    await renderLogin();

    await fillAndSubmit(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Sign-in failed.");
    expect(alert).toHaveTextContent("The server did not respond. Try again in a moment.");
  });

  it("signed-out: renders the neutral note exactly when the hash is literally #signed-out", async () => {
    window.location.hash = "#signed-out";
    await renderLogin();

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("You've signed out.");
  });

  it("signed-out: a hash carrying markup renders no status note and no injected element", async () => {
    window.location.hash = "#signed-out<img src=x>";
    await renderLogin();

    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
  });
});
