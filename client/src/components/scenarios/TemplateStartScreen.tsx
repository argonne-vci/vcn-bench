// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { yamlToBuilderState, type BuilderState } from "@/lib/scenarioBuilder";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Plus, LayoutTemplate, Terminal } from "lucide-react";

interface Scenario {
  id: string;
  name: string;
  description: string | null;
  yamlContent: string;
  tags: string[] | null;
  isTemplate: boolean;
  orgId: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

interface ScenariosResponse {
  scenarios: Scenario[];
  total: number;
}

interface TemplateStartScreenProps {
  onSelect: (state: BuilderState) => void;
}

const BLANK_YAML = `name: Untitled Scenario
description: ""
vcn_count: 1
timeline: []
`;

function isGeneratorTemplate(yamlContent: string): boolean {
  return yamlContent.includes("\ngenerators:");
}

function TemplateCard({
  name,
  description,
  tags,
  onClick,
}: {
  name: string;
  description: string | null;
  tags: string[] | null;
  onClick: () => void;
}) {
  return (
    <Card className="relative cursor-pointer hover:border-primary/60 hover:bg-muted/30 transition-colors focus-within:ring-2 focus-within:ring-ring">
      <CardHeader className="pb-2">
        <span className="font-medium text-sm">
          <button
            type="button"
            onClick={onClick}
            className="text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none max-w-full truncate"
          >
            {name}
          </button>
        </span>
      </CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground line-clamp-2">
          {description ?? "No description"}
        </p>
        {tags && tags.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-2">
            {tags
              .filter((t) => t !== "template")
              .map((tag) => (
                <span key={tag} className="text-xs bg-muted px-1.5 py-0.5 rounded">
                  {tag}
                </span>
              ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function TemplateStartScreen({ onSelect }: TemplateStartScreenProps) {
  const { data, isLoading } = useQuery<ScenariosResponse>({
    queryKey: ["scenarios", { isTemplate: true }],
    queryFn: () =>
      fetch("/api/scenarios/db?isTemplate=true", { credentials: "include" })
        .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); }),
  });

  const seedMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/scenarios/seed-templates").then(r => r.json()),
  });

  React.useEffect(() => {
    if (data && data.scenarios.length === 0 && !seedMutation.isPending && !seedMutation.isSuccess) {
      seedMutation.mutate();
    }
  }, [data]);

  function handleBlank() {
    onSelect(yamlToBuilderState(BLANK_YAML));
  }

  function handleTemplate(template: Scenario) {
    const state = yamlToBuilderState(template.yamlContent);
    onSelect({ ...state, name: template.name, description: template.description ?? "" });
  }

  const visualTemplates = data?.scenarios.filter(t => !isGeneratorTemplate(t.yamlContent)) ?? [];
  const generatorTemplates = data?.scenarios.filter(t => isGeneratorTemplate(t.yamlContent)) ?? [];
  const skeletons = Array.from({ length: 3 }, (_, i) => (
    <Card key={i}>
      <CardHeader className="pb-2">
        <Skeleton className="h-4 w-32" />
      </CardHeader>
      <CardContent>
        <Skeleton className="h-3 w-full" />
      </CardContent>
    </Card>
  ));

  return (
    <div className="max-w-4xl space-y-8">
      {/* This screen's own heading: the builder's main level-1 heading
          (scenario name, builder.tsx) only exists once a template is picked
          and `initialized` flips true. Before that, this is the only
          content AppShell renders at /scenarios/new, so it needs a real
          heading of its own — otherwise the route briefly has zero
          top-level headings. */}
      <h1 className="m-0 text-fs-title font-normal">New Scenario</h1>

      {/* ── Visual Builder ── */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <LayoutTemplate className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Visual Builder</h3>
          <span className="text-xs text-muted-foreground">: drag-and-drop timeline, 1–50 VCNs, real-time demand preview</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {/* Blank scenario */}
          <Card className="relative cursor-pointer hover:border-primary/60 hover:bg-muted/30 transition-colors focus-within:ring-2 focus-within:ring-ring">
            <CardHeader className="pb-2">
              <div className="flex items-center gap-2">
                <div className="rounded-md bg-primary/10 p-2">
                  <Plus className="h-4 w-4 text-primary" />
                </div>
                <span className="font-medium text-sm">
                  <button
                    type="button"
                    onClick={handleBlank}
                    className="text-left after:absolute after:inset-0 after:content-[''] focus-visible:outline-none max-w-full truncate"
                  >
                    Blank Scenario
                  </button>
                </span>
              </div>
            </CardHeader>
            <CardContent>
              <p className="text-xs text-muted-foreground">Start with an empty timeline and build from scratch</p>
            </CardContent>
          </Card>

          {isLoading ? skeletons : visualTemplates.map(template => (
            <TemplateCard
              key={template.id}
              name={template.name}
              description={template.description}
              tags={template.tags}
              onClick={() => handleTemplate(template)}
            />
          ))}
        </div>
      </div>

      {/* ── Scale Testing (Generator YAML) ── */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Scale Testing</h3>
          <span className="text-xs text-muted-foreground">: generator YAML, 20–1000 VCNs, edit YAML directly</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {isLoading ? skeletons : generatorTemplates.map(template => (
            <TemplateCard
              key={template.id}
              name={template.name}
              description={template.description}
              tags={template.tags}
              onClick={() => handleTemplate(template)}
            />
          ))}
        </div>
        {!isLoading && generatorTemplates.length === 0 && (
          <p className="text-xs text-muted-foreground">No scale testing templates found.</p>
        )}
      </div>

    </div>
  );
}
