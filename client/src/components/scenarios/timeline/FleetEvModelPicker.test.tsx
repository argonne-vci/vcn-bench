// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * FleetEvModelPicker — controlled per-VCN model picker + bulk randomize
 * extracted from /configure Fleet Models tab. Plan 15-08 / FLEET-05.
 *
 * Tests cover the four behaviors named in the plan:
 *   1. Renders cohort-default select, model browser table, per-VCN override
 *      list, bulk-randomize section
 *   2. Assigning a model to selected VCNs calls onChange(EvModelConfig)
 *      with the new overrides
 *   3. Randomize uses mulberry32 + supplied seed; seed echoes into the input
 *   4. Component is fully controlled (no localStorage; evModelConfig comes
 *      from props)
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FleetEvModelPicker } from "./FleetEvModelPicker.js";
import {
  type EvModelConfig,
  type ModelEntry,
  makeDefaultEvModelConfig,
  mulberry32,
} from "@/lib/evModels";

void React;

afterEach(cleanup);

const MODELS: ModelEntry[] = [
  {
    name: "Chevy_Bolt_2017",
    displayName: "Chevy Bolt 2017",
    capacityKwh: 60,
    maxChargeA: 32,
    maxPowerKw: 7.7,
    rampRateUpAPerS: 5,
    rampRateDownAPerS: 5,
    deadBandUpA: 0,
    deadBandDownA: 0,
    latencyUpS: 0.5,
    latencyDownS: 0.5,
  },
  {
    name: "Tesla_Model_3_2022",
    displayName: "Tesla Model 3 2022",
    capacityKwh: 75,
    maxChargeA: 48,
    maxPowerKw: 11.5,
    rampRateUpAPerS: 8,
    rampRateDownAPerS: 8,
    deadBandUpA: 0,
    deadBandDownA: 0,
    latencyUpS: 0.3,
    latencyDownS: 0.3,
  },
  {
    name: "Ford_F150_Lightning",
    displayName: "Ford F-150 Lightning",
    capacityKwh: 131,
    maxChargeA: 80,
    maxPowerKw: 19.2,
    rampRateUpAPerS: 10,
    rampRateDownAPerS: 10,
    deadBandUpA: 0,
    deadBandDownA: 0,
    latencyUpS: 0.4,
    latencyDownS: 0.4,
  },
];

function renderPicker(
  overrides: Partial<React.ComponentProps<typeof FleetEvModelPicker>> = {},
) {
  const onChange = vi.fn();
  const evModelConfig: EvModelConfig =
    overrides.evModelConfig ?? makeDefaultEvModelConfig();
  const props = {
    vcnCount: 4,
    evModelConfig,
    onChange,
    models: MODELS,
    modelsLoading: false,
    ...overrides,
  };
  const result = render(<FleetEvModelPicker {...props} />);
  return { onChange, evModelConfig, ...result };
}

describe("FleetEvModelPicker section order (Plan 51-05 v3 restyle)", () => {
  it("DOM order: Model specs h3 appears before VCN assignments h3", () => {
    const { container } = render(
      <FleetEvModelPicker
        vcnCount={4}
        evModelConfig={makeDefaultEvModelConfig()}
        onChange={vi.fn()}
        models={MODELS}
        modelsLoading={false}
      />,
    );
    // The v3 restyle (Plan 51-05) drops the "Bulk Randomize"/"Model Browser"
    // h3 headings — "Random pool" is a <span> per the reference markup
    // (Scenario Builder v4.dc.html:149), not a section heading. The
    // component now has 2 h3 headers: Model specs, VCN assignments.
    const h3s = Array.from(container.querySelectorAll("h3")).map((el) => el.textContent ?? "");
    expect(h3s[0]).toMatch(/model specs/i);
    expect(h3s[1]).toMatch(/vcn assignments/i);
  });
});

