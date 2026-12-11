// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useScenarioActions — Phase 50 Plan 02 Task 2 (SCENDET-03 / PD-50-13).
 *
 * Delete/duplicate mutations, run-modal prop derivation, and the two dialog
 * open/close booleans — lifted verbatim out of ScenarioCard.tsx so Scenario
 * Detail's header actions (Plan 50-07) and ScenarioCard itself (Task 3)
 * share one implementation instead of duplicating it.
 *
 * The one behavior change versus the original ScenarioCard mutation is
 * PD-50-13: a 409 SCENARIO_HAS_RUNS delete shows human-readable copy (see
 * the "Delete failed" toast below) instead of the raw "409: ..." status-line
 * `apiRequest` throws.
 */
import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { yamlToBuilderState } from "@/lib/scenarioBuilder";
import type { RunDefaults } from "./RunFromBuilderModal";

/**
 * SB23: the builder reads its title from the YAML's own `name:` field
 * (builder.tsx's `yamlToBuilderState`), not the DB row's `name` column — so
 * a duplicate whose YAML still says the original name silently loses the
 * " (copy)" suffix the first time it's opened and saved, colliding with the
 * source scenario. Patch the embedded name too, field-only (not a full
 * yamlToBuilderState/builderStateToYaml round-trip, which is lossy for
 * generator-based scenarios — see builder.tsx's `hasGenerators` guard).
 */
function withRenamedYaml(yamlContent: string, name: string): string {
  const doc = yamlParse(yamlContent);
  if (doc && typeof doc === "object" && "name" in doc) {
    doc.name = name;
    return yamlStringify(doc);
  }
  return yamlContent;
}

export interface ScenarioLike {
  id: string;
  name: string;
  description: string | null;
  yamlContent: string;
  tags: string[] | null;
  isTemplate: boolean;
  runDefaults?: RunDefaults | null;
}

interface ScenariosResponse {
  scenarios: ScenarioLike[];
  total: number;
}

export interface ScenarioRunProps {
  vcnCount: number;
  csmsUrl: string;
  seed: number | null;
  sampleIntervalMs: number;
  siteCapKw: number | null;
}

/** Matches ScenarioCard's pre-existing fallback for unparseable YAML. */
const DEFAULT_RUN_PROPS: ScenarioRunProps = {
  vcnCount: 1,
  csmsUrl: "ws://localhost:9000",
  seed: null,
  sampleIntervalMs: 1000,
  siteCapKw: null,
};

export interface UseScenarioActionsOptions {
  onDeleted?: () => void;
  onDuplicated?: (created: { id: string; name: string }) => void;
}

export interface UseScenarioActionsResult {
  remove: () => void;
  duplicate: () => void;
  isDeleting: boolean;
  isDuplicating: boolean;
  runProps: ScenarioRunProps;
  deleteDialogOpen: boolean;
  setDeleteDialogOpen: (open: boolean) => void;
  runDialogOpen: boolean;
  setRunDialogOpen: (open: boolean) => void;
}

/** PD-50-13: detect a 409 SCENARIO_HAS_RUNS response without parsing JSON twice. */
function isScenarioHasRunsError(message: string): boolean {
  return message.startsWith("409") || message.includes("SCENARIO_HAS_RUNS");
}

export function useScenarioActions(
  scenario: ScenarioLike,
  opts: UseScenarioActionsOptions = {},
): UseScenarioActionsResult {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [deleteDialogOpen, setDeleteDialogOpen] = React.useState(false);
  const [runDialogOpen, setRunDialogOpen] = React.useState(false);

  // Derive run properties from the scenario's YAML — fall back to defaults if parsing fails.
  const runProps = React.useMemo<ScenarioRunProps>(() => {
    try {
      const s = yamlToBuilderState(scenario.yamlContent);
      return {
        vcnCount: s.vcnCount,
        csmsUrl: s.csmsUrl,
        seed: s.seed,
        sampleIntervalMs: s.sampleIntervalMs,
        siteCapKw: s.siteCapKw,
      };
    } catch {
      return DEFAULT_RUN_PROPS;
    }
  }, [scenario.yamlContent]);

  const deleteMutation = useMutation({
    mutationFn: async () => {
      await apiRequest("DELETE", `/api/scenarios/db/${scenario.id}`);
    },
    onSuccess: () => {
      // Immediately remove from cache so the card/row disappears without waiting for a refetch.
      const cacheKey = ["scenarios", { isTemplate: scenario.isTemplate }];
      qc.setQueryData(cacheKey, (old: ScenariosResponse | undefined) => {
        if (!old) return old;
        return {
          ...old,
          scenarios: old.scenarios.filter((s) => s.id !== scenario.id),
          total: Math.max(0, old.total - 1),
        };
      });
      qc.invalidateQueries({ queryKey: ["scenarios"] });
      toast({ title: "Scenario deleted", description: `"${scenario.name}" has been deleted.` });
      opts.onDeleted?.();
    },
    onError: (err: Error) => {
      if (isScenarioHasRunsError(err.message)) {
        toast({
          title: "Delete failed",
          description: "This scenario has runs. Delete its runs on the Runs page first.",
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Delete failed", description: err.message, variant: "destructive" });
    },
  });

  const duplicateMutation = useMutation({
    mutationFn: (): Promise<{ id: string; name: string }> => {
      const name = `${scenario.name} (copy)`;
      return apiRequest("POST", "/api/scenarios/db", {
        name,
        description: scenario.description,
        yamlContent: withRenamedYaml(scenario.yamlContent, name),
        tags: scenario.tags,
        isTemplate: false,
      }).then((r) => r.json());
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ["scenarios"] });
      toast({ title: "Scenario duplicated", description: `Created "${scenario.name} (copy)".` });
      opts.onDuplicated?.(created);
    },
    onError: () => {
      toast({ title: "Duplicate failed", description: "Could not duplicate the scenario.", variant: "destructive" });
    },
  });

  return {
    remove: () => deleteMutation.mutate(),
    duplicate: () => duplicateMutation.mutate(),
    isDeleting: deleteMutation.isPending,
    isDuplicating: duplicateMutation.isPending,
    runProps,
    deleteDialogOpen,
    setDeleteDialogOpen,
    runDialogOpen,
    setRunDialogOpen,
  };
}
