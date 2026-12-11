// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, afterEach } from "vitest";
import {
  acquire,
  release,
  cancel,
  isActive,
  isCancelled,
  getActiveRunId,
  _reset,
} from "./runGuard.js";

// Reset guard state after each test to prevent state leaks
afterEach(() => {
  _reset();
});

describe("runGuard", () => {
  it("isActive returns false when no run is active", () => {
    expect(isActive()).toBe(false);
  });

  it("getActiveRunId returns null when no run is active", () => {
    expect(getActiveRunId()).toBeNull();
  });

  it("isCancelled returns false initially", () => {
    expect(isCancelled()).toBe(false);
  });

  it("acquire returns true when no run is active", () => {
    expect(acquire("run-1")).toBe(true);
    expect(isActive()).toBe(true);
    expect(getActiveRunId()).toBe("run-1");
  });

  it("acquire returns false when a run is already active", () => {
    acquire("run-1");
    expect(acquire("run-2")).toBe(false);
    // Existing run is still active
    expect(getActiveRunId()).toBe("run-1");
  });

  it("release clears activeRunId and cancelRequested", () => {
    acquire("run-1");
    cancel();
    release();
    expect(isActive()).toBe(false);
    expect(getActiveRunId()).toBeNull();
    expect(isCancelled()).toBe(false);
  });

  it("cancel returns false when no run is active", () => {
    expect(cancel()).toBe(false);
  });

  it("cancel returns true when a run is active", () => {
    acquire("run-1");
    expect(cancel()).toBe(true);
    expect(isCancelled()).toBe(true);
  });

  it("isCancelled is false after acquire (resets on acquire)", () => {
    acquire("run-1");
    cancel();
    release();
    acquire("run-2");
    expect(isCancelled()).toBe(false);
  });

  it("isCancelled is false after release", () => {
    acquire("run-1");
    cancel();
    release();
    expect(isCancelled()).toBe(false);
  });

  it("acquire works again after release", () => {
    acquire("run-1");
    release();
    expect(acquire("run-2")).toBe(true);
    expect(getActiveRunId()).toBe("run-2");
  });

  it("double-cancel is idempotent (returns true both times)", () => {
    acquire("run-1");
    expect(cancel()).toBe(true);
    expect(cancel()).toBe(true);
    expect(isCancelled()).toBe(true);
  });
});
