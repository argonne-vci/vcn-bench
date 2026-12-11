// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * error-boundary.test.tsx — F025.
 *
 * The bug being guarded: before this component existed there was no boundary
 * anywhere in `client/src`, so any render throw unmounted the tree and left a
 * blank page. Each test below fails without the component.
 *
 *   A: a throwing child is contained; the fallback renders instead of nothing
 *   B: siblings outside the boundary keep rendering (section variant)
 *   C: "Try again" clears the error and re-renders a now-healthy child
 *   D: a location change clears the error (RouteErrorBoundary)
 *   E: a healthy tree is passed through untouched
 */
import React from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { Router, useLocation } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { ErrorBoundary, RouteErrorBoundary } from "./error-boundary";

void React;

let consoleError: ReturnType<typeof vi.spyOn>;

// React re-throws every caught error so `window.onerror` still sees it. jsdom
// then prints the whole stack, which buries the actual test output — five
// deliberate throws produced ~60 lines of noise. Swallow them here only.
const swallowWindowError = (e: ErrorEvent) => e.preventDefault();

beforeEach(() => {
  // React logs every caught error; the boundary logs the component stack too.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  window.addEventListener("error", swallowWindowError);
});

afterEach(() => {
  window.removeEventListener("error", swallowWindowError);
  cleanup();
  vi.restoreAllMocks();
});

function Boom({ shouldThrow = true }: { shouldThrow?: boolean }) {
  if (shouldThrow) throw new Error("kaboom from render");
  return <p>recovered content</p>;
}

describe("ErrorBoundary (F025)", () => {
  it("A: contains a throwing child and shows the message instead of a blank page", () => {
    render(
      <Router hook={memoryLocation().hook}>
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>
      </Router>,
    );

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    expect(screen.getByText("kaboom from render")).toBeTruthy();
    expect(consoleError).toHaveBeenCalled();
  });

  it("B: section variant leaves the rest of the page alone", () => {
    render(
      <Router hook={memoryLocation().hook}>
        <div>
          <p>sibling survives</p>
          <ErrorBoundary variant="section" title="Charts failed">
            <Boom />
          </ErrorBoundary>
        </div>
      </Router>,
    );

    expect(screen.getByText("sibling survives")).toBeTruthy();
    expect(screen.getByText("Charts failed")).toBeTruthy();
    // The page-level affordance must not appear on a section fallback.
    expect(screen.queryByText("Go to dashboard")).toBeNull();
  });

  it("C: Try again clears the error and re-renders a healthy child", () => {
    function Flaky() {
      // Throws on the first render only, so the retry has something to show.
      const [tries, setTries] = React.useState(0);
      return (
        <ErrorBoundary variant="section" onReset={() => setTries(tries + 1)}>
          <Boom shouldThrow={tries === 0} />
        </ErrorBoundary>
      );
    }

    render(
      <Router hook={memoryLocation().hook}>
        <Flaky />
      </Router>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();

    fireEvent.click(screen.getByText("Try again"));

    expect(screen.getByText("recovered content")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("D: navigating clears the error — the user is not stranded on the fallback", () => {
    const { hook, navigate } = memoryLocation({ path: "/runs/abc" });

    // Only the crashing route throws. Without the resetKey the fallback would
    // still be on screen after the navigation, which is the stranding this
    // guards against.
    function Page() {
      const [location] = useLocation();
      return <Boom shouldThrow={location === "/runs/abc"} />;
    }

    render(
      <Router hook={hook}>
        <RouteErrorBoundary>
          <Page />
        </RouteErrorBoundary>
      </Router>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();

    act(() => { navigate("/runs"); });

    expect(screen.getByText("recovered content")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("E: a healthy tree renders untouched", () => {
    render(
      <Router hook={memoryLocation().hook}>
        <ErrorBoundary>
          <p>all good</p>
        </ErrorBoundary>
      </Router>,
    );

    expect(screen.getByText("all good")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
