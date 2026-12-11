// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * YamlViewerPanel — Plan 29-03 / Task 3, restyled in Plan 51-06 / Task 3 as
 * the YAML tab body (Copy / Download / read-only note; no collapse toggle —
 * BuilderTabs owns visibility now).
 *
 *   Test 2 — when open=true, element with data-testid="yaml-viewer-editor" is rendered;
 *             CodeMirror may not fully mount in jsdom (missing DOM APIs) — only assert
 *             on container div existence, NOT EditorView internals
 *   51-06  — Copy writes to the clipboard and shows "Copied"; a rejected
 *            clipboard write shows the fallback note; Download creates a
 *            sanitised-filename Blob anchor and revokes the object URL; no
 *            toggle button exists and no onToggle prop is accepted
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { YamlViewerPanel } from "./YamlViewerPanel.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// @testing-library/user-event v14 installs its own navigator.clipboard stub
// inside userEvent.setup() (Clipboard.attachClipboardStubToView), replacing
// anything defined beforehand. Call userEvent.setup() FIRST, then spy on the
// library's own stub's writeText so the component's real call path is
// exercised against a real (stubbed) Clipboard object.
function spyOnClipboardWriteText() {
  return vi.spyOn(navigator.clipboard, "writeText");
}

describe("YamlViewerPanel (Plan 51-06)", () => {
  it("Test 2: when open=true, renders data-testid='yaml-viewer-editor' container", () => {
    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my-scenario" />);

    // The editor container must be in the DOM
    const editorContainer = document.querySelector('[data-testid="yaml-viewer-editor"]');
    expect(editorContainer).toBeTruthy();

    // We do NOT assert on EditorView internals — jsdom lacks DOM APIs CodeMirror
    // needs (e.g., getComputedStyle on cm-editor). The container existence is
    // sufficient to verify the lazy-load code path ran without throwing.
  });

  it("51-06: renders Copy, Download and the read-only note", () => {
    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my-scenario" />);
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    expect(screen.getByText("Read-only. Edits in the builder update it.")).toBeTruthy();
  });

  it("51-06: renders no toggle button and accepts no onToggle prop", () => {
    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my-scenario" />);
    const buttons = screen.getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Copy", "Download"]);
  });

  it("51-06: Copy writes content to the clipboard and shows 'Copied' briefly", async () => {
    const user = userEvent.setup();
    const writeText = spyOnClipboardWriteText();

    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my-scenario" />);
    await user.click(screen.getByRole("button", { name: "Copy" }));

    expect(writeText).toHaveBeenCalledWith("name: test\n");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    });
  });

  it("51-06: a rejected clipboard write shows 'Could not reach the clipboard.'", async () => {
    const user = userEvent.setup();
    spyOnClipboardWriteText().mockRejectedValue(new Error("denied"));

    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my-scenario" />);
    await user.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => {
      expect(screen.getByText("Could not reach the clipboard.")).toBeTruthy();
    });
  });

  it("51-06: Download creates a text/yaml Blob, clicks a sanitised-filename anchor, and revokes the object URL", async () => {
    const createObjectURL = vi.fn().mockReturnValue("blob:fake-url");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    let downloadedAs = "";
    const realAppendChild = document.body.appendChild.bind(document.body);
    const appendSpy = vi
      .spyOn(document.body, "appendChild")
      .mockImplementation((node) => {
        if (node instanceof HTMLAnchorElement) downloadedAs = node.download;
        return realAppendChild(node);
      });
    const user = userEvent.setup();

    render(<YamlViewerPanel content={"name: test\n"} open={true} fileName="my scenario / v2" />);
    await user.click(screen.getByRole("button", { name: "Download" }));

    expect(createObjectURL).toHaveBeenCalled();
    const blobArg = createObjectURL.mock.calls[0][0] as Blob;
    expect(blobArg.type).toBe("text/yaml");
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fake-url");
    // Characters outside [A-Za-z0-9._-] become "_" (same pattern as detail.tsx).
    expect(downloadedAs).toBe("my_scenario___v2.yaml");

    clickSpy.mockRestore();
    appendSpy.mockRestore();
  });
});