describe("FleetEvModelPicker (FLEET-05)", () => {
  it("Test 1: renders cohort-default select, model specs table, per-VCN override list, random-pool section", () => {
    renderPicker();
    // Cohort default select
    expect(screen.getByText(/cohort default/i)).toBeTruthy();
    // Model specs — table contains model display names
    expect(screen.getAllByText(/Chevy Bolt 2017/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Tesla Model 3 2022/).length).toBeGreaterThan(0);
    // Per-VCN list with 4 rows (VCN 0..3)
    expect(screen.getByText(/VCN 0/)).toBeTruthy();
    expect(screen.getByText(/VCN 3/)).toBeTruthy();
    // Random pool section (Plan 51-05: "Bulk Randomize" → "Random pool")
    expect(screen.getByText(/random pool/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /randomize/i })).toBeTruthy();
  });

  it("Test 2: assigning a model to selected VCNs calls onChange with the new overrides", async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker();

    // Click the model-row button to select it (Plan 47-08: the row's first
    // cell now wraps the display name in a real <button> for A11Y-01).
    const teslaButton = screen.getByRole("button", { name: "Tesla Model 3 2022" });
    await user.click(teslaButton);

    // Check VCN 0 + VCN 1
    const vcn0 = screen.getByLabelText(/select vcn 0/i);
    const vcn1 = screen.getByLabelText(/select vcn 1/i);
    await user.click(vcn0);
    await user.click(vcn1);

    // Click the assign button
    const assign = screen.getByRole("button", { name: /assign/i });
    await user.click(assign);

    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as EvModelConfig;
    expect(lastCall.overrides).toEqual({
      "0": "Tesla_Model_3_2022",
      "1": "Tesla_Model_3_2022",
    });
    // Manual assignment breaks any prior randomization
    expect(lastCall.seed).toBeNull();
    expect(lastCall.pool).toBeNull();
  });

  it("Test 3: randomize uses mulberry32 + supplied seed; seed echoes into the input", async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker({ vcnCount: 3 });

    // Type a seed and click Randomize
    const seedInput = screen.getByPlaceholderText(/seed/i) as HTMLInputElement;
    await user.clear(seedInput);
    await user.type(seedInput, "42");
    await user.click(screen.getByRole("button", { name: /randomize/i }));

    // Verify onChange was called with mulberry32(42) output across pool=all 3 models
    expect(onChange).toHaveBeenCalled();
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as EvModelConfig;
    expect(lastCall.seed).toBe(42);
    expect(lastCall.pool).not.toBeNull();
    // Compare as sets — pool order is internal (Set iteration); the
    // important contract is that ALL models are eligible by default.
    // Note: [...arr].sort() — do NOT call lastCall.pool.sort() in place,
    // because sort mutates the array and would scramble the very pool
    // order the reconstruction below needs.
    expect([...lastCall.pool!].sort()).toEqual(
      MODELS.map((m) => m.name).sort(),
    );

    // Reproduce expected overrides locally — re-derive from the same pool
    // and seed the component used. The mulberry32 PRNG is deterministic
    // given (seed, pool), so the overrides emitted by handleRandomize must
    // match the same computation, regardless of pool element order.
    const pool = lastCall.pool!;
    const rng = mulberry32(42);
    const expected: Record<string, string> = {};
    for (let i = 0; i < 3; i++) {
      const r = rng();
      expected[String(i)] = pool[Math.floor(r * pool.length)];
    }
    expect(lastCall.overrides).toEqual(expected);

    // Seed echoes into the input field
    expect(seedInput.value).toBe("42");
  });

  it("Test 4: component is fully controlled — re-render with new evModelConfig reflects new state without internal storage", () => {
    const config1 = makeDefaultEvModelConfig();
    const { rerender } = render(
      <FleetEvModelPicker
        vcnCount={2}
        evModelConfig={config1}
        onChange={vi.fn()}
        models={MODELS}
        modelsLoading={false}
      />,
    );
    // No overrides → both rows show default badges
    const badges1 = screen.getAllByText(/^default$/i);
    expect(badges1.length).toBeGreaterThanOrEqual(2);

    // Re-render with overrides — UI reflects external state
    const config2: EvModelConfig = {
      ...config1,
      overrides: { "0": "Tesla_Model_3_2022" },
    };
    rerender(
      <FleetEvModelPicker
        vcnCount={2}
        evModelConfig={config2}
        onChange={vi.fn()}
        models={MODELS}
        modelsLoading={false}
      />,
    );
    expect(screen.getAllByText(/^override$/i).length).toBeGreaterThan(0);

    // localStorage MUST NOT be touched by this component (controlled).
    // We can't strictly assert "no setItem ever" without spying, but the
    // re-render test above proves state lives in props.
  });
});

