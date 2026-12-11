// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * ScenarioTimeline characterization tests.
 *
 * These tests pin the current behavior before the visual timeline rebuild. They
 * intentionally assert existing DOM classes/labels/drag math, including details
 * that are likely to change visually but should not silently break behavior.
 */
import React from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BuilderState, ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import { SITE_LIMIT_ACTION, SITE_LIMIT_ROW_ID } from "../../../lib/siteLimitConstants.js";
import { blockColor } from "./blockColors";
import { formatScenarioClock } from "@/lib/builder-time";
import { formatDuration } from "@/lib/format";

void React;

vi.mock("dnd-timeline", async () => {
  const ReactModule = await import("react");
  type Range = { start: number; end: number };
  const TimelineContextValue = ReactModule.createContext<{
    range: Range;
    setTimelineRef: (node: HTMLDivElement | null) => void;
  }>({
    range: { start: 0, end: 60_000 },
    setTimelineRef: () => undefined,
  });

  return {
    TimelineContext: ({
      range,
      children,
    }: {
      range: Range;
      children: React.ReactNode;
    }) => (
      <TimelineContextValue.Provider
        value={{ range, setTimelineRef: () => undefined }}
      >
        {children}
      </TimelineContextValue.Provider>
    ),
    useTimelineContext: () => ReactModule.useContext(TimelineContextValue),
  };
});

// D-03 (Plan 51-08 Task 1): ScenarioTimeline no longer imports BlockPopover,
// FleetSessionBlockEditor or SiteLimitBlockEditor — the select-only click
// model renders every block/marker button directly, with no anchored editor.
// The three vi.mock blocks that used to stub those imports are gone.

const { ScenarioTimeline } = await import("./ScenarioTimeline.js");

function makeBlock(overrides: Partial<ScenarioBlock> = {}): ScenarioBlock {
  return {
    id: "block-1",
    action: "control.setpoint",
    target: "all",
    rowId: "all",
    span: { start: 10_000, end: 30_000 },
    params: { kw: 25 },
    label: "Setpoint 25 kW",
    blockKind: "duration",
    ...overrides,
  };
}

function makeState(blocks: ScenarioBlock[] = [makeBlock()]): BuilderState {
  return {
    name: "Timeline characterization",
    description: "",
    vcnCount: 1,
    startTime: 0,
    mode: "fleet",
    blocks,
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
    physicsSampleIntervalMs: 50,
    siteCapKw: null,
    skipScpWait: false,
    perVcnIdTag: false,
    authBasic: false,
    nominalVoltageV: 240,
    cbidPrefix: "VCN-BENCH",
    cbidOverrides: {},
  };
}

function makeProps(overrides: Partial<React.ComponentProps<typeof ScenarioTimeline>> = {}) {
  return {
    state: makeState(),
    onStateChange: vi.fn(),
    onEndCoalesce: vi.fn(),
    validationErrors: [],
    onBlockClick: vi.fn(),
    onViewRangeChange: vi.fn(),
    labelWidth: 120,
    ...overrides,
  };
}

function renderTimeline(
  overrides: Partial<React.ComponentProps<typeof ScenarioTimeline>> = {},
) {
  const props = makeProps(overrides);
  const result = render(<ScenarioTimeline {...props} />);
  return { ...result, props };
}

function getBlockShell(label: string): HTMLElement {
  const labelNode = screen.getAllByText(label).find((node) =>
    node.hasAttribute("data-block-label"),
  );
  if (!labelNode) {
    throw new Error(`Could not find rendered block label: ${label}`);
  }
  const shell = labelNode.closest("button");
  if (!shell) {
    throw new Error(`Could not find block shell for: ${label}`);
  }
  return shell;
}

function latestChangedBlock(onStateChange: ReturnType<typeof vi.fn>, id = "block-1") {
  const nextState = onStateChange.mock.calls.at(-1)?.[0] as BuilderState | undefined;
  return nextState?.blocks.find((block) => block.id === id);
}

function drag(element: HTMLElement, fromX: number, toX: number) {
  fireEvent.mouseDown(element, { button: 0, clientX: fromX });
  fireEvent.mouseMove(window, { clientX: toX });
  fireEvent.mouseUp(window);
}

