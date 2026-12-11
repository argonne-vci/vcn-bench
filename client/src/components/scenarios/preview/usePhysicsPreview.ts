// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useDebounce } from "@/hooks/useDebounce";
import type { BuilderState, ScenarioBlock } from "@/lib/scenarioBuilder";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PreviewPoint {
  t: number; // time in milliseconds from scenario start
  kw: number; // aggregate power in kW
}

interface TimelineEvent {
  offset_ms: number;
  /** End offset for span-scoped actions (setpoint, envelope). Markers omit. */
  end_ms?: number;
  action: string;
  target: string;
  params?: Record<string, unknown>;
}

interface PreviewScenario {
  vcn_cohort: { count: number };
  timeline: TimelineEvent[];
}

interface PreviewResponse {
  points: PreviewPoint[];
}

// ─── Builder state → scenario object ─────────────────────────────────────────

/**
 * Convert BuilderState to a scenario object suitable for POST /api/preview.
 * Sorts blocks by start time and maps to timeline events.
 */
export function builderStateToScenario(state: BuilderState): PreviewScenario {
  const sortedBlocks = [...state.blocks].sort(
    (a: ScenarioBlock, b: ScenarioBlock) => a.span.start - b.span.start
  );

  const timeline: TimelineEvent[] = sortedBlocks.map((block: ScenarioBlock) => {
    const event: TimelineEvent = {
      offset_ms: block.span.start,
      action: block.action,
      target: block.target,
    };
    // Setpoint/envelope blocks are span-scoped — the preview honors end_ms so
    // the curve only follows the setpoint during the block's own window.
    if (block.action === "control.setpoint" || block.action === "control.envelope") {
      event.end_ms = block.span.end;
    }
    if (Object.keys(block.params).length > 0) {
      event.params = block.params;
    }
    return event;
  });

  return {
    vcn_cohort: { count: state.vcnCount },
    timeline,
  };
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function usePhysicsPreview(
  state: BuilderState,
  evModelConfig: unknown | null
) {
  // Serialize the scenario derived from state so the debounced value's identity
  // changes only when the scenario content actually changes. Passing the raw
  // object would restart the debounce timer on every parent render (since
  // builderStateToScenario returns a fresh object each call), and the debounced
  // value would never commit while the parent re-renders faster than 500ms.
  const scenarioJson = useMemo(
    () => JSON.stringify(builderStateToScenario(state)),
    [state],
  );
  const evModelConfigJson = useMemo(
    () => JSON.stringify(evModelConfig),
    [evModelConfig],
  );

  const debouncedScenarioJson = useDebounce(scenarioJson, 500);
  const debouncedEvModelConfigJson = useDebounce(evModelConfigJson, 500);

  const debouncedScenario = useMemo(
    () => JSON.parse(debouncedScenarioJson) as PreviewScenario,
    [debouncedScenarioJson],
  );
  const debouncedEvModelConfig = useMemo(
    () => JSON.parse(debouncedEvModelConfigJson) as unknown,
    [debouncedEvModelConfigJson],
  );

  const { data, isLoading, error } = useQuery<PreviewResponse>({
    queryKey: ["preview", debouncedScenarioJson, debouncedEvModelConfigJson],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/preview", {
        scenario: debouncedScenario,
        evModelConfig: debouncedEvModelConfig,
      });
      return res.json() as Promise<PreviewResponse>;
    },
    enabled: debouncedScenario.timeline.length > 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  return {
    points: data?.points,
    isLoading,
    error,
  };
}