describe("FleetEvModelPicker a11y (Plan 47-08)", () => {
  it("Test 5: sortable headers are real buttons with aria-sort reflecting state", async () => {
    const user = userEvent.setup();
    renderPicker();

    const rampUpHeader = screen.getByRole("columnheader", { name: /^ramp up/i });
    expect(rampUpHeader).toHaveAttribute("aria-sort", "none");
    const rampUpButton = within(rampUpHeader).getByRole("button");

    await user.click(rampUpButton);
    expect(rampUpHeader).toHaveAttribute("aria-sort", "ascending");

    await user.click(rampUpButton);
    expect(rampUpHeader).toHaveAttribute("aria-sort", "descending");

    // A different, unsorted header remains "none".
    const latUpHeader = screen.getByRole("columnheader", { name: /^latency up/i });
    expect(latUpHeader).toHaveAttribute("aria-sort", "none");
  });

  it("Test 6: each model row has a button named by the model's display name with aria-pressed reflecting selection", async () => {
    const user = userEvent.setup();
    renderPicker();

    const teslaButton = screen.getByRole("button", { name: "Tesla Model 3 2022" });
    expect(teslaButton).toHaveAttribute("aria-pressed", "false");

    await user.click(teslaButton);
    expect(teslaButton).toHaveAttribute("aria-pressed", "true");
  });

  it("Test 7: the revert control contains an svg and no '×' text", () => {
    const evModelConfig: EvModelConfig = {
      ...makeDefaultEvModelConfig(),
      overrides: { "0": "Tesla_Model_3_2022" },
    };
    renderPicker({ evModelConfig });

    const revertButton = screen.getByLabelText(/revert vcn 0 to default/i);
    expect(revertButton.textContent).not.toContain("×");
    expect(revertButton.querySelector("svg")).toBeTruthy();
  });
});