// jsdom doesn't implement pointer capture (review finding 51-02 LOW); the
// project-wide stub in client/src/test-setup.ts already installs no-op
// setPointerCapture/releasePointerCapture/hasPointerCapture on
// Element.prototype (hasPointerCapture always reports false there — see
// ScenarioTimeline.tsx's endOverviewDrag comment for why release is
// unconditional, not gated on it). Individual tests below spy on the three
// methods via vi.spyOn to assert they were called.

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function getRect(this: HTMLElement) {
      const width = this.hasAttribute("data-timeline-track") ? 600 : 720;
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: width,
        bottom: 80,
        width,
        height: 80,
        toJSON: () => ({}),
      };
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ScenarioTimeline geometry", () => {
  it("renders a duration block at the current percent position and width", () => {
    renderTimeline();

    const block = getBlockShell("Setpoint 25 kW");

    expect(parseFloat(block.style.left)).toBeCloseTo((10_000 / 60_000) * 100, 5);
    expect(parseFloat(block.style.width)).toBeCloseTo((20_000 / 60_000) * 100, 5);
    expect(screen.getAllByText("Setpoint 25 kW")).toHaveLength(2);
  });

  it("recomputes block geometry after wheel zoom and exposes the Fit reset", async () => {
    const { container, props } = renderTimeline();
    const scrollArea = container.querySelector('[data-testid="timeline-scroll-area"]');
    expect(scrollArea).not.toBeNull();

    fireEvent.wheel(scrollArea as Element, {
      clientX: 240,
      deltaY: -100,
      deltaX: 0,
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Fit" })).toBeTruthy();
    });

    const zoomFactor = Math.exp(-100 * 0.0015);
    const visibleSpan = 60_000 * zoomFactor;
    const block = getBlockShell("Setpoint 25 kW");
    expect(parseFloat(block.style.left)).toBeCloseTo((10_000 / visibleSpan) * 100, 5);
    expect(parseFloat(block.style.width)).toBeCloseTo((20_000 / visibleSpan) * 100, 5);
    expect(props.onViewRangeChange).toHaveBeenLastCalledWith({
      start: 0,
      end: visibleSpan,
    });
  });
});

describe("ScenarioTimeline selection and handles", () => {
  it("marks a selected non-fleet duration block with the current white ring DOM state", () => {
    const onBlockClick = vi.fn();
    renderTimeline({ selectedBlockId: "block-1", onBlockClick });

    const block = getBlockShell("Setpoint 25 kW");

    expect(block.className).toContain("ring-2");
    expect(block.className).toContain("ring-white");
    expect(block.style.zIndex).toBe("10");

    fireEvent.click(block);
    expect(onBlockClick).toHaveBeenCalledWith("block-1");
  });

  it("keeps invisible resize handles present and hit-testable in the DOM", () => {
    renderTimeline();

    const leftHandle = screen.getByTitle("Drag to change start time");
    const rightHandle = screen.getByTitle("Drag to change duration");

    for (const handle of [leftHandle, rightHandle]) {
      expect(handle.className).toContain("absolute");
      expect(handle.className).toContain("w-2");
      expect(handle.className).toContain("cursor-ew-resize");
      expect(handle.className).toContain("bg-black/0");
      expect(handle.className).toContain("hover:bg-white/40");
      expect(handle.className).toContain("z-20");
    }
  });
});

describe("ScenarioTimeline drag and resize characterization", () => {
  it("drags a duration block by snapped seconds and ends the coalesced gesture", () => {
    const onStateChange = vi.fn();
    const onEndCoalesce = vi.fn();
    renderTimeline({ onStateChange, onEndCoalesce });

    drag(getBlockShell("Setpoint 25 kW"), 100, 150);

    const changedBlock = latestChangedBlock(onStateChange);
    expect(changedBlock?.span).toEqual({ start: 15_000, end: 35_000 });
    expect(onStateChange.mock.calls.at(-1)?.[1]).toEqual({
      coalesceKey: "drag:block-1:move",
    });
    expect(onEndCoalesce).toHaveBeenCalledTimes(1);
  });

  it("clamps a dragged duration block at the left boundary", () => {
    const onStateChange = vi.fn();
    renderTimeline({ onStateChange });

    drag(getBlockShell("Setpoint 25 kW"), 100, -100);

    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 0,
      end: 20_000,
    });
  });

  it("resizes from the right edge and clamps to the current one-second minimum duration", () => {
    const onStateChange = vi.fn();
    renderTimeline({ onStateChange });

    drag(screen.getByTitle("Drag to change duration"), 100, 150);
    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 10_000,
      end: 35_000,
    });

    onStateChange.mockClear();
    drag(screen.getByTitle("Drag to change duration"), 100, -200);
    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 10_000,
      end: 11_000,
    });
  });

  it("resizes from the left edge and clamps to the boundary and one-second minimum duration", () => {
    const onStateChange = vi.fn();
    renderTimeline({ onStateChange });

    drag(screen.getByTitle("Drag to change start time"), 100, 150);
    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 15_000,
      end: 30_000,
    });

    onStateChange.mockClear();
    drag(screen.getByTitle("Drag to change start time"), 100, 400);
    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 29_000,
      end: 30_000,
    });

    onStateChange.mockClear();
    drag(screen.getByTitle("Drag to change start time"), 100, -100);
    expect(latestChangedBlock(onStateChange)?.span).toEqual({
      start: 0,
      end: 30_000,
    });
  });
});

