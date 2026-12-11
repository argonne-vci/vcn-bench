// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useDemandEnvelope — Plan 15-09 / ENV-02.
 *
 * Debounced hook (200 ms) that projects BuilderState → FleetSession[] →
 * EnvelopeBucket[] via the pure `computeDemandEnvelope` module. Mirrors the
 * loading/empty/error state shape of `usePhysicsPreview` so the caller can
 * mount either preview interchangeably.
 *
 * Bucket width is auto-derived from the horizon (max departure) so the chart
 * is bounded to ≤ 500 buckets — this is the ENV-03 perf budget assumption.
 *
 * The pure helpers are imported via a namespace alias (`demandEnvelopeModule`)
 * so the test suite can spy on `computeDemandEnvelope` to verify the debounce
 * collapses N rapid state updates to 1 compute call (T-15-09-01 mitigation:
 * not a "DoS attack" per se, but the same render-pressure shape).
 *
 * Plan 51-01 / PD-51-03 refinement (review finding 51-01 MEDIUM): an
 * optional 4th `enabled` parameter (default true) gates the fleet envelope
 * computation to Fleet mode only. While `enabled` is false the hook builds
 * no sessions digest, schedules no timer, drops any previously-committed
 * result, and returns `{ buckets: [], isLoading: false, error: null }` —
 * so CSMS Injection mode neither recomputes nor surfaces stale Fleet-mode
 * data. `ExpectedPowerChart.tsx` omits the 4th argument and is unaffected.
 */
import { useEffect, useMemo, useState } from "react";
import * as demandEnvelopeModule from "@shared/demandEnvelope";
import type { EnvelopeBucket } from "@shared/demandEnvelope";
import { computeMaxPowerKwPerVcn } from "@/lib/maxPower";
import type { BuilderState } from "@/lib/scenarioBuilder";
import type { EvModelConfig, ModelEntry } from "@/lib/evModels";

const DEBOUNCE_MS = 200;
const MAX_BUCKETS = 500;
const MIN_BUCKET_MS = 100;
const MAX_BUCKET_MS = 60_000;

export interface UseDemandEnvelopeResult {
  buckets: EnvelopeBucket[];
  isLoading: boolean;
  error: string | null;
}

/**
 * Choose a bucket width that keeps the chart at ≤ MAX_BUCKETS while
 * staying within the [MIN_BUCKET_MS, MAX_BUCKET_MS] range. The horizon
 * is the max departure across all sessions (or a 60s floor when empty).
 */
export function chooseBucketMs(horizonMs: number): number {
  const target = Math.ceil(horizonMs / MAX_BUCKETS);
  if (target < MIN_BUCKET_MS) return MIN_BUCKET_MS;
  if (target > MAX_BUCKET_MS) return MAX_BUCKET_MS;
  return target;
}

/**
 * computeEnvelopeForState — Phase 50 Plan 02 Task 1 (D-02 / SCEN-01).
 *
 * The pure projection BuilderState → EnvelopeBucket[] that useDemandEnvelope's
 * debounced effect runs today, extracted so every Scenarios-family preview
 * (template cards, Scenario Detail's "Expected power" chart) can call the
 * exact same computation instead of growing a second envelope path (D-02,
 * RESEARCH Pitfall 4). Sizes maxPowerKwByVcn to
 * max(vcnCount, maxVcnIndex + 1) before calling computeDemandEnvelope, same
 * as the hook always has, so a scenario YAML referencing a vcn_N id beyond
 * vcnCount still contributes to the envelope instead of being silently
 * dropped by computeDemandEnvelope's own defensive bounds check.
 *
 * Calls `demandEnvelopeModule.computeDemandEnvelope` through the namespace
 * import (not a direct import) so existing and future callers can still spy
 * on it via `vi.spyOn(demandEnvelopeModule, "computeDemandEnvelope")`.
 */
export function computeEnvelopeForState(
  state: BuilderState,
  evModelConfig: EvModelConfig | null,
  modelsMap: Map<string, ModelEntry>,
): EnvelopeBucket[] {
  const sessions = demandEnvelopeModule.extractFleetSessionsFromBlocks(state.blocks);
  const maxVcnIndex = sessions.reduce((m, s) => Math.max(m, s.vcnIndex), -1);
  const effectiveVcnCount = Math.max(state.vcnCount, maxVcnIndex + 1);
  const maxPowerKwByVcn = computeMaxPowerKwPerVcn(
    evModelConfig,
    effectiveVcnCount,
    modelsMap,
  );
  const maxDeparture = sessions.reduce(
    (m, s) => Math.max(m, s.departure_ms),
    0,
  );
  const horizonMs = maxDeparture > 0 ? maxDeparture + 1_000 : 60_000;
  const bucketMs = chooseBucketMs(horizonMs);
  return demandEnvelopeModule.computeDemandEnvelope(
    sessions,
    maxPowerKwByVcn,
    bucketMs,
    horizonMs,
  );
}

export function useDemandEnvelope(
  state: BuilderState,
  evModelConfig: EvModelConfig | null,
  modelsMap: Map<string, ModelEntry>,
  enabled = true,
): UseDemandEnvelopeResult {
  // Stable JSON key keeps the debounce timer from restarting on every parent
  // render — same trick usePhysicsPreview uses for its scenario payload.
  // We only depend on the slice of state we actually consume (vcnCount +
  // blocks), and on a stable digest of evModelConfig + modelsMap.
  // Phase 50 Plan 02: the effect below now calls the shared
  // computeEnvelopeForState(state, ...), which re-derives sessions from
  // state.blocks itself (O(n) over the timeline, not a hot path) — so this
  // key no longer needs to hand sessions back to the effect the way the
  // original WR-02 fix did.
  // Plan 51-01: when disabled, skip building the sessions digest entirely —
  // a constant key means the effect below never schedules a timer.
  const inputsKey = useMemo(() => {
    if (!enabled) return "__disabled__";
    const sessions = demandEnvelopeModule.extractFleetSessionsFromBlocks(state.blocks);
    return JSON.stringify({
      sessions,
      vcnCount: state.vcnCount,
      evModelConfig,
      modelNames: Array.from(modelsMap.keys()).sort(),
    });
  }, [enabled, state.blocks, state.vcnCount, evModelConfig, modelsMap]);

  const [committed, setCommitted] = useState<{
    buckets: EnvelopeBucket[];
    error: string | null;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!enabled) {
      // Plan 51-01: drop any previously-committed Fleet-mode result so a
      // mode flip to CSMS Injection never surfaces stale buckets.
      setCommitted(null);
      setIsLoading(false);
      return;
    }

    // Every key change re-arms the debounce window; the previous timer is
    // cleared in cleanup so only the trailing edge fires.
    setIsLoading(true);
    const handle = setTimeout(() => {
      try {
        // Reuses stableSessions's extraction work implicitly: computeEnvelopeForState
        // re-derives sessions from state.blocks, which is cheap (O(n) over the
        // timeline) and keeps this call site matching the single shared signature
        // every Scenarios-family preview now calls (D-02).
        const buckets = computeEnvelopeForState(state, evModelConfig, modelsMap);
        setCommitted({ buckets, error: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setCommitted({ buckets: [], error: message });
      } finally {
        setIsLoading(false);
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(handle);
    // We intentionally re-arm on inputsKey change, NOT on every state object
    // identity change — the JSON digest collapses no-op rerenders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputsKey, enabled]);

  if (!enabled) {
    return { buckets: [], isLoading: false, error: null };
  }

  return {
    buckets: committed?.buckets ?? [],
    isLoading,
    error: committed?.error ?? null,
  };
}
