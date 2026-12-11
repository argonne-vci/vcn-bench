// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Phase 49 plan 05 task 3 — the v3 AI-generated disclaimer and the new
 * "Regenerate" control (PD-10: no existing control despite the UI-SPEC's
 * "already real" note — this test proves it is built, not merely restyled).
 *
 * SSE stubbing pattern copied from `AiAnalysisTab.streamAbort.test.tsx`: a
 * controllable reader whose `read()` resolves only when the test releases it,
 * so streaming state is deterministic rather than racing a real async stream.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AiAnalysisTab } from "./AiAnalysisTab";

void React;

/** Minimal summary — enough for the tab to finish loading and auto-start a chat. */
function makeSummary() {
  return {
    run_id: "run-regen", scenario_name: "s", scenario_description: null,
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
 * A fully-controllable SSE reader with a FIFO queue — `read()` resolves
 * immediately from the queue when a frame is already pending, or registers as
 * a waiter otherwise. This avoids a race if the test releases several frames
 * back-to-back (sendChunk/sendDone/sendEnd) before the component's `while`
 * loop has re-entered `read()` after processing the previous one.
 */
function makeControllableReader() {
  const encoder = new TextEncoder();
  const queue: Array<{ done: boolean; value?: Uint8Array }> = [];
  let waiting: ((v: { done: boolean; value?: Uint8Array }) => void) | null = null;

  function push(frame: { done: boolean; value?: Uint8Array }) {
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(frame);
    } else {
      queue.push(frame);
    }
  }

  return {
    reader: {
      read: () =>
        new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
          if (queue.length > 0) resolve(queue.shift()!);
          else waiting = resolve;
        }),
      cancel: () => {},
    },
    sendChunk(text: string) {
      push({ done: false, value: encoder.encode(`data: ${JSON.stringify({ text })}\n\n`) });
    },
    sendDone() {
      push({ done: false, value: encoder.encode("data: [DONE]\n\n") });
    },
    sendEnd() {
      push({ done: true, value: undefined });
    },
  };
}

type ChatCall = { body: Record<string, unknown> };

function makeChatMock() {
  const calls: ChatCall[] = [];
  const controllers: ReturnType<typeof makeControllableReader>[] = [];

  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/ai-summary")) {
      return { ok: true, json: async () => makeSummary() } as unknown as Response;
    }
    calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const ctl = makeControllableReader();
    controllers.push(ctl);
    return { ok: true, body: { getReader: () => ctl.reader } } as unknown as Response;
  });

  return { calls, controllers, fetchMock };
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("AiAnalysisTab — v3 AI-generated disclaimer", () => {
  it("renders the disclaimer above the scenario overview once the summary loads", async () => {
    const { fetchMock } = makeChatMock();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<AiAnalysisTab runId="run-regen" />);
    await screen.findByText("AI-generated");

    expect(
      screen.getByText(
        "Written by a language model from this run's data. Not evidence, does not affect the verdict.",
      ),
    ).toBeTruthy();

    const disclaimer = screen.getByText("AI-generated").closest("div")!;
    const scenarioLabel = screen.getByText("Scenario");
    expect(
      disclaimer.compareDocumentPosition(scenarioLabel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("AiAnalysisTab — Regenerate", () => {
  it("is disabled while the auto-analysis stream is open", async () => {
    const { controllers, fetchMock } = makeChatMock();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<AiAnalysisTab runId="run-regen" />);
    await waitFor(() => expect(controllers.length).toBe(1));

    const regenerate = await screen.findByRole("button", { name: "Regenerate" });
    expect(regenerate).toBeDisabled();
  });

  it("enables once the stream finishes, and clicking it re-streams the same initial prompt", async () => {
    const { calls, controllers, fetchMock } = makeChatMock();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<AiAnalysisTab runId="run-regen" />);
    await waitFor(() => expect(controllers.length).toBe(1));

    controllers[0].sendChunk("First analysis text.");
    controllers[0].sendDone();
    controllers[0].sendEnd();

    await screen.findByText("First analysis text.");
    const regenerate = await screen.findByRole("button", { name: "Regenerate" });
    await waitFor(() => expect(regenerate).not.toBeDisabled());

    const user = userEvent.setup();
    await user.click(regenerate);

    await waitFor(() => expect(controllers.length).toBe(2));
    expect(regenerate).toBeDisabled();

    // Transcript cleared — the prior stream's text is gone, not appended to.
    expect(screen.queryByText("First analysis text.")).toBeNull();

    // Exactly the initial analysis prompt, not a follow-up / empty message.
    expect(calls[1].body.messages).toEqual(calls[0].body.messages);

    controllers[1].sendChunk("Second analysis text.");
    controllers[1].sendDone();
    controllers[1].sendEnd();
    await screen.findByText("Second analysis text.");
    expect(screen.queryByText("First analysis text.")).toBeNull();
  });

  // F085 symmetry: `regenerate()` calls `streamAbort.current?.abort()` before
  // starting a fresh stream, the same defensive guard `sendMessage`'s own
  // `streamChat` call already relies on — it is a no-op in the normal click
  // flow because the button is disabled whenever a stream is actually in
  // flight (covered above), but it is what keeps two streams from racing if
  // that invariant is ever violated by an unplanned code path.
  it("starts a brand-new AbortController for the regenerated stream", async () => {
    const { controllers, fetchMock } = makeChatMock();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<AiAnalysisTab runId="run-regen" />);
    await waitFor(() => expect(controllers.length).toBe(1));

    controllers[0].sendChunk("First analysis text.");
    controllers[0].sendDone();
    controllers[0].sendEnd();
    await screen.findByText("First analysis text.");

    const regenerate = await screen.findByRole("button", { name: "Regenerate" });
    await waitFor(() => expect(regenerate).not.toBeDisabled());

    const firstInit = fetchMock.mock.calls.find((c) =>
      String(c[0]).includes("/ai-chat"),
    )![1] as RequestInit;

    const user = userEvent.setup();
    await user.click(regenerate);
    await waitFor(() => expect(controllers.length).toBe(2));

    const secondInit = fetchMock.mock.calls
      .filter((c) => String(c[0]).includes("/ai-chat"))
      .pop()![1] as RequestInit;
    expect(secondInit.signal).not.toBe(firstInit.signal);
    expect(secondInit.signal!.aborted).toBe(false);
  });
});
