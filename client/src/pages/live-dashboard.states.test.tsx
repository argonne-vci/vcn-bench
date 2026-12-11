// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * live-dashboard.states.test.tsx — Phase 49 Plan 10 Task 3 (DASH-01).
 *
 * The full Live Dashboard state matrix in one jsdom integration test: idle
 * (with and without run history), connecting, live, anomaly pick, done
 * (cancelled) -> Dismiss -> idle, a single-VCN run, a 1 000-VCN snapshot in
 * power focus, and the "Nothing needs attention." empty state. Real child
 * components render for real — only `RunFromBuilderModal` and recharts'
 * `ResponsiveContainer` are stubbed (per research: Recharts renders real
 * `.recharts-*` output in jsdom once the chart has an explicit numeric
 * width/height; `ResponsiveContainer` itself measures a zero-size jsdom
 * container and renders nothing — see `login-scope.test.tsx`).
 *
 * Fake-socket / URL-routed fetch helpers are copied from
 * `live-dashboard.test.tsx` rather than imported — each test file owns its
 * own fixtures (plan instruction: "do not import from another test file").
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, screen, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";

void React;

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement }) =>
      React.cloneElement(children, { width: 600, height: 240 } as never),
  };
});

const navigate = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/", navigate],
  Link: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={href as string} {...rest}>
      {children as React.ReactNode}
    </a>
  ),
}));

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ auth: { token: "test-token" } }) }));

// Stateful (not hardcoded-false like live-dashboard.test.tsx's F021 mock) —
// Case 2 needs `isRunActive` to actually flip true on run_started so
// deriveDashboardMode produces "connecting" before the first snapshot lands.
const setIsRunActive = vi.fn();
vi.mock("@/context/run-status-context", () => ({
  useRunStatus: () => {
    const [isRunActive, setState] = React.useState(false);
    return {
      isRunActive,
      setIsRunActive: (v: boolean) => {
        setIsRunActive(v);
        setState(v);
      },
    };
  },
}));

// Per plan instruction: only RunFromBuilderModal and recharts' ResponsiveContainer
// are stubbed — nothing in this file's cases opens the modal.
vi.mock("@/components/scenarios/RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string }) =>
    props.open ? <div data-testid="run-modal">{props.scenarioName}</div> : null,
}));

const fakeSocket = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const handlers = new Map<string, Handler[]>();
  return {
    connected: false,
    on: vi.fn((event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }),
    off: vi.fn((event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      handlers.set(
        event,
        list.filter((h) => h !== handler),
      );
    }),
    emit: vi.fn(),
    fire(event: string, ...args: unknown[]) {
      for (const h of handlers.get(event) ?? []) h(...args);
    },
    reset() {
      handlers.clear();
    },
  };
});

vi.mock("@/hooks/use-socket", () => ({ useSocket: () => fakeSocket }));

import LiveDashboard from "./live-dashboard.js";

beforeEach(() => {
  setIsRunActive.mockClear();
  toastMock.mockClear();
  navigate.mockClear();
  fakeSocket.reset();
  fakeSocket.on.mockClear();
  fakeSocket.off.mockClear();
  fakeSocket.emit.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A URL-routed fetch stub — a fresh Response per matching call, first match wins. */
function stubFetchRoutes(routes: Array<[(url: string) => boolean, () => Response]>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      for (const [match, makeResponse] of routes) {
        if (match(url)) return makeResponse();
      }
      throw new Error(`Unhandled fetch in test: ${init?.method ?? "GET"} ${url}`);
    }),
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function renderDashboard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <LiveDashboard />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const RUN_ID = "a1b2c3d4-1111-2222-3333-444455556666";

function activeRunRoute404(): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/runs/active"),
    () => jsonResponse({ error: { code: "NO_ACTIVE_RUN", message: "none" } }, 404),
  ];
}

function runRoute(run: Record<string, unknown>): [(url: string) => boolean, () => Response] {
  return [(url) => url.includes(`/api/runs/${RUN_ID}`) && !url.includes("cancel"), () => jsonResponse(run)];
}

function cancelRoute(status: number): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes(`/api/runs/${RUN_ID}/cancel`),
    () => new Response(status === 200 ? "{}" : "cancel failed", { status }),
  ];
}

