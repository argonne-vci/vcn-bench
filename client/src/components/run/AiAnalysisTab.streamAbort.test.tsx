// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * F085 — the AI chat stream must stop when the tab goes away.
 *
 * Radix `TabsContent` unmounts inactive content, and `run-detail.tsx` wraps this
 * tab in a plain `<TabsContent value="ai">` with no `forceMount`. So switching
 * off the AI tab mid-stream used to leave the `while (true)` reader loop running
 * to completion: the SSE connection stayed open and the model kept generating
 * tokens for output nobody would ever see.
 *
 * These assert on the AbortSignal the component hands to `fetch` — that is the
 * actual contract with the network, and it is what was missing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, waitFor } from "@testing-library/react";
import { AiAnalysisTab } from "./AiAnalysisTab";

/** Minimal summary — enough for the tab to finish loading and auto-start a chat. */
function makeSummary() {
  return {
    run_id: "run-f085", scenario_name: "s", scenario_description: null,
    duration_s: 60, vcns_total: 1, cap_kw: null, peak_kw: 1, over_cap_pct: 0,
    first_setpoint_s: null, fleet_exceeded_cap_s: null, fleet_response_lag_s: null,
    total_setpoints: 0, vcns_curtailed: 0, vcns_curtailed_at_cap: 0,
    vcns_curtailed_60s: 0, vcns_curtailed_120s: 0, vcns_curtailed_300s: 0,
    compliance_pct: 100, response_lag_median_s: null, response_lag_p90_s: null,
    response_lag_p99_s: null, response_lag_max_s: null,
    fleet_timeline: [{ rel_s: 0, total_kw: 1, active_vcns: 1 }],
    setpoint_dist: [], scenario_timeline: null, phase_actuals: null,
    window_violations: null,
  };
}

/**
 * A chat response whose body never completes until the test says so. Captures
 * the signal `fetch` was given and whether the reader was cancelled.
 */
function makeHangingChat() {
  const state = {
    signal: undefined as AbortSignal | undefined,
    readerCancelled: false,
    chatStarted: false,
  };

  let releaseRead: (() => void) | null = null;

  const body = {
    getReader: () => ({
      // Never resolves on its own — resolves only when the signal aborts, which
      // is how a real fetch body reader behaves on abort.
      read: () =>
        new Promise((_resolve, reject) => {
          releaseRead = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (state.signal?.aborted) releaseRead();
          else state.signal?.addEventListener("abort", () => releaseRead?.());
        }),
      cancel: () => { state.readerCancelled = true; },
    }),
  };

  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/ai-summary")) {
      return { ok: true, json: async () => makeSummary() } as unknown as Response;
    }
    state.chatStarted = true;
    state.signal = init?.signal ?? undefined;
    return { ok: true, body } as unknown as Response;
  });

  return { state, fetchMock };
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { vi.restoreAllMocks(); });

describe("F085: AI chat stream lifecycle", () => {
  it("passes an AbortSignal to the chat fetch", async () => {
    const { state, fetchMock } = makeHangingChat();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<AiAnalysisTab runId="run-f085" />);
    await waitFor(() => expect(state.chatStarted).toBe(true));

    // Before the fix there was no controller at all, so this was undefined.
    expect(state.signal).toBeInstanceOf(AbortSignal);
    expect(state.signal!.aborted).toBe(false);
  });

  it("aborts the in-flight stream when the tab unmounts", async () => {
    const { state, fetchMock } = makeHangingChat();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(<AiAnalysisTab runId="run-f085" />);
    await waitFor(() => expect(state.chatStarted).toBe(true));
    expect(state.signal!.aborted).toBe(false);

    unmount();

    // The whole finding: the connection must not outlive the component.
    expect(state.signal!.aborted).toBe(true);
  });

  it("swallows the resulting rejection instead of leaking it", async () => {
    // The abort makes the in-flight `reader.read()` reject. That rejection has to
    // be caught and recognised as ours — the `if (controller.signal.aborted) return`
    // in streamChat. If it escaped, an unmount would surface a spurious failure.
    //
    // Asserted as an unhandled rejection rather than by forcing an abort on the
    // component's own signal: the signal is created inside the component, and
    // dispatching a synthetic "abort" at it from here hits a jsdom/Node Event
    // class mismatch and would be testing the harness, not the code.
    const { state, fetchMock } = makeHangingChat();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const leaked: unknown[] = [];
    const onUnhandled = (e: PromiseRejectionEvent) => { leaked.push(e.reason); };
    window.addEventListener("unhandledrejection", onUnhandled);
    const onNodeUnhandled = (reason: unknown) => { leaked.push(reason); };
    process.on("unhandledRejection", onNodeUnhandled);

    try {
      const { unmount } = render(<AiAnalysisTab runId="run-f085" />);
      await waitFor(() => expect(state.chatStarted).toBe(true));

      unmount();
      // Let the rejected read settle and any handler run.
      await new Promise((r) => setTimeout(r, 50));

      expect(state.signal!.aborted).toBe(true);
      expect(leaked).toEqual([]);
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
      process.off("unhandledRejection", onNodeUnhandled);
    }
  });
});