describe("ScenarioTimeline markers", () => {
  it("renders marker overlays for lifecycle and program actions with current labels", () => {
    const markers = [
      makeBlock({
        id: "start",
        action: "control.session.start",
        span: { start: 0, end: 2_000 },
        label: "Session Start",
        blockKind: "marker",
      }),
      makeBlock({
        id: "stop",
        action: "control.session.stop",
        span: { start: 10_000, end: 12_000 },
        label: "Session Stop",
        blockKind: "marker",
      }),
      makeBlock({
        id: "enroll",
        action: "program.enroll",
        span: { start: 20_000, end: 22_000 },
        label: "Enroll",
        blockKind: "marker",
      }),
      makeBlock({
        id: "unenroll",
        action: "program.unenroll",
        span: { start: 30_000, end: 32_000 },
        label: "Unenroll",
        blockKind: "marker",
      }),
    ];

    renderTimeline({ state: makeState(markers) });

    expect(screen.getByText("Start")).toBeTruthy();
    expect(screen.getByText("Stop")).toBeTruthy();
    expect(screen.getByText("Enroll")).toBeTruthy();
    expect(screen.getByText("Unenroll")).toBeTruthy();
    expect(screen.getByText("(markers only)")).toBeTruthy();
  });

  it("shows a drawn svg error indicator plus sr-only text on invalid markers (Plan 47-08: no bare emoji)", () => {
    const marker = makeBlock({
      id: "start",
      action: "control.session.start",
      span: { start: 5_000, end: 7_000 },
      label: "Session Start",
      blockKind: "marker",
    });
    const validationErrors: ValidationError[] = [
      {
        blockId: "start",
        message: "Marker overlaps another event",
        severity: "warning",
      },
    ];

    renderTimeline({ state: makeState([marker]), validationErrors });

    // The label text is bare ("Start"), never "Start ⚠" — the glyph is gone.
    expect(screen.getByText("Start")).toBeTruthy();
    expect(screen.queryByText(/⚠/)).toBeNull();
    // A drawn svg icon (aria-hidden) plus an sr-only "has errors" label replace it.
    const labelButton = screen.getByText("Start").closest("button");
    expect(labelButton).toBeTruthy();
    expect(labelButton?.querySelector("svg")).toBeTruthy();
    expect(screen.getByText("has errors")).toBeTruthy();
    expect(screen.getByTitle("Marker overlaps another event")).toBeTruthy();
  });
});

describe("ScenarioTimeline keyboard and empty/dense states", () => {
  it("exposes keyboard selection on duration blocks (Plan 47-08): Enter calls the select handler", async () => {
    const onBlockClick = vi.fn();
    renderTimeline({ onBlockClick });

    const block = getBlockShell("Setpoint 25 kW");
    // A real <button> — no manual role/tabindex shims needed.
    expect(block.tagName).toBe("BUTTON");
    expect(block.getAttribute("role")).toBeNull();
    expect(block.getAttribute("tabindex")).toBeNull();

    block.focus();
    const user = userEvent.setup();
    await user.keyboard("{Enter}");

    expect(onBlockClick).toHaveBeenCalledWith("block-1");
  });

  it("renders the current empty state label when no blocks exist", () => {
    renderTimeline({ state: makeState([]) });

    expect(screen.getByText("No blocks")).toBeTruthy();
  });

  it("renders a dense 45-block schedule without throwing", () => {
    const blocks = Array.from({ length: 45 }, (_, index) =>
      makeBlock({
        id: `block-${index}`,
        label: `Block ${index}`,
        span: {
          start: index * 1_000,
          end: index * 1_000 + 5_000,
        },
      }),
    );

    renderTimeline({ state: makeState(blocks) });

    for (const block of blocks) {
      expect(screen.getAllByText(block.label).length).toBeGreaterThan(0);
    }
  });
});