function recentRunsRoute(runs: Record<string, unknown>[]): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/runs?page=1&limit=1"),
    () => jsonResponse({ runs, total: runs.length, page: 1, limit: 1 }),
  ];
}

function templatesRoute(): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/scenarios/db?isTemplate=true"),
    () => jsonResponse({ scenarios: [], total: 0 }),
  ];
}

function chartDataRoute(runId: string): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes(`/api/runs/${runId}/chart-data`),
    () =>
      jsonResponse({
        physics: [],
        meter: [],
        physicsSampleCount: 0,
        meterSampleCount: 0,
        rawEventCount: 0,
        truncated: false,
      }),
  ];
}

const MODEL_ENTRIES = [
  {
    name: "Tesla_Model3_2024",
    displayName: "Tesla Model 3 (2024)",
    capacityKwh: 75,
    maxChargeA: 48,
    maxPowerKw: 11.5,
    rampRateUpAPerS: 1,
    rampRateDownAPerS: 1,
    deadBandUpA: 0,
    deadBandDownA: 0,
    latencyUpS: 0,
    latencyDownS: 0,
  },
];

// GET /api/models responds `{ models: ModelEntry[] }` (server/routes.ts:1424),
// not a bare array — mirrors the real shape so this mock would have caught
// the "models?.find is not a function" crash fixed in live-dashboard.tsx
// (discovered via the 49-11 real-browser proof).
function modelsRoute(): [(url: string) => boolean, () => Response] {
  return [(url) => url.includes("/api/models"), () => jsonResponse({ models: MODEL_ENTRIES })];
}

function runningSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    runId: RUN_ID,
    status: "running",
    elapsedSeconds: 10,
    currentPhase: "executing",
    vcns: [],
    aggregates: {
      totalPowerKw: 0,
      totalMeterPowerKw: 0,
      totalSetpointKw: 0,
      avgTrackingError: 0,
      stateCounts: {},
      enrolledCount: 4,
      totalCount: 4,
      backpressureEventCount: 0,
    },
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

/** 3 active VCNs on target + vcn_4 in error (Faulted). */
function fourVcnsOneFaultedSnapshot(overrides: Record<string, unknown> = {}) {
  const vcns = [
    { vcnId: "vcn_1", state: "active", powerKw: 7, meterPowerKw: 7, setpointKw: 7 },
    { vcnId: "vcn_2", state: "active", powerKw: 7, meterPowerKw: 7, setpointKw: 7 },
    { vcnId: "vcn_3", state: "active", powerKw: 7, meterPowerKw: 7, setpointKw: 7 },
    { vcnId: "vcn_4", state: "error", powerKw: 0, meterPowerKw: 0, setpointKw: 0 },
  ].map((v) => ({
    ...v,
    energyKwh: 0,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 1,
  }));
  return runningSnapshot({
    vcns,
    aggregates: {
      totalPowerKw: 21,
      totalMeterPowerKw: 21,
      totalSetpointKw: 21,
      avgTrackingError: 0,
      stateCounts: { active: 3, error: 1 },
      enrolledCount: 4,
      totalCount: 4,
      backpressureEventCount: 0,
    },
    ...overrides,
  });
}

const FAULTED_MESSAGES = [
  {
    vcnId: "vcn_1",
    direction: "sent",
    messageType: "BootNotification.req",
    timestamp: new Date().toISOString(),
    payload: { chargePointModel: "x" },
  },
  {
    vcnId: "vcn_4",
    direction: "sent",
    messageType: "StatusNotification.req",
    timestamp: new Date().toISOString(),
    payload: { status: "Faulted", errorCode: "E001" },
  },
];

/** 4 healthy active VCNs, all on target, no messages — "Nothing needs attention." */
function fourHealthyVcnsSnapshot() {
  const vcns = [1, 2, 3, 4].map((i) => ({
    vcnId: `vcn_${i}`,
    state: "active",
    powerKw: 7,
    meterPowerKw: 7,
    energyKwh: 0,
    setpointKw: 7,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
  }));
  return runningSnapshot({
    vcns,
    aggregates: {
      totalPowerKw: 28,
      totalMeterPowerKw: 28,
      totalSetpointKw: 28,
      avgTrackingError: 0,
      stateCounts: { active: 4 },
      enrolledCount: 4,
      totalCount: 4,
      backpressureEventCount: 0,
    },
  });
}

