// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Phase 42 plan 05 task 2 — `RunMetadataForm`.
 *
 * The one nine-field form both the run modal (42-06) and the run-detail edit
 * dialog (42-07) render. Every field is optional; nothing here may block a
 * submission.
 */
import { describe, it, expect, vi } from "vitest";
import React, { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  RunMetadataForm,
  type RunMetadataFormValue,
} from "./run-metadata-form";

/** The nine labels, in the order the UI-SPEC Form Layout documents. */
const FIELD_ORDER = [
  "Label",
  "CSMS Product",
  "CSMS Version",
  "Environment",
  "Tags",
  "Algorithm",
  "Ticket",
  "Operator",
  "Notes",
];

function Harness({
  initial = {},
  onChangeSpy,
}: {
  initial?: RunMetadataFormValue;
  onChangeSpy?: (v: RunMetadataFormValue) => void;
}) {
  const [value, setValue] = useState<RunMetadataFormValue>(initial);
  return (
    <RunMetadataForm
      value={value}
      onChange={(next) => {
        setValue(next);
        onChangeSpy?.(next);
      }}
      suggestions={[]}
    />
  );
}

describe("RunMetadataForm", () => {
  it("renders exactly nine field controls in the documented order", () => {
    const { container } = render(<Harness />);
    const controls = Array.from(
      container.querySelectorAll("input, textarea"),
    ) as HTMLElement[];
    expect(controls).toHaveLength(FIELD_ORDER.length);

    // Each control's visible <label> text, read in DOM order.
    const names = controls.map((control) => {
      const labelled = container.querySelector(`label[for="${control.id}"]`);
      return labelled?.textContent?.trim() ?? "";
    });
    expect(names).toEqual(FIELD_ORDER);
  });

  it("gives every one of the nine fields the documented accessible name", () => {
    render(<Harness />);
    for (const label of FIELD_ORDER) {
      if (label === "Tags") {
        expect(screen.getByRole("combobox", { name: "Tags" })).toBeInTheDocument();
      } else {
        expect(screen.getByRole("textbox", { name: label })).toBeInTheDocument();
      }
    }
  });

  it("marks no control required and renders no asterisk", () => {
    const { container } = render(<Harness />);
    expect(container.querySelector("[required]")).toBeNull();
    expect(container.querySelector("[aria-required='true']")).toBeNull();
    expect(container.textContent).not.toContain("*");
  });

  it("calls onChange with the whole updated value object when a field is typed in", async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    render(<Harness initial={{ ticket: "VCN-BENCH-142" }} onChangeSpy={onChangeSpy} />);

    await user.type(screen.getByRole("textbox", { name: "Operator" }), "j");

    expect(onChangeSpy).toHaveBeenLastCalledWith({
      ticket: "VCN-BENCH-142",
      operator: "j",
    });
  });

  it("renders Notes as a three-row textarea that is not monospace", () => {
    render(<Harness />);
    const notes = screen.getByRole("textbox", { name: "Notes" });
    expect(notes.tagName).toBe("TEXTAREA");
    expect(notes).toHaveAttribute("rows", "3");
    expect(notes.className).not.toContain("font-mono");
  });

  it("renders every field blank with its placeholder and no error for an empty value", () => {
    render(<Harness initial={{}} />);
    expect(screen.getByRole("textbox", { name: "Label" })).toHaveValue("");
    expect(
      screen.getByPlaceholderText("e.g. 500 VCN after B1 patch"),
    ).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("Anything worth remembering about this run…"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("mirrors the server field caps with maxLength so a person is stopped before a round trip", () => {
    render(<Harness />);
    expect(screen.getByRole("textbox", { name: "Label" })).toHaveAttribute(
      "maxlength",
      "200",
    );
    expect(screen.getByRole("textbox", { name: "CSMS Product" })).toHaveAttribute(
      "maxlength",
      "100",
    );
    expect(screen.getByRole("textbox", { name: "CSMS Version" })).toHaveAttribute(
      "maxlength",
      "50",
    );
    expect(screen.getByRole("textbox", { name: "Notes" })).toHaveAttribute(
      "maxlength",
      "5000",
    );
  });

  it("edits tags through the shared TagInput and normalises them into the value", async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    render(<Harness onChangeSpy={onChangeSpy} />);

    await user.type(screen.getByRole("combobox", { name: "Tags" }), "ScAlE{Enter}");
    expect(onChangeSpy).toHaveBeenLastCalledWith({ tags: ["scale"] });
    expect(screen.getByText("scale")).toBeInTheDocument();
  });
});
