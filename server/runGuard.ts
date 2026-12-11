// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Run Guard
 *
 * Singleton module that tracks the single active run state.
 * Extracted from bridge.ts so both bridge and routes can share the same
 * run state without importing the entire bridge module.
 *
 * This module is the single source of truth for whether a run is active
 * and whether cancellation has been requested.
 */

// ---- Module-level state ----

let activeRunId: string | null = null;
let cancelRequested = false;

// ---- Public API ----

/**
 * Attempt to acquire the run guard for the given run ID.
 * Returns true if acquired, false if a DIFFERENT run already holds it.
 * Resets cancelRequested on a fresh acquire.
 *
 * F006 — re-acquiring the SAME id is a no-op success. This is what lets the
 * run route take the guard synchronously before its first `await` and then
 * hand the same id to `bridge.startRun`, whose own `acquire` would otherwise
 * reject the run the route just reserved. Two calls with the same id mean one
 * run, so admitting the second loses no safety.
 *
 * The re-acquire deliberately does NOT reset `cancelRequested`: a cancel
 * arriving between the route's acquire and startRun's must survive, or the
 * cancel is silently dropped.
 */
export function acquire(runId: string): boolean {
  if (activeRunId === runId) return true;
  if (activeRunId !== null) return false;
  activeRunId = runId;
  cancelRequested = false;
  return true;
}

/**
 * Release the run guard, clearing both activeRunId and cancelRequested.
 * Should be called in the finally block of startRun.
 */
export function release(): void {
  activeRunId = null;
  cancelRequested = false;
}

/**
 * Request cancellation of the active run.
 * Returns true if a run is active (cancel registered), false if no run is active.
 */
export function cancel(): boolean {
  if (activeRunId === null) return false;
  cancelRequested = true;
  return true;
}

/**
 * Returns true if a run is currently active.
 */
export function isActive(): boolean {
  return activeRunId !== null;
}

/**
 * Returns true if cancellation has been requested.
 */
export function isCancelled(): boolean {
  return cancelRequested;
}

/**
 * Returns the active run ID, or null if no run is active.
 */
export function getActiveRunId(): string | null {
  return activeRunId;
}

/**
 * Reset state to initial values. For test cleanup only.
 * Prefixed with underscore to signal internal-only use.
 */
export function _reset(): void {
  activeRunId = null;
  cancelRequested = false;
}
