// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * YamlViewerPanel — Plan 29-03 / SCN-04, restyled in Plan 51-06 / Task 3 as
 * the reference's YAML tab body (Copy / Download / "Read-only" note).
 * Read-only CodeMirror 6 viewer, lazy-loaded via dynamic import() inside
 * useEffect (D-10, Pitfall 4). BuilderTabs mounts this only while the YAML
 * tab is active (`keepMounted: false`), so `open` is always true whenever
 * this component is mounted at all — there is no collapse state of its own.
 * Content: builderStateToYaml(state) for visual-builder, rawYamlEdit for
 * generator scenarios (D-12).
 *
 * Anti-Pattern avoidance: EditorView is created ONCE on open, updated via
 * view.dispatch() on content changes — NOT destroyed and recreated.
 */
import React, { useRef, useEffect, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

// EditorView type imported lazily — declared here for ref typing
type EditorView = import("@codemirror/view").EditorView;

// ─── Helpers (Phase 50 Download pattern, client/src/pages/scenarios/detail.tsx) ──

/** Replaces every character outside [A-Za-z0-9._-] with "_". */
function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function downloadYaml(fileName: string, content: string): void {
  const blob = new Blob([content], { type: "text/yaml" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${sanitizeFilename(fileName)}.yaml`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface YamlViewerPanelProps {
  content: string;
  open: boolean;
  /** Used to name the downloaded file — sanitised per the Phase 50 pattern. */
  fileName: string;
}

// ─── Component ───────────────────────────────────────────────────────────────

export function YamlViewerPanel({ content, open, fileName }: YamlViewerPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Always holds the latest content so setup() can catch updates that arrive
  // while CodeMirror's async imports are in flight (race fix).
  const contentRef = useRef(content);
  contentRef.current = content;

  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopyState("copied");
    } catch {
      setCopyState("error");
      return;
    }
    setTimeout(() => setCopyState("idle"), 1500);
  }

  // Lazy CodeMirror mount: only when open and container is available.
  // Uses mounted-flag guard (Pitfall 4 from RESEARCH.md) to handle component
  // unmounting before dynamic imports resolve.
  useEffect(() => {
    if (!open || !containerRef.current) return;

    let mounted = true;
    let view: EditorView | null = null;

    const setup = async () => {
      // Dynamic imports — CodeMirror is code-split from initial builder bundle (D-10)
      const { EditorView } = await import("@codemirror/view");
      const { EditorState } = await import("@codemirror/state");
      const { yaml } = await import("@codemirror/lang-yaml");
      const { oneDark } = await import("@codemirror/theme-one-dark");

      // Pitfall 4 guard: component may have unmounted while imports were in flight
      if (!mounted || !containerRef.current) return;

      // If a view already exists (e.g. open toggled quickly), destroy it first
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }

      // Wrap EditorView creation in try/catch for jsdom compatibility.
      // jsdom lacks full DOM APIs (e.g., getComputedStyle on cm-editor) but we
      // must not crash the builder — fail-open with empty container.
      try {
        view = new EditorView({
          state: EditorState.create({
            // Use contentRef.current — content prop may have updated while
            // async imports were in flight (race between server fetch and CM load)
            doc: contentRef.current,
            extensions: [
              yaml(),
              oneDark,
              EditorState.readOnly.of(true),
            ],
          }),
          parent: containerRef.current,
        });
        viewRef.current = view;
      } catch (err) {
        // In jsdom or environments missing DOM APIs, CodeMirror may throw.
        // Log a warning but do not propagate — the container div is still rendered.
        console.warn("[YamlViewerPanel] CodeMirror mount failed (jsdom?):", err);
      }
    };

    void setup();

    return () => {
      mounted = false;
      if (view) {
        view.destroy();
        viewRef.current = null;
      }
    };
    // Only re-run when open state changes — content updates handled by second effect
     
  }, [open]);

  // Content update effect: when content prop changes while editor is open,
  // update via view.dispatch() to avoid destroying/recreating the editor
  // (Anti-Pattern avoidance from RESEARCH.md).
  useEffect(() => {
    if (!viewRef.current || !open) return;
    const view = viewRef.current;
    try {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: content,
        },
      });
    } catch {
      // Silently ignore if view is in a bad state
    }
  }, [content, open]);

  return (
    <div className="flex max-w-[900px] flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => { void handleCopy(); }}
          className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
        >
          {copyState === "copied" ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          onClick={() => downloadYaml(fileName, content)}
          className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
        >
          Download
        </button>
        <span className="ml-auto self-center text-fs-label text-text-4">
          Read-only. Edits in the builder update it.
        </span>
      </div>
      {copyState === "error" && (
        <p className="text-fs-caption text-status-warn">Could not reach the clipboard.</p>
      )}

      {/* Editor container — only mounted when open (D-11) */}
      {open && (
        <div
          ref={containerRef}
          data-testid="yaml-viewer-editor"
          className="max-h-[420px] overflow-auto rounded-panel border border-line-2 bg-chart-well px-5 py-4 font-mono text-fs-label leading-[1.7]"
        />
      )}
    </div>
  );
}