describe("ScenarioTimeline a11y: markers, site-limit blocks, and hint copy (Plan 47-08)", () => {
  it("renders a marker as a real button; Enter calls the select handler", async () => {
    const onBlockClick = vi.fn();
    const marker = makeBlock({
      id: "start",
      action: "control.session.start",
      span: { start: 5_000, end: 7_000 },
      label: "Session Start",
      blockKind: "marker",
    });

    renderTimeline({ state: makeState([marker]), onBlockClick });

    const markerButton = screen.getByText("Start").closest("button");
    expect(markerButton).toBeTruthy();
    expect(markerButton?.tagName).toBe("BUTTON");

    markerButton?.focus();
    const user = userEvent.setup();
    await user.keyboard("{Enter}");

    expect(onBlockClick).toHaveBeenCalledWith("start");
  });

  it("renders a site-limit duration block as a real button", () => {
    const siteLimitBlock = makeBlock({
      id: "sl-1",
      action: SITE_LIMIT_ACTION,
      rowId: SITE_LIMIT_ROW_ID,
      target: SITE_LIMIT_ROW_ID,
      span: { start: 0, end: 20_000 },
      label: "50 kW",
      blockKind: "duration",
      params: { kw: 50 },
    });

    renderTimeline({ state: makeState([siteLimitBlock]) });

    const block = getBlockShell("50 kW");
    expect(block.tagName).toBe("BUTTON");
  });

  it("renders the updated zoom hint copy (COPY-01)", () => {
    renderTimeline();

    expect(screen.getByText("Scroll zooms, Shift+scroll pans")).toBeTruthy();
    expect(screen.queryByText(/Scroll to zoom/)).toBeNull();
  });
});

