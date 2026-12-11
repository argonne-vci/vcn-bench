// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * TimelineRow — renders a single swim lane row in the scenario timeline.
 * Uses dnd-timeline's useRow hook for positioning and drop zone registration.
 */
import React from "react";
import { useRow } from "dnd-timeline";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import { TimelineBlock } from "./TimelineBlock.js";

export interface TimelineRowData {
  id: string;
  label: string;
}

interface TimelineRowProps {
  row: TimelineRowData;
  items: ScenarioBlock[];
  validationErrors: ValidationError[];
  selectedBlockId?: string | null;
  onBlockClick: (blockId: string) => void;
  onBlockUpdate?: (blockId: string, params: Record<string, unknown>) => void;
  onBlockDelete?: (blockId: string) => void;
  onBlockClose?: () => void;
}

export function TimelineRow({
  row,
  items,
  validationErrors,
  selectedBlockId,
  onBlockClick,
  onBlockUpdate,
  onBlockDelete,
  onBlockClose,
}: TimelineRowProps) {
  const { setNodeRef, rowStyle, rowWrapperStyle, rowSidebarStyle } = useRow({ id: row.id });

  return (
    <div style={rowWrapperStyle} className="flex border-b border-border last:border-b-0">
      {/* Sidebar label */}
      <div
        style={rowSidebarStyle}
        className="flex items-center px-2 py-1 text-xs font-medium text-muted-foreground bg-muted/30 border-r border-border shrink-0 truncate"
        title={row.label}
      >
        {row.label}
      </div>

      {/* Row items area */}
      <div
        ref={setNodeRef}
        style={{ ...rowStyle, minHeight: 32 }}
        className="relative flex-1 bg-background even:bg-muted/10"
      >
        {items.map((block) => {
          const blockErrors = validationErrors.filter((e) => e.blockId === block.id);
          return (
            <TimelineBlock
              key={block.id}
              block={block}
              errors={blockErrors}
              isSelected={selectedBlockId === block.id}
              zIndex={10}
              onClick={onBlockClick}
              onUpdate={onBlockUpdate}
              onDelete={onBlockDelete}
              onClose={onBlockClose}
            />
          );
        })}
      </div>
    </div>
  );
}