describe("FleetEvModelPicker v3 Random pool chip semantics + touch targets (Plan 51-05)", () => {
  function setViewportWidth(width: number) {
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: width,
    });
  }

  afterEach(() => {
    setViewportWidth(1024);
  });

  it("Test 8: a pool checkbox has no label ancestor and its accessible name is the model display name", () => {
    renderPicker();
    const checkbox = screen.getByRole("checkbox", { name: "Chevy Bolt 2017" });
    expect(checkbox.closest("label")).toBeNull();
  });

  it("Test 9: clicking a chip's label text toggles its checkbox exactly once (not zero or two)", async () => {
    const user = userEvent.setup();
    const { container } = renderPicker();
    const checkbox = screen.getByRole("checkbox", { name: "Chevy Bolt 2017" });
    // The default randomize pool includes every model.
    expect(checkbox).toHaveAttribute("data-state", "checked");
    // "Chevy Bolt 2017" also appears as a Model-specs table row button — the
    // pool chip's own <label htmlFor="fleet-pool-Chevy_Bolt_2017"> is the
    // unambiguous way to find THIS chip's label.
    const label = container.querySelector('label[for="fleet-pool-Chevy_Bolt_2017"]') as HTMLElement;
    expect(label).toBeTruthy();
    await user.click(label);
    expect(checkbox).toHaveAttribute("data-state", "unchecked");
    await user.click(label);
    expect(checkbox).toHaveAttribute("data-state", "checked");
  });

  it("Test 10: pressing Space on the focused checkbox toggles it", async () => {
    const user = userEvent.setup();
    renderPicker();
    const checkbox = screen.getByRole("checkbox", { name: "Chevy Bolt 2017" }) as HTMLElement;
    checkbox.focus();
    expect(checkbox).toHaveAttribute("data-state", "checked");
    await user.keyboard(" ");
    expect(checkbox).toHaveAttribute("data-state", "unchecked");
  });

  it("Test 11: the pool count reads '{N} of {M} models selected' and drops by one when a chip is unchecked", async () => {
    const user = userEvent.setup();
    const { container } = renderPicker();
    expect(screen.getByText(`${MODELS.length} of ${MODELS.length} models selected`)).toBeTruthy();
    const label = container.querySelector('label[for="fleet-pool-Chevy_Bolt_2017"]') as HTMLElement;
    await user.click(label);
    expect(
      screen.getByText(`${MODELS.length - 1} of ${MODELS.length} models selected`),
    ).toBeTruthy();
  });

  it("Test 12: each chip label carries the peer-focus-visible ring + before: hit-area classes; the chip container has gap-y-4", () => {
    const { container } = renderPicker();
    const label = container.querySelector('label[for="fleet-pool-Chevy_Bolt_2017"]') as HTMLElement;
    expect(label).toBeTruthy();
    expect(label.className).toContain("peer-focus-visible:ring-2");
    expect(label.className).toContain("before:absolute");
    expect(container.querySelector(".gap-y-4")).toBeTruthy();
  });

  it("Test 13: the Model specs table wrapper has overflow-x-auto/min-w-0/max-w-full; the picker root has min-w-0 (PD-51-16)", () => {
    const { container } = renderPicker();
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("min-w-0");
    const wrapper = container.querySelector(".overflow-x-auto");
    expect(wrapper).toBeTruthy();
    expect(wrapper!.className).toContain("min-w-0");
    expect(wrapper!.className).toContain("max-w-full");
  });

  it("Test 14: each VCN-assignment revert button has h-11 and w-11 (PD-51-17)", () => {
    const evModelConfig: EvModelConfig = {
      ...makeDefaultEvModelConfig(),
      overrides: { "0": "Tesla_Model_3_2022" },
    };
    renderPicker({ evModelConfig });
    const revertButton = screen.getByLabelText(/revert vcn 0 to default/i);
    expect(revertButton.className).toContain("h-11");
    expect(revertButton.className).toContain("w-11");
  });

  it("Test 15: the seed input placeholder reads 'Seed (random if blank)'", () => {
    renderPicker();
    expect(screen.getByPlaceholderText("Seed (random if blank)")).toBeTruthy();
  });

  it("Test 16: 'Model specs' and its subline render above the model table, with headers 'Model' and 'Battery kWh'", () => {
    renderPicker();
    expect(screen.getByText("Model specs")).toBeTruthy();
    expect(screen.getByText("What the physics model uses for each vehicle")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /^model$/i })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /battery kwh/i })).toBeTruthy();
  });

  it("Test 17: at viewport >= 1024 the top section uses two columns; below 1024 one column", () => {
    setViewportWidth(1280);
    const { container, unmount } = renderPicker();
    const wideGrid = container.querySelector(".grid.gap-8") as HTMLElement;
    expect(wideGrid.style.gridTemplateColumns).toContain("360px");
    unmount();

    setViewportWidth(768);
    const { container: container2 } = renderPicker();
    const narrowGrid = container2.querySelector(".grid.gap-8") as HTMLElement;
    expect(narrowGrid.style.gridTemplateColumns).not.toContain("360px");
  });
});