describe("ScenarioTimeline select-only click model (Plan 51-08 Task 1, D-03)", () => {
  it("clicking a fleet session bar calls onBlockClick and renders no anchored editor", () => {
    const onBlockClick = vi.fn();
    const fleetBlock = makeBlock({
      id: "fs-1",
      action: "control.session.start",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 0, end: 30_000 },
      label: "vcn_0",
      blockKind: "duration",
      params: {},
    });

    renderTimeline({ state: makeState([fleetBlock]), onBlockClick });

    const block = getBlockShell("vcn_0");
    fireEvent.click(block);

    expect(onBlockClick).toHaveBeenCalledWith("fs-1");
    // D-03: no edit popover/dialog renders — just the button shell itself.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a selected fleet session bar carries the white selection ring (ROADMAP criterion 2 — previously excluded)", () => {
    const fleetBlock = makeBlock({
      id: "fs-1",
      action: "control.session.start",
      target: "vcn_0",
      rowId: "vcn_0",
      span: { start: 0, end: 30_000 },
      label: "vcn_0",
      blockKind: "duration",
      params: {},
    });

    renderTimeline({ state: makeState([fleetBlock]), selectedBlockId: "fs-1" });

    const block = getBlockShell("vcn_0");
    expect(block.className).toContain("ring-2");
    expect(block.className).toContain("ring-white");
  });

  it("clicking a site-limit bar calls onBlockClick and renders no anchored editor", () => {
    const onBlockClick = vi.fn();
    const siteLimitBlock = makeBlock({
      id: "sl-1",
      action: SITE_LIMIT_ACTION,
      rowId: SITE_LIMIT_ROW_ID,
      target: SITE_LIMIT_ROW_ID,
      span: { start: 0, end: 20_000 },
      label: "50 kW",
      blockKind: "duration",
      params: { kw: 50 },
    });

    renderTimeline({ state: makeState([siteLimitBlock]), onBlockClick });

    const block = getBlockShell("50 kW");
    fireEvent.click(block);

    expect(onBlockClick).toHaveBeenCalledWith("sl-1");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("clicking a marker calls onBlockClick and renders no anchored editor", () => {
    const onBlockClick = vi.fn();
    const marker = makeBlock({
      id: "start",
      action: "control.session.start",
      span: { start: 5_000, end: 7_000 },
      label: "Session Start",
      blockKind: "marker",
    });

    renderTimeline({ state: makeState([marker]), onBlockClick });

    const markerButton = screen.getByText("Start").closest("button");
    expect(markerButton).toBeTruthy();
    fireEvent.click(markerButton as HTMLElement);

    expect(onBlockClick).toHaveBeenCalledWith("start");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ScenarioTimeline v3 chrome (Plan 51-02 Task 1)", () => {
  it("renders a block's fill colour from blockColor(action)", () => {
    renderTimeline();

    const block = getBlockShell("Setpoint 25 kW");
    const fill = block.querySelector('[aria-hidden="true"]') as HTMLElement | null;
    expect(fill).toBeTruthy();
    expect(fill?.style.background).toBe(blockColor("control.setpoint"));
  });

  it("renders the site-limit row labelled 'Site limit' with a dashed-border band", () => {
    const siteLimitBlock = makeBlock({
      id: "sl-1",
      action: SITE_LIMIT_ACTION,
      rowId: SITE_LIMIT_ROW_ID,
      target: SITE_LIMIT_ROW_ID,
      span: { start: 0, end: 20_000 },
      label: "50 kW",
      blockKind: "duration",
      params: { kw: 50 },
    });

    renderTimeline({ state: makeState([siteLimitBlock]) });

    expect(screen.getByText("Site limit")).toBeTruthy();
    expect(screen.queryByText("Site Limit (kW)")).toBeNull();

    const block = getBlockShell("50 kW");
    const dashedBand = block.querySelector(".border-dashed");
    expect(dashedBand).toBeTruthy();
  });

  it("renders the label column and marker overlay at a 112px labelWidth", () => {
    const marker = makeBlock({
      id: "start",
      action: "control.session.start",
      span: { start: 5_000, end: 7_000 },
      label: "Session Start",
      blockKind: "marker",
    });
    const { container } = renderTimeline({
      state: makeState([marker]),
      labelWidth: 112,
    });

    const overlay = container.querySelector('[style*="left: 112px"]');
    expect(overlay).toBeTruthy();
  });

  it("ignores a wheel event over the label column at labelWidth 190 (default)", () => {
    const { container, props } = renderTimeline({ labelWidth: undefined });
    const scrollArea = container.querySelector('[data-testid="timeline-scroll-area"]');
    expect(scrollArea).not.toBeNull();

    const beforeLeft = getBlockShell("Setpoint 25 kW").style.left;
    fireEvent.wheel(scrollArea as Element, { clientX: 100, deltaY: -100, deltaX: 0 });

    expect(getBlockShell("Setpoint 25 kW").style.left).toBe(beforeLeft);
    // The natural (unzoomed) range never calls onViewRangeChange a second
    // time with a different value, since the wheel was ignored.
    expect(props.onViewRangeChange).toHaveBeenCalledTimes(1);
  });

  it("ignores a wheel event over the label column at labelWidth 112", () => {
    const { container, props } = renderTimeline({ labelWidth: 112 });
    const scrollArea = container.querySelector('[data-testid="timeline-scroll-area"]');
    expect(scrollArea).not.toBeNull();

    const beforeLeft = getBlockShell("Setpoint 25 kW").style.left;
    fireEvent.wheel(scrollArea as Element, { clientX: 50, deltaY: -100, deltaX: 0 });

    expect(getBlockShell("Setpoint 25 kW").style.left).toBe(beforeLeft);
    expect(props.onViewRangeChange).toHaveBeenCalledTimes(1);
  });
});

describe("ScenarioTimeline overview scrubber (Plan 51-02 Task 2)", () => {
  // A single block ending at 570_000ms gives computeNaturalRange a total of
  // exactly 600_000ms (10 min) — long enough that all three short-dataset
  // zoom presets (5/2/1 min) qualify as "shorter than the natural span".
  function makeTenMinuteState(): BuilderState {
    return makeState([
      makeBlock({ span: { start: 0, end: 570_000 }, label: "Setpoint 25 kW" }),
    ]);
  }

  it("shows 'Whole run' / 'Showing all <duration>' and an active Fit preset when unzoomed", () => {
    renderTimeline({ state: makeTenMinuteState() });

    expect(screen.getByText("Whole run")).toBeTruthy();
    expect(screen.getByText(`Showing all ${formatDuration(600)}`)).toBeTruthy();

    const fit = screen.getByRole("button", { name: "Fit" });
    expect(fit.getAttribute("aria-pressed")).toBe("true");

    const strip = screen.getByTestId("timeline-overview");
    const windowEl = strip.lastElementChild as HTMLElement;
    expect(windowEl.style.left).toBe("0%");
    expect(windowEl.style.width).toBe("100%");
  });

  it("offers the short-dataset presets, filtered to spans shorter than the natural length", () => {
    renderTimeline({ state: makeTenMinuteState() });

    expect(screen.getByRole("button", { name: "5 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "2 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 min" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "2 h" })).toBeNull();
    expect(screen.queryByRole("button", { name: "30 min" })).toBeNull();
  });

  it("offers the long-dataset presets at or above a 2h natural span", () => {
    const threeHourState = makeState([
      makeBlock({ span: { start: 0, end: 10_770_000 }, label: "Setpoint 25 kW" }),
    ]);
    renderTimeline({ state: threeHourState });

    expect(screen.getByRole("button", { name: "2 h" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "30 min" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "10 min" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "5 min" })).toBeNull();
  });

  it("clicking a preset sets the span centred on the view midpoint, clamped, and calls onViewRangeChange; Fit restores the natural range", async () => {
    const onViewRangeChange = vi.fn();
    renderTimeline({ state: makeTenMinuteState(), onViewRangeChange });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "1 min" }));

    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 270_000, end: 330_000 });
    expect(screen.getByRole("button", { name: "1 min" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Fit" }).getAttribute("aria-pressed")).toBe("false");

    await user.click(screen.getByRole("button", { name: "Fit" }));
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 0, end: 600_000 });
  });

  it("reads 'Showing m:ss–m:ss of m:ss' once zoomed", async () => {
    renderTimeline({ state: makeTenMinuteState() });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "1 min" }));

    expect(
      screen.getByText(
        `Showing ${formatScenarioClock(270_000)}–${formatScenarioClock(330_000)} of ${formatScenarioClock(600_000)}`,
      ),
    ).toBeTruthy();
  });

  it("the strip ignores pointerdown entirely when not zoomed (no capture, no view change)", () => {
    const onViewRangeChange = vi.fn();
    renderTimeline({ state: makeTenMinuteState(), onViewRangeChange });
    const setCaptureSpy = vi.spyOn(HTMLElement.prototype, "setPointerCapture");
    onViewRangeChange.mockClear();

    const strip = screen.getByTestId("timeline-overview");
    fireEvent.pointerDown(strip, { clientX: 100, pointerId: 1 });

    expect(setCaptureSpy).not.toHaveBeenCalled();
    expect(onViewRangeChange).not.toHaveBeenCalled();
  });

  it("carries the touch-none class on the strip", () => {
    renderTimeline({ state: makeTenMinuteState() });
    expect(screen.getByTestId("timeline-overview").className).toContain("touch-none");
  });

  it("every zoom preset has the min-w-11 class and a before: hit-area extension (PD-51-17)", () => {
    renderTimeline({ state: makeTenMinuteState() });

    for (const name of ["Fit", "5 min", "2 min", "1 min"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn.className).toContain("min-w-11");
      expect(btn.className).toContain("before:absolute");
      expect(btn.className).toContain("before:-inset-y-1.5");
    }
  });

  it("pointerdown captures the pointer and pointermove pans the zoomed view by the same fraction of the total", async () => {
    const onViewRangeChange = vi.fn();
    renderTimeline({ state: makeTenMinuteState(), onViewRangeChange });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "2 min" }));
    // Zoomed to span 120_000ms centred on 300_000 -> [240_000, 360_000].
    onViewRangeChange.mockClear();

    const setCaptureSpy = vi.spyOn(HTMLElement.prototype, "setPointerCapture");
    const strip = screen.getByTestId("timeline-overview");

    // rect is mocked to {left:0, width:720}; fraction = clientX/720.
    fireEvent.pointerDown(strip, { clientX: 72, pointerId: 7 });
    expect(setCaptureSpy).toHaveBeenCalledWith(7);
    // fraction 0.1 * 600_000 = 60_000, outside [240_000,360_000] -> offset = span/2 = 60_000
    // newStart = clamp(60_000 - 60_000, 0, 480_000) = 0
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 0, end: 120_000 });

    fireEvent.pointerMove(strip, { clientX: 144, pointerId: 7 });
    // fraction 0.2 * 600_000 = 120_000; newStart = clamp(120_000 - 60_000, 0, 480_000) = 60_000
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 60_000, end: 180_000 });

    const releaseSpy = vi.spyOn(HTMLElement.prototype, "releasePointerCapture");
    fireEvent.pointerUp(strip, { clientX: 144, pointerId: 7 });
    expect(releaseSpy).toHaveBeenCalledWith(7);

    const callsBeforeStrayMove = onViewRangeChange.mock.calls.length;
    fireEvent.pointerMove(strip, { clientX: 400, pointerId: 7 });
    expect(onViewRangeChange.mock.calls.length).toBe(callsBeforeStrayMove);
  });

  it("dragging past either end of the strip pins the window to that end, keeping the span unchanged", async () => {
    const onViewRangeChange = vi.fn();
    renderTimeline({ state: makeTenMinuteState(), onViewRangeChange });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "2 min" }));
    onViewRangeChange.mockClear();

    const strip = screen.getByTestId("timeline-overview");

    // Press far left (t=0, offset=span/2 since outside the current window) -> start pins to 0.
    fireEvent.pointerDown(strip, { clientX: 0, pointerId: 3 });
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 0, end: 120_000 });

    // Move far past the right edge -> end pins to total, span unchanged.
    fireEvent.pointerMove(strip, { clientX: 100_000, pointerId: 3 });
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 480_000, end: 600_000 });

    fireEvent.pointerUp(strip, { clientX: 100_000, pointerId: 3 });
  });

  it("draws an expected-power polyline and a dashed limit polyline when overviewSeries is provided", () => {
    const { container } = renderTimeline({
      state: makeTenMinuteState(),
      overviewSeries: [
        { t: 0, expectedKw: 10, siteLimitKw: 5 },
        { t: 300_000, expectedKw: 20, siteLimitKw: null },
      ],
    });

    const polylines = container.querySelectorAll("polyline");
    expect(polylines.length).toBe(2);
    expect(polylines[0].getAttribute("stroke")).toBe("var(--data-primary)");
    expect(polylines[1].getAttribute("stroke")).toBe("var(--data-limit)");
    expect(polylines[1].getAttribute("stroke-dasharray")).toBe("4 3");
  });

  it("renders Timeline body tick labels via formatScenarioClock, spaced by timeTickStep(spanSeconds)", () => {
    const { container } = renderTimeline({ state: makeTenMinuteState() });

    const ticks = container.querySelectorAll(".absolute.top-1");
    const labels = Array.from(ticks).map((el) => el.textContent);
    expect(labels).toEqual(["0:00", "2:00", "4:00", "6:00", "8:00", "10:00"]);
  });

  // Regression (found 2026-11-23 via a live-browser check of Phase 51): the
  // overview strip used to space its own tick labels on a fixed 2-min step
  // regardless of run length, instead of the shared timeTickStep table the
  // Timeline body ticks (above) already use correctly. For the default 1h
  // blank-scenario case that produced 29 overlapping labels, rendering as
  // illegible mush. It now uses timeTickStep(totalSeconds), same as the
  // Timeline body.
  it("the overview strip's own ticks use timeTickStep(totalSeconds), not a fixed 2-min step — 1h default blank-scenario case", () => {
    // One block ending at 3_570_000ms -> computeNaturalRange total of
    // exactly 3_600_000ms (1h), matching the real app's default blank
    // scenario once a session block's default 60-min departure is added.
    const oneHourState = makeState([
      makeBlock({ span: { start: 0, end: 3_570_000 }, label: "Setpoint 25 kW" }),
    ]);
    renderTimeline({ state: oneHourState });

    const strip = screen.getByTestId("timeline-overview");
    const labels = Array.from(strip.querySelectorAll(":scope > span")).map((el) => el.textContent);
    expect(labels).toEqual(["10:00", "20:00", "30:00", "40:00", "50:00"]);
  });

  it("the overview strip's own ticks use timeTickStep(totalSeconds) for a longer (3h) run too", () => {
    const threeHourState = makeState([
      makeBlock({ span: { start: 0, end: 10_770_000 }, label: "Setpoint 25 kW" }),
    ]);
    renderTimeline({ state: threeHourState });

    const strip = screen.getByTestId("timeline-overview");
    const labels = Array.from(strip.querySelectorAll(":scope > span")).map((el) => el.textContent);
    expect(labels).toEqual(["30:00", "1:00:00", "1:30:00", "2:00:00", "2:30:00"]);
  });
});

