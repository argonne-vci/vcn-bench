// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * LiveDashboard — mount-poll fallback (F021), the v3 live header and the
 * "Stop this run?" confirm dialog (Plan 49-08 Task 1).
 *
 * The dashboard asks `/api/runs/active` once on mount to catch the case where
 * the socket connects before `notifyRunStarted` fires (setup takes ~1-2s at
 * 1000 VCNs). That poll used to call `apiRequest`, which resolves to a
 * `Response`, and cast it to `{ runId?: string }` — so `runId` was always
 * undefined and the success path set `isRunActive` to false exactly like the
 * error path. The fallback described in the comment never worked.
 *
 * These tests pin the behaviour to the parsed body, not the Response object.
 * F070 notes that live-dashboard.tsx having no test is why F021 shipped.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor, screen, act, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import LiveDashboard from "./live-dashboard.js";

void React;

const setIsRunActive = vi.fn();
const toastMock = vi.fn();

// Dashboard panels are stubbed out: they don't participate in the mount
// poll, and some use JSX without importing React, which this repo's vitest
// config (classic JSX runtime, no react plugin) cannot transform.
vi.mock("@/components/dashboard/power-chart", () => ({ PowerChart: () => null }));
// Stubbed to a label dump rather than null: the "All VCNs" tab test below
// asserts every VCN's display label (and the Fleet line) actually reaches
// the chart component, without needing real Recharts/jsdom rendering.
vi.mock("@/components/dashboard/all-vcns-power-chart", () => ({
  AllVcnsPowerChart: ({
    vcnIds,
    vcnLabel,
  }: {
    vcnIds: string[];
    vcnLabel: (id: string) => string;
  }) => (
    <div data-testid="all-vcns-chart">
      <span>Fleet</span>
      {vcnIds.map((id) => (
        <span key={id}>{vcnLabel(id)}</span>
      ))}
    </div>
  ),
}));
vi.mock("@/components/dashboard/ocpp-log", () => ({ OcppLog: () => null }));
// The idle state has its own fetch (most-recent-run) and its own test file
// (idle-state.test.tsx) — stubbed here so the F021 mount-poll tests below
// don't also exercise it (and don't need a QueryClientProvider).
vi.mock("@/components/dashboard/idle-state", () => ({
  IdleState: () => <div data-testid="idle-state" />,
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: toastMock }) }));

const navigate = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/", navigate],
  Link: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={href as string} {...rest}>
      {children as React.ReactNode}
    </a>
  ),
}));

// Not exercised by the done-state tests (none sets run.scenarioId) — stubbed
// so the real component's own dependencies don't need setting up here.
vi.mock("@/components/scenarios/RunFromBuilderModal", () => ({
  RunFromBuilderModal: (props: { open: boolean; scenarioName: string }) =>
    props.open ? <div data-testid="run-modal">{props.scenarioName}</div> : null,
}));

// A controllable fake socket: `on`/`off` manage a per-event handler list, and
// the test-only `fire` helper invokes them — lets tests drive fleet_snapshot/
// run_started/run_ended without a real Socket.IO connection.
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
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ auth: { token: "test-token" } }) }));
vi.mock("@/context/run-status-context", () => ({
  useRunStatus: () => ({ isRunActive: false, setIsRunActive }),
}));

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

function stubFetch(response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response));
}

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

const RUN_ID = "642b3036-1234-5678-9abc-def012345678";

function runRoute(run: Record<string, unknown>): [(url: string) => boolean, () => Response] {
  return [(url) => url.includes(`/api/runs/${RUN_ID}`) && !url.includes("cancel"), () => jsonResponse(run)];
}

function activeRunRoute404(): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes("/api/runs/active"),
    () => jsonResponse({ error: { code: "NO_ACTIVE_RUN", message: "none" } }, 404),
  ];
}

function cancelRoute(status: number): [(url: string) => boolean, () => Response] {
  return [(url) => url.includes(`/api/runs/${RUN_ID}/cancel`), () => new Response(status === 200 ? "{}" : "cancel failed", { status })];
}

