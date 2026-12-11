// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Phase 42 plan 05 task 1 — `TagInput` / `TagChip`.
 *
 * Covers every behaviour in the plan's behaviour block: commit on Enter,
 * Backspace removal, dedupe, normalisation, the cap, the counter, the
 * suggestion listbox, and the accessible name of each remove control.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React, { useState } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_TAGS, MAX_TAG_LENGTH } from "@shared/declared-metadata";
import { TagInput, TagChip } from "./tag-input";

/** Controlled harness — TagInput is a controlled component. */
function Harness({
  initial = [],
  suggestions = [],
  onChangeSpy,
}: {
  initial?: string[];
  suggestions?: string[];
  onChangeSpy?: (tags: string[]) => void;
}) {
  const [tags, setTags] = useState<string[]>(initial);
  return (
    <TagInput
      value={tags}
      onChange={(next) => {
        setTags(next);
        onChangeSpy?.(next);
      }}
      suggestions={suggestions}
    />
  );
}

const tagBox = () => screen.getByRole("combobox");

describe("TagChip", () => {
  it("renders plain content with no button when it is not clickable", () => {
    render(<TagChip>scale</TagChip>);
    expect(screen.getByText("scale")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders a real button with aria-pressed when it is clickable", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <TagChip onClick={onClick} pressed>
        regression
      </TagChip>,
    );
    const button = screen.getByRole("button", { name: /regression/ });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("aria-pressed", "true");
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("TagInput", () => {
  it("commits a chip on Enter and clears the input", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(tagBox(), "scale{Enter}");
    expect(screen.getByText("scale")).toBeInTheDocument();
    expect(tagBox()).toHaveValue("");
  });

  it("removes the last chip on Backspace in an empty input and keeps focus", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["scale", "regression"]} />);
    await user.click(tagBox());
    await user.keyboard("{Backspace}");
    expect(screen.queryByText("regression")).not.toBeInTheDocument();
    expect(screen.getByText("scale")).toBeInTheDocument();
    expect(tagBox()).toHaveFocus();
  });

  it("does not add a duplicate tag", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["scale"]} />);
    await user.type(tagBox(), "scale{Enter}");
    expect(screen.getAllByText("scale")).toHaveLength(1);
  });

  it("stores the normalised (lowercased, trimmed) form of mixed-case text", async () => {
    const user = userEvent.setup();
    const onChangeSpy = vi.fn();
    render(<Harness onChangeSpy={onChangeSpy} />);
    await user.type(tagBox(), "  ScAlE  {Enter}");
    expect(onChangeSpy).toHaveBeenCalledWith(["scale"]);
    expect(screen.getByText("scale")).toBeInTheDocument();
  });

  it("accepts the tag at the cap and refuses one more", async () => {
    const user = userEvent.setup();
    const atCapMinusOne = Array.from({ length: MAX_TAGS - 1 }, (_, i) => `tag-${i}`);
    const onChangeSpy = vi.fn();
    render(<Harness initial={atCapMinusOne} onChangeSpy={onChangeSpy} />);

    await user.type(tagBox(), "last{Enter}");
    expect(screen.getByText("last")).toBeInTheDocument();
    expect(onChangeSpy).toHaveBeenLastCalledWith([...atCapMinusOne, "last"]);

    // At the cap the typing surface is disabled, so nothing more can be added.
    expect(tagBox()).toBeDisabled();
    expect(screen.getAllByText(/^tag-|^last$/)).toHaveLength(MAX_TAGS);
  });

  it("caps a single tag at MAX_TAG_LENGTH characters", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(tagBox()).toHaveAttribute("maxlength", String(MAX_TAG_LENGTH));
    await user.type(tagBox(), "x".repeat(MAX_TAG_LENGTH + 5));
    expect((tagBox() as HTMLInputElement).value).toHaveLength(MAX_TAG_LENGTH);
  });

  it("shows no counter below seven tags and a counter from seven", async () => {
    const { unmount } = render(<Harness initial={["a", "b", "c", "d", "e", "f"]} />);
    expect(screen.queryByText(`6/${MAX_TAGS}`)).not.toBeInTheDocument();
    unmount();

    render(<Harness initial={["a", "b", "c", "d", "e", "f", "g"]} />);
    expect(screen.getByText(`7/${MAX_TAGS}`)).toBeInTheDocument();
  });

  it("gives every chip a remove control whose accessible name names the tag", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["scale", "regression"]} />);
    const remove = screen.getByRole("button", { name: "Remove tag regression" });
    await user.click(remove);
    expect(screen.queryByText("regression")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove tag scale" })).toBeInTheDocument();
  });

  it("moves through the suggestion listbox with the arrow keys and commits with Enter", async () => {
    const user = userEvent.setup();
    render(<Harness suggestions={["scale", "scale-500", "regression"]} />);
    await user.type(tagBox(), "sca");

    const listbox = await screen.findByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["scale", "scale-500"]);

    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(within(listbox).getAllByRole("option")[1]).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{Enter}");
    expect(screen.getByText("scale-500")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("closes the suggestion listbox on Escape without committing", async () => {
    const user = userEvent.setup();
    render(<Harness suggestions={["scale"]} />);
    await user.type(tagBox(), "sca");
    expect(await screen.findByRole("listbox")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.queryByText("scale")).not.toBeInTheDocument();
  });

  it("filters already-committed tags out of the suggestions", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["scale"]} suggestions={["scale", "scale-500"]} />);
    await user.type(tagBox(), "sca");
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "scale-500",
    ]);
  });

  it("announces added and removed tags in a polite live region", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    const live = container.querySelector('[aria-live="polite"]');
    expect(live).not.toBeNull();

    await user.type(tagBox(), "scale{Enter}");
    await waitFor(() => expect(live).toHaveTextContent("Added tag scale"));

    await user.keyboard("{Backspace}");
    await waitFor(() => expect(live).toHaveTextContent("Removed tag scale"));
  });
});

describe("TagInput suggestion fetch", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ tags: ["ec2-hardened"] }),
        text: async () => "",
      })),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads org tags from GET /api/runs/tags when no suggestions prop is given", async () => {
    const user = userEvent.setup();
    function FetchHarness() {
      const [tags, setTags] = useState<string[]>([]);
      return <TagInput value={tags} onChange={setTags} />;
    }
    render(<FetchHarness />);

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/runs/tags", expect.anything()),
    );

    await user.type(tagBox(), "ec2");
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getByRole("option")).toHaveTextContent("ec2-hardened");
  });
});
