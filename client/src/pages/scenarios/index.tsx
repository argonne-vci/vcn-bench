// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenarios page header — Phase 50 Plan 06 Task 3 (SCEN-01 / PD-50-12).
 *
 * Header matches `Scenarios v3.dc.html:24-27`: "Import YAML" (secondary,
 * opens the existing YamlImportDialog) and "New scenario" (chalk link to
 * `/scenarios/new`). Import reuses the builder's own YAML parser and the
 * existing scenario-create endpoint — an imported scenario is saved, then
 * opened on its new Scenario Detail page.
 */
import React from "react";
import { Link, useLocation } from "wouter";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import ScenarioList from "@/components/scenarios/ScenarioList";
import { YamlImportDialog } from "@/components/scenarios/YamlImportExportDialog";
import { builderStateToYaml, type BuilderState } from "@/lib/scenarioBuilder";

interface CreatedScenario {
  id: string;
  name: string;
}

export default function ScenarioListPage() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [importOpen, setImportOpen] = React.useState(false);

  // PD-50-12: save the imported scenario, then open its Scenario Detail page.
  const importMutation = useMutation({
    mutationFn: (state: BuilderState): Promise<CreatedScenario> =>
      apiRequest("POST", "/api/scenarios/db", {
        name: state.name.trim().slice(0, 100) || "Imported scenario",
        description: state.description || undefined,
        yamlContent: builderStateToYaml(state),
        tags: [],
      }).then((r) => r.json()),
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ["scenarios"] });
      navigate(`/scenarios/${created.id}`);
    },
    onError: (err: Error) => {
      toast({ title: "Import failed", description: err.message, variant: "destructive" });
    },
  });

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] pb-24 text-fs-body text-text-1">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-4 pt-10">
        <h1 className="m-0 text-fs-title font-normal">Scenarios</h1>
        <div className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="h-10 whitespace-nowrap rounded-control bg-surface-3 px-4 text-fs-label text-text-1 hover:bg-line-2"
          >
            Import YAML
          </button>
          <Link
            href="/scenarios/new"
            className="inline-flex h-10 items-center whitespace-nowrap rounded-control bg-chalk px-4 text-fs-label text-bg-page"
          >
            New scenario
          </Link>
        </div>
      </div>
      <ScenarioList />
      <YamlImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={(state) => importMutation.mutate(state)}
      />
    </div>
  );
}