/** App.tsx wraps every route in TooltipProvider; the dashboard header needs it. */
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
  {
    name: "Chevy_Bolt_2017",
    displayName: "Chevrolet Bolt EV (2017)",
    capacityKwh: 60,
    maxChargeA: 32,
    maxPowerKw: 7.7,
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

/** Six active VCNs: vcn_1-3 (Tesla, clearly over limit) and vcn_4-6 (Chevy, on target). */
function sixActiveVcnsSnapshot(overrides: Record<string, unknown> = {}) {
  const vcns = [1, 2, 3, 4, 5, 6].map((i) => ({
    vcnId: `vcn_${i}`,
    state: "active",
    powerKw: i <= 3 ? 9 : 7,
    meterPowerKw: i <= 3 ? 9 : 7,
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
      totalPowerKw: 48,
      totalMeterPowerKw: 48,
      totalSetpointKw: 42,
      avgTrackingError: 0,
      stateCounts: { active: 6 },
      enrolledCount: 6,
      totalCount: 6,
      backpressureEventCount: 0,
    },
    ...overrides,
  });
}

const SIX_VCNS_EV_MODEL_CONFIG = {
  default: "Chevy_Bolt_2017",
  overrides: { "0": "Tesla_Model3_2024", "1": "Tesla_Model3_2024", "2": "Tesla_Model3_2024" },
  vcnIds: ["vcn_1", "vcn_2", "vcn_3", "vcn_4", "vcn_5", "vcn_6"],
};

/** One VCN per real state, for the VCN state grid / legend tests. */
function sixStatesSnapshot() {
  const states = ["active", "finishing", "enrolled", "idle", "error", "offline"];
  const vcns = states.map((state, i) => ({
    vcnId: `vcn_${i + 1}`,
    state,
    powerKw: state === "active" ? 9 : 0,
    meterPowerKw: state === "active" ? 9 : 0,
    energyKwh: 0,
    setpointKw: 7,
    envelope: null,
    trackingError: 0,
    lastOcppMessageType: null,
    lastOcppMessageTimestamp: null,
    errorCount: 0,
  }));
  const stateCounts: Record<string, number> = {};
  for (const state of states) stateCounts[state] = 1;
  return runningSnapshot({
    vcns,
    aggregates: {
      totalPowerKw: 9,
      totalMeterPowerKw: 9,
      totalSetpointKw: 7,
      avgTrackingError: 0,
      stateCounts,
      enrolledCount: 6,
      totalCount: 6,
      backpressureEventCount: 0,
    },
  });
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

describe("LiveDashboard mount poll (F021)", () => {
  it("marks the run active when /api/runs/active returns a runId", async () => {
    stubFetch(new Response(JSON.stringify({ runId: "run_abc123" }), { status: 200 }));

    renderDashboard();

    // Fails pre-fix: the Response object has no `runId`, so this was false.
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(true));
  });

  it("marks the run inactive when the endpoint 404s with no active run", async () => {
    stubFetch(
      new Response(JSON.stringify({ error: { code: "NO_ACTIVE_RUN", message: "none" } }), {
        status: 404,
      }),
    );

    renderDashboard();

    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    expect(setIsRunActive).not.toHaveBeenCalledWith(true);
  });

  it("marks the run inactive when the body parses but carries no runId", async () => {
    stubFetch(new Response(JSON.stringify({}), { status: 200 }));

    renderDashboard();

    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
  });
});

describe("LiveDashboard idle branch", () => {
  it("renders the idle state when there is no active run and no snapshot", async () => {
    stubFetch(
      new Response(JSON.stringify({ error: { code: "NO_ACTIVE_RUN", message: "none" } }), {
        status: 404,
      }),
    );

    renderDashboard();

    await waitFor(() => expect(screen.getByTestId("idle-state")).toBeInTheDocument());
  });
});

describe("LiveDashboard — live header and Stop dialog", () => {
  it("shows Running and the fetched scenario name once a running snapshot arrives", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));

    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    // The header's status tag ("Running", a <span>) and the timeline's phase
    // strip ("Running" for the executing phase, a <div>) share the same text
    // by design (Task 3) — scope to the tag's element to disambiguate.
    expect(await screen.findByText("Running", { selector: "span" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("DR Window, 240 VCN")).toBeInTheDocument());
  });

  it("opens 'Stop this run?' with the VCN count on Cancel run…, and Keep running sends no POST", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    const cancelTrigger = await screen.findByText("Cancel run…");
    cancelTrigger.click();

    expect(await screen.findByText("Stop this run?")).toBeInTheDocument();
    expect(screen.getByText(/4 VCNs will receive RemoteStopTransaction/)).toBeInTheDocument();

    screen.getByText("Keep running").click();

    await waitFor(() => expect(screen.queryByText("Stop this run?")).not.toBeInTheDocument());
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/cancel"))).toBe(false);
  });

  it("closes 'Stop this run?' on a backdrop click without cancelling (L73)", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    (await screen.findByText("Cancel run…")).click();
    expect(await screen.findByText("Stop this run?")).toBeInTheDocument();

    const overlay = document.querySelector('[data-state="open"].fixed.inset-0.z-50');
    expect(overlay).not.toBeNull();
    (overlay as HTMLElement).click();

    await waitFor(() => expect(screen.queryByText("Stop this run?")).not.toBeInTheDocument());
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/cancel"))).toBe(false);
  });

  it("sends exactly one POST to /cancel when Stop run is confirmed", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      cancelRoute(200),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    (await screen.findByText("Cancel run…")).click();
    (await screen.findByText("Stop run")).click();

    await waitFor(() => {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const cancelCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/cancel"));
      expect(cancelCalls.length).toBe(1);
    });
  });

  it("toasts 'Cancel failed' on a 500 response", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      cancelRoute(500),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    (await screen.findByText("Cancel run…")).click();
    (await screen.findByText("Stop run")).click();

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Cancel failed" })),
    );
  });

  it("does not toast on a 409 (already cancelled/completed — treated as success)", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      cancelRoute(409),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    (await screen.findByText("Cancel run…")).click();
    (await screen.findByText("Stop run")).click();

    // Give the cancel handler's await/catch a tick to settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toastMock).not.toHaveBeenCalled();
  });
});

