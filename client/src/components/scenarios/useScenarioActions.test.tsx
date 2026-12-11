// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * useScenarioActions.test.tsx — Phase 50 Plan 02 Task 2 (SCENDET-03 / PD-50-13).
 *
 * Tests the shared delete/duplicate/run-modal-props hook lifted out of
 * ScenarioCard. Exercises:
 *   Test 1 — remove() fires DELETE, updates cache, invalidates, toasts, calls onDeleted
 *   Test 2 — a 409 SCENARIO_HAS_RUNS response shows the human copy, not a raw status line,
 *            and does not call onDeleted
 *   Test 3 — duplicate() POSTs the expected body, toasts, calls onDuplicated
 *   Test 4 — runProps matches ScenarioCard's YAML-derived defaults
 *   Test 5 — runProps falls back to the documented defaults on unparseable YAML
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor, act, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parse as yamlParse } from "yaml";
import { useScenarioActions, type ScenarioLike } from "./useScenarioActions.js";

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

function makeScenario(overrides: Partial<ScenarioLike> = {}): ScenarioLike {
  return {
    id: "scen-1",
    name: "Peak Shaving Test",
    description: "A test scenario",
    yamlContent: `
name: Peak Shaving Test
version: "1.0"
vcn_cohort:
  count: 4
adapter:
  options:
    csms_url: ws://10.0.0.5:9000
model:
  seed: 42
  sample_interval_ms: 2000
  site_cap_kw: 100
timeline: []
`,
    tags: ["prod"],
    isTemplate: false,
    runDefaults: null,
    ...overrides,
  };
}

function wrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  toastMock.mockClear();
});

describe("useScenarioActions", () => {
  it("Test 1: remove() fires DELETE, drops the scenario from cache, invalidates, toasts, calls onDeleted once", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    qc.setQueryData(["scenarios", { isTemplate: false }], {
      scenarios: [makeScenario()],
      total: 1,
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => "",
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onDeleted = vi.fn();
    const scenario = makeScenario();
    const { result } = renderHook(() => useScenarioActions(scenario, { onDeleted }), {
      wrapper: wrapper(qc),
    });

    act(() => result.current.remove());

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/scenarios/db/scen-1",
      expect.objectContaining({ method: "DELETE" }),
    );
    const cached = qc.getQueryData<{ scenarios: ScenarioLike[]; total: number }>([
      "scenarios",
      { isTemplate: false },
    ]);
    expect(cached?.scenarios.find((s) => s.id === "scen-1")).toBeUndefined();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Scenario deleted" }),
    );
  });

  it("Test 2: a 409 SCENARIO_HAS_RUNS response shows human copy and does not call onDeleted", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      statusText: "Conflict",
      text: async () =>
        JSON.stringify({
          error: {
            code: "SCENARIO_HAS_RUNS",
            message: "Cannot delete scenario: it has associated runs. Delete the runs first.",
          },
        }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onDeleted = vi.fn();
    const scenario = makeScenario();
    const { result } = renderHook(() => useScenarioActions(scenario, { onDeleted }), {
      wrapper: wrapper(qc),
    });

    act(() => result.current.remove());

    await waitFor(() => expect(toastMock).toHaveBeenCalled());

    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Delete failed",
        description: "This scenario has runs. Delete its runs on the Runs page first.",
      }),
    );
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("Test 3: duplicate() POSTs the expected body, toasts, calls onDuplicated with the created scenario", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const created = { id: "scen-2", name: "Peak Shaving Test (copy)" };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      statusText: "Created",
      json: async () => created,
      text: async () => JSON.stringify(created),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onDuplicated = vi.fn();
    const scenario = makeScenario();
    const { result } = renderHook(() => useScenarioActions(scenario, { onDuplicated }), {
      wrapper: wrapper(qc),
    });

    act(() => result.current.duplicate());

    await waitFor(() => expect(onDuplicated).toHaveBeenCalledWith(created));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/scenarios/db");
    expect(init).toEqual(
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      name: "Peak Shaving Test (copy)",
      description: scenario.description,
      yamlContent: expect.any(String),
      tags: scenario.tags,
      isTemplate: false,
    });
    // SB23: the duplicate's embedded YAML `name:` field must also carry the
    // " (copy)" suffix, or opening and re-saving it in the builder (which
    // reads its title from the YAML, not the DB row) silently collides the
    // name back with the source scenario.
    expect(yamlParse(body.yamlContent).name).toBe("Peak Shaving Test (copy)");
    expect(yamlParse(body.yamlContent).vcn_cohort).toEqual({ count: 4 });
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Scenario duplicated" }),
    );
  });

  it("Test 4: runProps matches the scenario's YAML-derived values", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const scenario = makeScenario();
    const { result } = renderHook(() => useScenarioActions(scenario), { wrapper: wrapper(qc) });

    expect(result.current.runProps).toEqual({
      vcnCount: 4,
      csmsUrl: "ws://10.0.0.5:9000",
      seed: 42,
      sampleIntervalMs: 2000,
      siteCapKw: 100,
    });
  });

  it("Test 5: runProps falls back to documented defaults on unparseable YAML", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const scenario = makeScenario({ yamlContent: "{ not: valid: yaml: [" });
    const { result } = renderHook(() => useScenarioActions(scenario), { wrapper: wrapper(qc) });

    expect(result.current.runProps).toEqual({
      vcnCount: 1,
      csmsUrl: "ws://localhost:9000",
      seed: null,
      sampleIntervalMs: 1000,
      siteCapKw: null,
    });
  });
});
