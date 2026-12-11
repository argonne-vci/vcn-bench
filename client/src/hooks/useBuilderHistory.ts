// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Undo/redo state management hook for the scenario builder.
 * Maintains a 20-deep snapshot stack of BuilderState.
 */
import { useState, useCallback, useRef } from "react";
import type { BuilderState } from "../lib/scenarioBuilder.js";

const MAX_HISTORY_DEPTH = 20;

export type BuilderStateUpdater =
  | BuilderState
  | ((prev: BuilderState) => BuilderState);

export interface SetStateOptions {
  /**
   * Collapse a run of consecutive updates into ONE history entry (F024).
   *
   * Text inputs call setState per keystroke. Without this, typing a 21-char
   * CSMS URL pushes 21 entries and evicts every real edit from the 20-deep
   * stack — measured: 10 block edits then a 20-char name left Ctrl+Z unable to
   * reach a single block change.
   *
   * The FIRST update under a key pushes the pre-edit snapshot; the rest skip
   * the push. It must SKIP, never replace the top: replacing would overwrite
   * that pre-edit snapshot with a mid-edit one, so undo would rewind a single
   * character instead of the whole edit. (The audit's own recommendation said
   * "replace"; that is the bug it would have shipped.)
   *
   * A run ends on a different key, an unkeyed update, undo/redo, or an
   * explicit `endCoalesce()` — which callers should fire on blur, otherwise
   * two separate visits to the same field would merge into one undo step.
   */
  coalesceKey?: string;
}

export interface BuilderHistoryResult {
  state: BuilderState;
  setState: (newState: BuilderStateUpdater, opts?: SetStateOptions) => void;
  /** End the current coalesced run. Wire to onBlur of any coalescing input. */
  endCoalesce: () => void;
  undo: () => void;
  canUndo: boolean;
  redo: () => void;
  canRedo: boolean;
}

/**
 * Manages BuilderState with undo/redo support.
 * setState pushes the current state to past before applying the new state.
 * Accepts either a new state value or an updater fn(prev) => next so that
 * multiple updates in the same render cycle compose correctly (the toolbar
 * fires two onAddBlock calls back-to-back when adding paired blocks).
 * undo pops from past, pushes current to future.
 * redo pops from future, pushes current to past.
 */
export function useBuilderHistory(initialState: BuilderState): BuilderHistoryResult {
  const [past, setPast] = useState<BuilderState[]>([]);
  const [current, setCurrent] = useState<BuilderState>(initialState);
  const [future, setFuture] = useState<BuilderState[]>([]);

  // Key of the coalesced run in progress, or null. A ref, not state: it must
  // be read and written synchronously within one event handler, and it must
  // never trigger a render.
  const coalesceRun = useRef<string | null>(null);

  const endCoalesce = useCallback(() => {
    coalesceRun.current = null;
  }, []);

  const setState = useCallback((updater: BuilderStateUpdater, opts?: SetStateOptions) => {
    const key = opts?.coalesceKey ?? null;
    const continuingRun = key !== null && key === coalesceRun.current;
    coalesceRun.current = key;

    setCurrent((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      if (!continuingRun) {
        setPast((p) => {
          const updated = [...p, prev];
          return updated.length > MAX_HISTORY_DEPTH
            ? updated.slice(updated.length - MAX_HISTORY_DEPTH)
            : updated;
        });
      }
      return next;
    });
    setFuture([]);
  }, []);

  const undo = useCallback(() => {
    if (past.length === 0) return;
    // Undoing mid-typing must not leave the run open, or the next keystroke
    // would skip its push and silently join the undone entry.
    coalesceRun.current = null;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, p.length - 1));
    setFuture((f) => [current, ...f]);
    setCurrent(prev);
  }, [past, current]);

  const redo = useCallback(() => {
    if (future.length === 0) return;
    coalesceRun.current = null;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => {
      const updated = [...p, current];
      return updated.length > MAX_HISTORY_DEPTH
        ? updated.slice(updated.length - MAX_HISTORY_DEPTH)
        : updated;
    });
    setCurrent(next);
  }, [future, current]);

  return {
    state: current,
    setState,
    endCoalesce,
    undo,
    canUndo: past.length > 0,
    redo,
    canRedo: future.length > 0,
  };
}