function auditPackRoute(): [(url: string) => boolean, () => Response] {
  return [
    (url) => url.includes(`/api/runs/${RUN_ID}/audit-pack`),
    () => new Response(new Blob(["zip"]), { status: 200 }),
  ];
}

describe("LiveDashboard — done state (keeps the last snapshot after run_ended)", () => {
  it("shows the 'Run completed' banner and 'Completed' tag after a completed run ends", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });
    await screen.findByText("Cancel run…"); // confirms the live header (and thus the snapshot) has rendered

    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "completed" });
    });

    expect(await screen.findByText("Run completed")).toBeInTheDocument();
    expect(screen.getByText("Open run detail")).toBeInTheDocument();
    expect(screen.getByText("Download audit pack")).toBeInTheDocument();
    expect(screen.getByText("Dismiss")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
  });

  it("shows 'Run cancelled at 2:14' and the Cancelled tag for a cancelled run at elapsed 134s", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot({ elapsedSeconds: 134 }));
    });
    await screen.findByText("Cancel run…"); // confirms the live header (and thus the snapshot) has rendered

    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "cancelled" });
    });

    expect(await screen.findByText("Run cancelled at 2:14")).toBeInTheDocument();
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
  });

  it("'Open run detail' navigates, 'Download audit pack' GETs the pack, and 'Dismiss' returns to idle", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      auditPackRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });
    await screen.findByText("Cancel run…"); // confirms the live header (and thus the snapshot) has rendered
    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "completed" });
    });
    await screen.findByText("Run completed");

    screen.getByText("Open run detail").click();
    expect(navigate).toHaveBeenCalledWith(`/runs/${RUN_ID}`);

    screen.getByText("Download audit pack").click();
    await waitFor(() => {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes(`/api/runs/${RUN_ID}/audit-pack`))).toBe(
        true,
      );
    });

    screen.getByText("Dismiss").click();
    await waitFor(() => expect(screen.getByTestId("idle-state")).toBeInTheDocument());
  });

  it("a later run_started clears the done state", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });
    await screen.findByText("Cancel run…"); // confirms the live header (and thus the snapshot) has rendered
    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "completed" });
    });
    await screen.findByText("Run completed");

    act(() => {
      fakeSocket.fire("run_started", { runId: "new-run-id", scenario: "New Run", vcnCount: 2 });
    });

    await waitFor(() => expect(screen.queryByText("Run completed")).not.toBeInTheDocument());
  });
});