describe("ScenarioTimeline shared hover/focus state (Plan 51-02 Task 3)", () => {
  function getBody(container: HTMLElement): HTMLElement {
    const body = container.querySelector(".relative.pb-3.pr-6");
    if (!body) throw new Error("Could not find the Timeline panel body");
    return body as HTMLElement;
  }

  it("emits the hovered time at 50% of the track, same result at labelWidth 190 and 112, then null on mouse leave", () => {
    const onHoverTimeChange = vi.fn();
    const { container } = renderTimeline({ onHoverTimeChange, labelWidth: 120 });
    const body = getBody(container);

    // rect mocked to {left:0, width:720}; trackLeft=120, trackWidth=600 ->
    // 50% of the track is clientX 420.
    fireEvent.mouseMove(body, { clientX: 420 });
    expect(onHoverTimeChange).toHaveBeenLastCalledWith(30_000);

    cleanup();
    const onHoverTimeChange112 = vi.fn();
    const { container: container112 } = renderTimeline({
      onHoverTimeChange: onHoverTimeChange112,
      labelWidth: 112,
    });
    const body112 = getBody(container112);
    // trackLeft=112, trackWidth=608 -> 50% is clientX 416.
    fireEvent.mouseMove(body112, { clientX: 416 });
    expect(onHoverTimeChange112).toHaveBeenLastCalledWith(30_000);

    fireEvent.mouseLeave(body112);
    expect(onHoverTimeChange112).toHaveBeenLastCalledWith(null);
  });

  it("does not re-emit when the pointer stays within the same 100ms bucket", () => {
    const onHoverTimeChange = vi.fn();
    const { container } = renderTimeline({ onHoverTimeChange, labelWidth: 120 });
    const body = getBody(container);

    fireEvent.mouseMove(body, { clientX: 420 });
    expect(onHoverTimeChange).toHaveBeenCalledTimes(1);

    // Sub-pixel move: 0.2px * (100ms/px) = 20ms drift, still rounds to 30_000.
    fireEvent.mouseMove(body, { clientX: 420.2 });
    expect(onHoverTimeChange).toHaveBeenCalledTimes(1);
  });

  it("ignores a mouse move over the label column", () => {
    const onHoverTimeChange = vi.fn();
    const { container } = renderTimeline({ onHoverTimeChange, labelWidth: 120 });
    const body = getBody(container);

    fireEvent.mouseMove(body, { clientX: 50 });
    expect(onHoverTimeChange).not.toHaveBeenCalled();
  });

  it("renders the hover line at the matching percent when hoverTimeMs is inside the view, and renders nothing when outside or null", () => {
    const { rerender } = renderTimeline({ hoverTimeMs: 15_000 });

    const line = screen.getByTestId("timeline-hover-line");
    expect(line.style.left).toBe("25%");

    rerender(<ScenarioTimeline {...makeProps({ hoverTimeMs: null })} />);
    expect(screen.queryByTestId("timeline-hover-line")).toBeNull();

    rerender(<ScenarioTimeline {...makeProps({ hoverTimeMs: 999_999 })} />);
    expect(screen.queryByTestId("timeline-hover-line")).toBeNull();
  });

  it("recentres the view on focusTimeMs when it lands outside the current (zoomed) view, keeping the span", async () => {
    const onViewRangeChange = vi.fn();
    const state = makeState([
      makeBlock({ span: { start: 0, end: 570_000 }, label: "Setpoint 25 kW" }),
    ]);
    const props = makeProps({ state, onViewRangeChange });
    const { rerender } = render(<ScenarioTimeline {...props} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "2 min" }));
    // Zoomed to span 120_000ms centred on 300_000 -> [240_000, 360_000].
    onViewRangeChange.mockClear();

    rerender(<ScenarioTimeline {...makeProps({ state, onViewRangeChange, focusTimeMs: 500_000 })} />);
    // newStart = clamp(500_000 - 60_000, 0, 480_000) = 440_000
    expect(onViewRangeChange).toHaveBeenLastCalledWith({ start: 440_000, end: 560_000 });
  });

  it("leaves the view unchanged when focusTimeMs lands inside the current view", async () => {
    const onViewRangeChange = vi.fn();
    const state = makeState([
      makeBlock({ span: { start: 0, end: 570_000 }, label: "Setpoint 25 kW" }),
    ]);
    const props = makeProps({ state, onViewRangeChange });
    const { rerender } = render(<ScenarioTimeline {...props} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "2 min" }));
    onViewRangeChange.mockClear();

    rerender(<ScenarioTimeline {...makeProps({ state, onViewRangeChange, focusTimeMs: 300_000 })} />);
    expect(onViewRangeChange).not.toHaveBeenCalled();
  });

  it("drags a duration block identically (same onStateChange/onEndCoalesce calls) with onHoverTimeChange wired", () => {
    const onStateChange = vi.fn();
    const onEndCoalesce = vi.fn();
    const onHoverTimeChange = vi.fn();
    renderTimeline({ onStateChange, onEndCoalesce, onHoverTimeChange });

    drag(getBlockShell("Setpoint 25 kW"), 100, 150);

    const changedBlock = latestChangedBlock(onStateChange);
    expect(changedBlock?.span).toEqual({ start: 15_000, end: 35_000 });
    expect(onStateChange.mock.calls.at(-1)?.[1]).toEqual({
      coalesceKey: "drag:block-1:move",
    });
    expect(onEndCoalesce).toHaveBeenCalledTimes(1);
  });
});
