// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * TimelineBlock — renders a single event block in the scenario timeline.
 * Uses dnd-timeline's useItem hook for drag, resize, and positioning.
 * Color-coded by action type with error state support.
 */
import React from "react";
import { useItem } from "dnd-timeline";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../../lib/scenarioValidation.js";
import { BlockPopover } from "./BlockPopover.js";

// Color coding by action type
// Session blocks are semi-transparent backgrounds; action blocks are solid
const BLOCK_COLOR_MAP: Record<string, string> = {
  "control.session.start": "bg-blue-500 text-white",
  "control.session.stop": "bg-red-500 text-white",
  "control.envelope": "bg-amber-500 text-white",
  "program.enroll": "bg-purple-500 text-white",
  "program.unenroll": "bg-purple-700 text-white",
};

// Alternating green shades for consecutive setpoint blocks
const SETPOINT_COLORS = [
  "bg-green-600 text-white",
  "bg-emerald-600 text-white",
  "bg-teal-600 text-white",
  "bg-green-700 text-white",
];

function getBlockColor(action: string, colorIndex: number = 0): string {
  if (action === "control.setpoint") {
    return SETPOINT_COLORS[colorIndex % SETPOINT_COLORS.length];
  }
  if (BLOCK_COLOR_MAP[action]) return BLOCK_COLOR_MAP[action];
  return "bg-slate-500 text-white";
}

interface TimelineBlockProps {
  block: ScenarioBlock;
  errors: ValidationError[];
  isSelected?: boolean;
  /** Z-index for stacking order (higher = on top) */
  zIndex?: number;
  /** Color index for alternating shades of same-type blocks */
  colorIndex?: number;
  onClick: (blockId: string) => void;
  onUpdate?: (blockId: string, params: Record<string, unknown>) => void;
  onResize?: (blockId: string, span: { start: number; end: number }) => void;
  onDelete?: (blockId: string) => void;
  onClose?: () => void;
}

export function TimelineBlock({
  block,
  errors,
  isSelected,
  zIndex = 1,
  colorIndex = 0,
  onClick,
  onUpdate,
  onResize,
  onDelete,
  onClose,
}: TimelineBlockProps) {
  const { setNodeRef, attributes, listeners, itemStyle, itemContentStyle, isDragging } = useItem({
    id: block.id,
    span: block.span,
    data: { rowId: block.rowId },
  });

  const hasErrors = errors.length > 0;
  const errorMessages = errors.map((e) => e.message).join("\n");

  const blockEl = (
    <div
      ref={setNodeRef}
      style={{ ...itemStyle, zIndex: isSelected ? 100 : zIndex }}
      className={cn(
        "absolute top-1 bottom-1 rounded-sm overflow-hidden select-none",
        isDragging && "opacity-70 cursor-grabbing",
        !isDragging && "cursor-grab",
        hasErrors && "ring-2 ring-red-500"
      )}
    >
      {/* Left resize handle */}
      <div
        className="absolute left-0 top-0 bottom-0 w-1.5 hover:bg-white/40 cursor-ew-resize z-10"
      />

      {/* Main drag + content area */}
      <button
        type="button"
        style={itemContentStyle}
        {...listeners}
        {...attributes}
        onClick={(e) => {
          e.stopPropagation();
          onClick(block.id);
        }}
        className={cn(
          "h-full flex items-center px-2 text-xs font-medium border-r-2 border-r-black/30 text-left w-full",
          getBlockColor(block.action, colorIndex)
        )}
      >
        <span className="truncate">{block.label}</span>
      </button>

      {/* Right resize handle */}
      <div
        className="absolute right-0 top-0 bottom-0 w-1.5 hover:bg-white/40 cursor-ew-resize z-10"
      />
    </div>
  );

  // Wrap with error tooltip if needed
  const wrappedEl = hasErrors ? (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{blockEl}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs whitespace-pre-wrap text-xs">
          {errorMessages}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : blockEl;

  // Wrap with BlockPopover when edit callbacks are provided
  if (onUpdate && onDelete && onClose) {
    return (
      <BlockPopover
        block={isSelected ? block : null}
        onUpdate={onUpdate}
        onResize={onResize}
        onDelete={onDelete}
        onClose={onClose}
      >
        {wrappedEl}
      </BlockPopover>
    );
  }

  return wrappedEl;
}