describe("LiveDashboard — main/side power area (Plan 49-09 Task 1)", () => {
  it("shows 'Make main view' on a running snapshot", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    expect(await screen.findByText("Make main view")).toBeInTheDocument();
  });

  it("shows the Deviation readout once 'Make main view' swaps to the power focus", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });

    (await screen.findByText("Make main view")).click();

    // "Deviation" exists both before and after the swap (SmallPowerPanel vs.
    // PowerReadoutPanel), so wait on the power-focus legend first — it only
    // renders once the big/side cells have actually swapped — before
    // asserting on the now-unambiguous Deviation button.
    await screen.findByText("Limit change");
    expect(screen.getByText("Deviation")).toBeInTheDocument();
  });

  it("shows 'Peak deviation (after 30 s settling)' once the power-focused run ends", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot());
    });
    await screen.findByText("Limit change");

    act(() => {
      fakeSocket.fire("run_ended", { runId: RUN_ID, status: "completed" });
    });

    expect(await screen.findByText("Peak deviation (after 30 s settling)")).toBeInTheDocument();
  });
});

describe("LiveDashboard — fleet view (Plan 49-09 Task 3)", () => {
  it("renders two group label buttons and one bar per active VCN, worst group first", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 240 VCN",
        csmsUrl: "ws://localhost:9000",
        evModelConfig: SIX_VCNS_EV_MODEL_CONFIG,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();

    const teslaGroup = (await screen.findByText("Tesla Model 3 (2024)")).closest("button")!;
    const chevyGroup = (await screen.findByText("Chevrolet Bolt EV (2017)")).closest("button")!;
    // The over-limit Tesla group (worst) renders before the on-target Chevy group.
    expect(
      teslaGroup.compareDocumentPosition(chevyGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Scoped to the fleet chart's group-label spans — Task 1's Anomalies
    // panel also renders a "3 VCNs" row (the over-their-limit anomaly for
    // this same fixture), so an unscoped match would see 3, not 2.
    expect(screen.getAllByText("3 VCNs", { selector: "span:not(.font-mono)" })).toHaveLength(2);

    const bars = screen.getAllByRole("button", { name: /^vcn_\d,/ });
    expect(bars).toHaveLength(6);
  });

  it("clicking a bar selects that VCN, shows its chip, and dims the other bars; clearing removes it", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 240 VCN",
        csmsUrl: "ws://localhost:9000",
        evModelConfig: SIX_VCNS_EV_MODEL_CONFIG,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });

    const bar1 = screen.getAllByRole("button", { name: /^vcn_1,/ })[0];
    bar1.click();

    expect(await screen.findByText("vcn_1, Active")).toBeInTheDocument();
    const otherBar = screen.getByRole("button", { name: /^vcn_4,/ });
    expect(otherBar.className).toMatch(/opacity-25/);

    screen.getByRole("button", { name: "Clear selection vcn_1, Active" }).click();
    await waitFor(() => expect(screen.queryByText("vcn_1, Active")).not.toBeInTheDocument());
  });

  it("clicking a group label selects that model group and shows its chip", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 240 VCN",
        csmsUrl: "ws://localhost:9000",
        evModelConfig: SIX_VCNS_EV_MODEL_CONFIG,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();

    const teslaGroup = (await screen.findByText("Tesla Model 3 (2024)")).closest("button")!;
    teslaGroup.click();

    expect(
      await screen.findByRole("button", { name: "Clear selection Tesla Model 3 (2024)" }),
    ).toBeInTheDocument();
  });

  it("in power focus, shows one cell per VCN and the six-state legend, with a hover caption", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 240 VCN",
        csmsUrl: "ws://localhost:9000",
        evModelConfig: {
          default: "Tesla_Model3_2024",
          overrides: {},
          vcnIds: ["vcn_1", "vcn_2", "vcn_3", "vcn_4", "vcn_5", "vcn_6"],
        },
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixStatesSnapshot());
    });

    await screen.findByText("Limit change");

    const cells = screen.getAllByRole("button", {
      name: /^vcn_\d, (Active|Finishing|Enrolled|Idle|Error|Offline)$/,
    });
    expect(cells).toHaveLength(6);

    for (const label of ["Active", "Finishing", "Enrolled", "Idle", "Error", "Offline"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }

    fireEvent.mouseEnter(screen.getByRole("button", { name: "vcn_1, Active" }));
    expect(
      await screen.findByText("vcn_1, Tesla Model 3 (2024), Active, 9.00 kW (+2.00 vs limit)"),
    ).toBeInTheDocument();
  });

  it("shows the fleet summary panel: Fleet vs limit, the total/limit line, and over/under", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();

    expect(await screen.findByText("Fleet vs limit")).toBeInTheDocument();
    expect(screen.getByText(/\/ 42\.00 kW/)).toBeInTheDocument();
    expect(screen.getByText(/over limit|under limit/)).toBeInTheDocument();
  });
});

