// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * SiteLimitBlockEditor — Plan 51-04 Task 1.
 *
 * First regression coverage for this component (RESEARCH Pitfall 4). Covers
 * both the existing popover flow and the new `variant="inline"` flow added
 * for the Inspector panel.
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SiteLimitBlockEditor } from "./SiteLimitBlockEditor.js";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";

void React;

afterEach(cleanup);

function renderEditor(
  overrides: Partial<React.ComponentProps<typeof SiteLimitBlockEditor>> = {},
) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  render(
    <SiteLimitBlockEditor open onCommit={onCommit} onCancel={onCancel} {...overrides} />,
  );
  return { onCommit, onCancel };
}

describe("SiteLimitBlockEditor — popover mode (default)", () => {
  it("labels the kW field on input id slb-kw", () => {
    renderEditor();
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    expect(input.id).toBe("slb-kw");
  });

  it("kW 0 saves { action: control.site_limit, params: { kw: 0 } }", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor();
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "0");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    expect(emitted.action).toBe("control.site_limit");
    expect(emitted.params).toEqual({ kw: 0 });
  });

  it("kW -1 shows the negative-limit alert and disables Save", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor();
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "-1");
    expect(screen.getByRole("alert").textContent).toMatch(/negative/i);
    const save = screen.getByRole("button", { name: /^save$/i });
    expect(save.hasAttribute("disabled")).toBe(true);
    await user.click(save);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("Delete calls onDelete", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    renderEditor({ onDelete });
    await user.click(screen.getByRole("button", { name: /delete/i }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("uses v3 status-fail tokens for Delete, not legacy destructive classes", () => {
    renderEditor({ onDelete: vi.fn() });
    const del = screen.getByRole("button", { name: /delete/i });
    expect(del.className).toContain("text-status-fail-text");
    expect(del.className).not.toContain("text-destructive");
  });
});

describe("SiteLimitBlockEditor — variant=\"inline\"", () => {
  it("renders the same field without a popover wrapper, using a distinct input id", () => {
    renderEditor({ variant: "inline" });
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    expect(input.id).toBe("slb-inline-kw");
    // No popover trigger/anchor machinery — content renders directly.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Save emits the same template shape as popover mode", async () => {
    const user = userEvent.setup();
    const { onCommit } = renderEditor({ variant: "inline" });
    const input = screen.getByLabelText(/site limit \(kw\)/i) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "25");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    const emitted = onCommit.mock.calls[0][0] as Omit<ScenarioBlock, "id">;
    expect(emitted.action).toBe("control.site_limit");
    expect(emitted.params).toEqual({ kw: 25 });
    expect(emitted.blockKind).toBe("duration");
  });

  it("inline and popover input ids never collide when both could theoretically render", () => {
    // Render inline alone and confirm the popover's id is not present.
    renderEditor({ variant: "inline" });
    expect(screen.queryByLabelText(/site limit \(kw\)/i)?.id).toBe("slb-inline-kw");
    expect(document.getElementById("slb-kw")).toBeNull();
  });
});
