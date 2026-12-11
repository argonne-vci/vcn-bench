// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// @testing-library/react auto-cleanup requires a global `afterEach`, but
// vitest.config.ts has `globals: false`. Register cleanup explicitly so
// React trees (including Radix UI portals) are removed between tests.
afterEach(() => {
  cleanup();
});

// ─── jsdom polyfills ─────────────────────────────────────────────────────────
// Radix UI primitives (ScrollArea, Select, DropdownMenu, etc.) read
// ResizeObserver during layout effects; jsdom does not implement it.
// Without this stub, mounting any Radix scroll-aware component crashes
// the test with "ResizeObserver is not defined".
//
// Plan 15-08 / Task 2: FleetEvModelPicker uses ScrollArea for the model
// browser + per-VCN list and would otherwise be untestable in jsdom.
// Radix UI Select (and other pointer-aware primitives) calls hasPointerCapture /
// setPointerCapture / releasePointerCapture on DOM elements. jsdom does not
// implement these APIs, causing "target.hasPointerCapture is not a function"
// errors when simulating pointer events (e.g., clicking a Select trigger).
//
// Also polyfill scrollIntoView, which Radix SelectContent calls on the active
// item when the dropdown opens.
//
// Guard with typeof Element to avoid ReferenceError in Node (non-jsdom) test
// environments where Element is not defined.
if (typeof Element !== "undefined") {
  if (typeof Element.prototype.hasPointerCapture !== "function") {
    Element.prototype.hasPointerCapture = function () { return false; };
  }
  if (typeof Element.prototype.setPointerCapture !== "function") {
    Element.prototype.setPointerCapture = function () {};
  }
  if (typeof Element.prototype.releasePointerCapture !== "function") {
    Element.prototype.releasePointerCapture = function () {};
  }
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = function () {};
  }
}

if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
}