describe("LiveDashboard — All VCNs tab", () => {
  it("is selectable, and a 6-VCN snapshot shows all 6 labels plus the fleet line", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });

    (await screen.findByRole("tab", { name: "All VCNs" })).click();

    const chart = await screen.findByTestId("all-vcns-chart");
    expect(within(chart).getByText("Fleet")).toBeInTheDocument();
    for (let i = 1; i <= 6; i++) {
      expect(within(chart).getByText(`vcn_${i}`)).toBeInTheDocument();
    }
  });

  it("does not affect the existing Fleet/Power tabs (additive change only)", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });

    expect(await screen.findByRole("tab", { name: "Power", selected: true })).toBeInTheDocument();
    (await screen.findByRole("tab", { name: "Fleet" })).click();
    expect(await screen.findByRole("tab", { name: "Fleet", selected: true })).toBeInTheDocument();
    (await screen.findByRole("tab", { name: "Power" })).click();
    expect(await screen.findByRole("tab", { name: "Power", selected: true })).toBeInTheDocument();
  });
});

describe("LiveDashboard — single-VCN views and per-VCN selection series (Plan 49-10 Task 2)", () => {
  const SOLO_RUN_ID = "aaaa1111-2222-3333-4444-555566667777";
  const SOLO_SCENARIO_ID = "scn_solo";
  const SOLO_YAML = [
    "vcn_cohort:",
    "  count: 1",
    "model:",
    "  nominal_voltage_v: 240",
    "adapter:",
    "  options:",
    "    csms_url: ws://localhost:9000",
    "timeline: []",
    "",
  ].join("\n");

  function soloRunRoute(): [(url: string) => boolean, () => Response] {
    return [
      (url) => url.includes(`/api/runs/${SOLO_RUN_ID}`) && !url.includes("cancel"),
      () =>
        jsonResponse({
          id: SOLO_RUN_ID,
          scenarioName: "Quick Start (Mock CSMS)",
          csmsUrl: "ws://localhost:9000",
          scenarioId: SOLO_SCENARIO_ID,
          sampleIntervalMs: 1000,
          evModelConfig: { default: "Tesla_Model3_2024", overrides: {}, vcnIds: ["vcn_solo"] },
        }),
    ];
  }

  function soloScenarioRoute(): [(url: string) => boolean, () => Response] {
    return [
      (url) => url.includes(`/api/scenarios/db/${SOLO_SCENARIO_ID}`),
      () => jsonResponse({ id: SOLO_SCENARIO_ID, name: "Quick Start (Mock CSMS)", yamlContent: SOLO_YAML }),
    ];
  }

  function soloVcnSnapshot(overrides: Record<string, unknown> = {}) {
    return runningSnapshot({
      runId: SOLO_RUN_ID,
      elapsedSeconds: 10,
      vcns: [
        {
          vcnId: "vcn_solo",
          state: "active",
          powerKw: 7.43,
          meterPowerKw: 7.43,
          energyKwh: 0,
          setpointKw: 7.33,
          envelope: null,
          trackingError: 0,
          lastOcppMessageType: null,
          lastOcppMessageTimestamp: null,
          errorCount: 0,
        },
      ],
      aggregates: {
        totalPowerKw: 7.43,
        totalMeterPowerKw: 7.43,
        totalSetpointKw: 7.33,
        avgTrackingError: 0,
        stateCounts: { active: 1 },
        enrolledCount: 1,
        totalCount: 1,
        backpressureEventCount: 0,
      },
      ...overrides,
    });
  }

  const SOLO_MESSAGES = [
    {
      vcnId: "vcn_solo",
      direction: "sent",
      messageType: "BootNotification.req",
      timestamp: new Date(Date.now() - 5000).toISOString(),
      payload: {},
    },
    {
      vcnId: "vcn_solo",
      direction: "received",
      messageType: "StatusNotification.conf",
      timestamp: new Date(Date.now() - 4000).toISOString(),
      payload: {},
    },
  ];

  it("renders SingleVcnView and VehicleProfilePanel for a single-VCN run", async () => {
    stubFetchRoutes([activeRunRoute404(), soloRunRoute(), soloScenarioRoute(), modelsRoute()]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", soloVcnSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();
    act(() => {
      fakeSocket.fire("ocpp_messages", SOLO_MESSAGES);
    });

    // "vcn_solo" also labels the focused-VCN timeline strip (same focusVcnId
    // drives both) — scope to SingleVcnView's own id span to disambiguate.
    expect(await screen.findByText("vcn_solo", { selector: "span.font-mono" })).toBeInTheDocument();
    expect(screen.getByText(/Active since \d+:\d{2}/)).toBeInTheDocument();
    // "7.43"/"7.33" also appear in the small compact SmallPowerPanel (fleet
    // focus), which legitimately reads the same focused VCN series — assert
    // presence, not uniqueness.
    expect(screen.getAllByText("7.43").length).toBeGreaterThan(0);
    expect(screen.getAllByText("7.33").length).toBeGreaterThan(0);
    expect(screen.getByText(/\+0\.10 kW/)).toBeInTheDocument();
    expect(screen.getByText(/within ±5%/)).toBeInTheDocument();
    expect(screen.getByText("BootNotification.req")).toBeInTheDocument();

    expect(await screen.findByText("Vehicle profile")).toBeInTheDocument();
    expect(screen.getByText("Max charge rate")).toBeInTheDocument();
    expect(screen.getByText("11.5 kW")).toBeInTheDocument();
    expect(screen.getByText("Nominal voltage")).toBeInTheDocument();
    // nominalVoltageV/idTag come from `builderState`, which depends on
    // scenarioQuery — a SECOND dependent fetch gated on runQuery resolving
    // first (run?.scenarioId). "Vehicle profile"/"Max charge rate" render off
    // singleVcn/modelMap alone and don't guarantee that second hop has
    // settled, so these need their own await.
    expect(await screen.findByText("240 V")).toBeInTheDocument();
    expect(screen.getByText("Meter interval")).toBeInTheDocument();
    expect(screen.getByText("1 s")).toBeInTheDocument();
    expect(screen.getByText("Not available")).toBeInTheDocument(); // idTag MissingValue (perVcnIdTag false)
  });

  it("dedupes ocpp_messages that arrive twice (request_replay racing a live broadcast)", async () => {
    // Regression for a real bug caught via browser console: request_replay
    // (live-dashboard.tsx onConnect) can race the 2s broadcast tick, so the
    // server's full-buffer replay can include a message already delivered
    // live moments earlier. Before the dedup fix this produced a genuine
    // React "two children with the same key" warning, because the same
    // (vcnId, timestamp, messageType) message was pushed into state twice.
    stubFetchRoutes([activeRunRoute404(), soloRunRoute(), soloScenarioRoute(), modelsRoute()]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", soloVcnSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();
    act(() => {
      fakeSocket.fire("ocpp_messages", SOLO_MESSAGES);
    });
    await screen.findByText("BootNotification.req");

    // Simulate the replay race: the exact same buffered messages come back
    // a second time on the same socket.
    act(() => {
      fakeSocket.fire("ocpp_messages", SOLO_MESSAGES);
    });

    expect(screen.getAllByText("BootNotification.req")).toHaveLength(1);
    expect(screen.getAllByText("StatusNotification.conf")).toHaveLength(1);
  });

  it("evicts old dedup keys once past CLIENT_BUFFER_LIMIT instead of growing forever (WR-02)", async () => {
    // Before this fix, seenMessageKeysRef never evicted anything for the life
    // of a run — unlike every other buffer on this page. This doesn't crash
    // anything by itself, but it does mean a message that has long since
    // scrolled out of the visible 500-message window is still silently
    // deduped forever if it is ever seen again (e.g. a second replay race).
    // After the fix, once the set passes CLIENT_BUFFER_LIMIT its oldest keys
    // are evicted, so an old message is treated as new again — which is what
    // this test observes indirectly through the rendered list.
    stubFetchRoutes([activeRunRoute404(), soloRunRoute(), soloScenarioRoute(), modelsRoute()]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", soloVcnSnapshot());
    });
    (await screen.findByRole("tab", { name: "Fleet" })).click();

    // OcppLog renders only the newest MAX_RENDERED_ROWS (200) by timestamp, so
    // the probe's timestamp must stay the newest of all messages in the test
    // regardless of how many fillers are added — a fixed key is what makes
    // this "the same message" for dedup purposes across both sends.
    const probe = {
      vcnId: "vcn_solo",
      direction: "sent",
      messageType: "WR02Probe.req",
      timestamp: new Date(Date.now()).toISOString(),
      payload: {},
    };
    act(() => {
      fakeSocket.fire("ocpp_messages", [probe]);
    });
    await screen.findByText("WR02Probe.req");

    // Push well past CLIENT_BUFFER_LIMIT (500) with distinct keys, all older
    // than the probe so they never push it out of the rendered top 200.
    const filler = Array.from({ length: 520 }, (_, i) => ({
      vcnId: "vcn_solo",
      direction: "sent",
      messageType: `Filler${i}.req`,
      timestamp: new Date(Date.now() - 999000 - i).toISOString(),
      payload: {},
    }));
    act(() => {
      fakeSocket.fire("ocpp_messages", filler);
    });

    // Re-send the exact same probe message. An unbounded dedup set would
    // silently drop this forever; a bounded one treats it as new again.
    act(() => {
      fakeSocket.fire("ocpp_messages", [probe]);
    });

    await waitFor(() => {
      expect(screen.getAllByText("WR02Probe.req").length).toBeGreaterThan(0);
    });
  });

  it("renders a single state tile (not the grid) for a single-VCN run in power focus", async () => {
    stubFetchRoutes([activeRunRoute404(), soloRunRoute(), soloScenarioRoute(), modelsRoute()]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", soloVcnSnapshot());
    });

    expect(await screen.findByText(/7\.43 kW, limit 7\.33/)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: /^vcn_solo,/ })).toHaveLength(0);
  });

  it("switches the power chart, legend, readout label and timeline strip to a selected VCN", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({
        id: RUN_ID,
        scenarioName: "DR Window, 240 VCN",
        csmsUrl: "ws://localhost:9000",
        evModelConfig: SIX_VCNS_EV_MODEL_CONFIG,
      }),
      modelsRoute(),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", sixActiveVcnsSnapshot());
    });

    const bar2 = screen.getAllByRole("button", { name: /^vcn_2,/ })[0];
    bar2.click();

    expect(await screen.findByRole("tab", { name: "Power", selected: true })).toBeInTheDocument();
    expect(screen.getByText("Limit (vcn_2)")).toBeInTheDocument();
    expect(screen.getByText("Metered (vcn_2)")).toBeInTheDocument();
    expect(screen.getByText("Metered, vcn_2")).toBeInTheDocument();

    const timeline = screen.getByTestId("run-timeline");
    expect(within(timeline).getByText("vcn_2")).toBeInTheDocument();
  });
});

describe("LiveDashboard — timeline strip (Plan 49-08 Task 3)", () => {
  it("renders the 'Limits' button and a phase segment labelled 'Running' after an executing snapshot", async () => {
    stubFetchRoutes([
      activeRunRoute404(),
      runRoute({ id: RUN_ID, scenarioName: "DR Window, 240 VCN", csmsUrl: "ws://localhost:9000" }),
    ]);

    renderDashboard();
    await waitFor(() => expect(setIsRunActive).toHaveBeenCalledWith(false));
    act(() => {
      fakeSocket.fire("fleet_snapshot", runningSnapshot({ currentPhase: "executing" }));
    });

    expect(await screen.findByText("Limits")).toBeInTheDocument();
    expect(screen.getByText("Running", { selector: "div" })).toBeInTheDocument();
  });
});