function singleVcnSnapshot() {
  return runningSnapshot({
    elapsedSeconds: 5,
    vcns: [
      {
        vcnId: "vcn_solo",
        state: "active",
        powerKw: 7,
        meterPowerKw: 7,
        energyKwh: 0,
        setpointKw: 7,
        envelope: null,
        trackingError: 0,
        lastOcppMessageType: null,
        lastOcppMessageTimestamp: null,
        errorCount: 0,
      },
    ],
    aggregates: {
      totalPowerKw: 7,
      totalMeterPowerKw: 7,
      totalSetpointKw: 7,
      avgTrackingError: 0,
      stateCounts: { active: 1 },
      enrolledCount: 1,
      totalCount: 1,
      backpressureEventCount: 0,
    },
  });
}

function thousandVcnsSnapshot() {
  const vcns = Array.from({ length: 1000 }, (_, i) => ({
    vcnId: `vcn_${i + 1}`,
    state: "active",
    powerKw: 7,
    meterPowerKw: 7,
    energyKwh: 0,
    setpointKw: 7,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
  }));
  return runningSnapshot({
    vcns,
    aggregates: {
      totalPowerKw: 7000,
      totalMeterPowerKw: 7000,
      totalSetpointKw: 7000,
      avgTrackingError: 0,
      stateCounts: { active: 1000 },
      enrolledCount: 1000,
      totalCount: 1000,
      backpressureEventCount: 0,
    },
  });
}

// ── Case 1: idle, with and without run history ──────────────────────────────

describe("LiveDashboard state matrix — idle", () => {
  it("shows 'No run in progress' and 'Open run detail' with one prior run", async () => {
    const run = {
      id: "prior-run-1",
      scenarioName: "DR Window, 50 VCN",
      status: "completed",
      completedAt: new Date().toISOString(),
      vcnCount: 50,
      durationSeconds: 120,
    };
    stubFetchRoutes([
      activeRunRoute404(),
      recentRunsRoute([run]),
      templatesRoute(),
      chartDataRoute("prior-run-1"),
    ]);

    renderDashboard();

    expect(await screen.findByText("No run in progress")).toBeInTheDocument();
    expect(await screen.findByText("Open run detail")).toBeInTheDocument();
  });

  it("shows no 'Last run' panel with zero run history", async () => {
    stubFetchRoutes([activeRunRoute404(), recentRunsRoute([]), templatesRoute()]);

    renderDashboard();

    expect(await screen.findByText("No run in progress")).toBeInTheDocument();
    expect(screen.queryByText("Last run")).not.toBeInTheDocument();
  });
});

// ── Case 2: run_started -> connecting; first snapshot -> live ───────────────

describe("LiveDashboard state matrix — connecting then live", () => {
  it("shows connecting skeletons on run_started, then Running/Limits/groups/Faulted on the first snapshot", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 4 VCN",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 4,
        sampleIntervalMs: 1000,
        evModelConfig: null,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));

    act(() => {
      fakeSocket.fire("run_started", { runId: RUN_ID, scenario: "DR Window, 4 VCN", vcnCount: 4 });
    });

    expect(await screen.findByText(/Waiting for first snapshot/)).toBeInTheDocument();
    expect(screen.getByText("Power Curve (5-minute window)")).toBeInTheDocument();

    act(() => {
      fakeSocket.fire("fleet_snapshot", fourVcnsOneFaultedSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();
    act(() => {
      fakeSocket.fire("ocpp_messages", FAULTED_MESSAGES);
    });

    expect(await screen.findByText("Running", { selector: "span" })).toBeInTheDocument();
    expect(screen.getByText("Limits")).toBeInTheDocument();
    // Fleet group label: no evModelConfig on the run -> one "All VCNs" group
    // covering the 3 active VCNs (vcn_4 is in error, excluded from the chart).
    expect(screen.getByText("3 VCNs")).toBeInTheDocument();
    expect(screen.getByText("Faulted")).toBeInTheDocument();
  });
});

// ── Case 3: picking the Faulted anomaly filters the log and shows both chips ─

describe("LiveDashboard state matrix — anomaly pick filters the log", () => {
  it("picking 'Faulted' shows the header and log chips for vcn_4, and the log lists only its rows", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 4 VCN",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 4,
        sampleIntervalMs: 1000,
        evModelConfig: null,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", fourVcnsOneFaultedSnapshot());
    });
    act(() => {
      fakeSocket.fire("ocpp_messages", FAULTED_MESSAGES);
    });

    const anomalyRow = await screen.findByRole("button", { name: "Faulted: vcn_4, E001" });
    anomalyRow.click();

    expect(await screen.findByLabelText("Clear selection vcn_4, Error")).toBeInTheDocument();
    expect(screen.getByLabelText("Clear filter vcn_4")).toBeInTheDocument();

    const logScroll = screen.getByTestId("ocpp-log-scroll");
    expect(within(logScroll).getByText("StatusNotification.req")).toBeInTheDocument();
    expect(within(logScroll).queryByText("BootNotification.req")).not.toBeInTheDocument();
  });
});

// ── Case 4: cancel -> done (cancelled) -> Dismiss -> idle ───────────────────

describe("LiveDashboard state matrix — cancel, done, dismiss", () => {
  it("cancels the run, shows the cancelled banner/tag/count/log status, then returns to idle on Dismiss", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 4 VCN",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 4,
        sampleIntervalMs: 1000,
        evModelConfig: null,
      }),
      modelsRoute(),
      cancelRoute(200),
      recentRunsRoute([]),
      templatesRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", fourVcnsOneFaultedSnapshot({ elapsedSeconds: 134 }));
    });
    act(() => {
      fakeSocket.fire("ocpp_messages", FAULTED_MESSAGES);
    });

    (await screen.findByText("Cancel run…")).click();
    (await screen.findByText("Stop run")).click();

    await waitFor(() => {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const cancelCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/cancel"));
      expect(cancelCalls.length).toBe(1);
    });

    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "cancelled" });
    });

    expect(await screen.findByText("Run cancelled at 2:14")).toBeInTheDocument();
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.getByText("1 recorded")).toBeInTheDocument();
    expect(screen.getByText("stopped")).toBeInTheDocument();

    screen.getByText("Dismiss").click();

    expect(await screen.findByText("No run in progress")).toBeInTheDocument();
  });
});

// ── Case 5: single-VCN run ───────────────────────────────────────────────────

describe("LiveDashboard state matrix — single-VCN run", () => {
  it("shows 'Single VCN run' and 'Vehicle profile' for a one-VCN snapshot", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "Quick Start (Mock CSMS)",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 1,
        sampleIntervalMs: 1000,
        evModelConfig: { default: "Tesla_Model3_2024", overrides: {}, vcnIds: ["vcn_solo"] },
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", singleVcnSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();

    expect(await screen.findByText("Single VCN run")).toBeInTheDocument();
    expect(await screen.findByText("Vehicle profile")).toBeInTheDocument();
  });
});

// ── Case 6: 1 000-VCN snapshot, power focus -> 1 000 grid cells, 50 columns ─

describe("LiveDashboard state matrix — 1,000-VCN grid", () => {
  it("renders exactly 1,000 grid cell buttons with 50 columns in power focus", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "Scale ramp, 1000 VCN",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 1000,
        sampleIntervalMs: 1000,
        evModelConfig: null,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", thousandVcnsSnapshot());
    });

    await screen.findByText("Running", { selector: "span" });
    screen.getByText("Make main view").click();

    const cells = await screen.findAllByRole("button", { name: /^vcn_\d+, Active$/ });
    expect(cells).toHaveLength(1000);
    const gridEl = cells[0].parentElement as HTMLElement;
    expect(gridEl.style.gridTemplateColumns).toBe("repeat(50, 1fr)");
  });
});

// ── Case 7: healthy fleet -> "Nothing needs attention." ─────────────────────

describe("LiveDashboard state matrix — no anomalies", () => {
  it("shows 'Nothing needs attention.' for a healthy 4-VCN snapshot with no messages", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 4 VCN",
        csmsUrl: "ws://localhost:9000",
        scenarioId: null,
        vcnCount: 4,
        sampleIntervalMs: 1000,
        evModelConfig: null,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", fourHealthyVcnsSnapshot());
    });

    expect(await screen.findByText("Nothing needs attention.")).toBeInTheDocument();
  });
});
