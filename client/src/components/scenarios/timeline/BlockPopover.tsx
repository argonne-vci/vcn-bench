// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * BlockPopover — inline property editor for a selected scenario block.
 * Uses Radix Popover positioned above the block.
 * Content varies by block action type.
 */
import React, { useEffect, useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Trash2 } from "lucide-react";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";

interface BlockPopoverProps {
  /** Currently selected block, or null if none selected */
  block: ScenarioBlock | null;
  /** Called when block params are updated */
  onUpdate: (blockId: string, params: Record<string, unknown>) => void;
  /** Called when the block's time span (start/end) is changed */
  onResize?: (blockId: string, span: { start: number; end: number }) => void;
  /** Called when block is deleted */
  onDelete: (blockId: string) => void;
  /** Called when popover is closed */
  onClose: () => void;
  /** Trigger element — the block div that was clicked */
  children: React.ReactNode;
}

/** Minimum block duration in milliseconds (1 second — matches integer-step UI). */
const MIN_BLOCK_DURATION_MS = 1000;

/** Format millisecond offset as "10.0s" */
function formatOffset(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Target selector options */
function TargetDisplay({ target }: { target: string }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-medium text-muted-foreground">Target</label>
      <span className="text-sm">{target === "all" ? "All VCNs" : `VCN ${target}`}</span>
    </div>
  );
}

/** Number input with label and range clamping */
interface NumberFieldProps {
  label: string;
  value: number | undefined;
  min?: number;
  step?: number;
  onChange: (value: number) => void;
}

function NumberField({ label, value, min = 0, step = 0.1, onChange }: NumberFieldProps) {
  const [inputValue, setInputValue] = useState(value !== undefined ? String(value) : "");

  useEffect(() => {
    setInputValue(value !== undefined ? String(value) : "");
  }, [value]);

  // Commit on every keystroke so the value lands in builder state immediately.
  // Previously we only committed on blur/Enter, which meant clicking Save
  // before the input lost focus PUT the pre-edit YAML to the server.
  const handleInput = (next: string) => {
    setInputValue(next);
    const parsed = parseFloat(next);
    if (!isNaN(parsed)) {
      onChange(Math.max(min, parsed));
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      <Input
        type="number"
        min={min}
        step={step}
        value={inputValue}
        onChange={(e) => handleInput(e.target.value)}
        className="h-7 text-sm w-full"
      />
    </div>
  );
}

/** Content for session.start / session.stop blocks */
function SessionContent({ block, onUpdate: _onUpdate }: { block: ScenarioBlock; onUpdate: (params: Record<string, unknown>) => void }) {
  return (
    <>
      <TargetDisplay target={block.target} />
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Time Offset</label>
        <span className="text-sm text-muted-foreground">{formatOffset(block.span.start)}</span>
      </div>
    </>
  );
}

/** Editable duration field — converts seconds ↔ ms and clamps to a minimum. */
function DurationField({
  block,
  onResize,
}: {
  block: ScenarioBlock;
  onResize: (span: { start: number; end: number }) => void;
}) {
  const durationSec = Math.round((block.span.end - block.span.start) / 1000);
  return (
    <NumberField
      label="Duration (s)"
      value={durationSec}
      min={MIN_BLOCK_DURATION_MS / 1000}
      step={1}
      onChange={(v) => {
        const seconds = Math.max(1, Math.round(v));
        onResize({ start: block.span.start, end: block.span.start + seconds * 1000 });
      }}
    />
  );
}

/** Content for control.setpoint blocks */
function SetpointContent({
  block,
  onUpdate,
  onResize,
}: {
  block: ScenarioBlock;
  onUpdate: (params: Record<string, unknown>) => void;
  onResize?: (span: { start: number; end: number }) => void;
}) {
  return (
    <>
      <TargetDisplay target={block.target} />
      <NumberField
        label="kW"
        value={block.params.kw as number | undefined}
        min={0}
        step={0.1}
        onChange={(v) => onUpdate({ kw: v })}
      />
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Time Offset</label>
        <span className="text-sm text-muted-foreground">{formatOffset(block.span.start)}</span>
      </div>
      {onResize && <DurationField block={block} onResize={onResize} />}
    </>
  );
}

/** Content for control.envelope blocks */
function EnvelopeContent({
  block,
  onUpdate,
  onResize,
}: {
  block: ScenarioBlock;
  onUpdate: (params: Record<string, unknown>) => void;
  onResize?: (span: { start: number; end: number }) => void;
}) {
  return (
    <>
      <TargetDisplay target={block.target} />
      <NumberField
        label="Max kW"
        value={block.params.max_kw as number | undefined}
        min={0}
        step={0.1}
        onChange={(v) => onUpdate({ max_kw: v })}
      />
      <NumberField
        label="Min kW"
        value={block.params.min_kw as number | undefined}
        min={0}
        step={0.1}
        onChange={(v) => onUpdate({ min_kw: v })}
      />
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Time Offset</label>
        <span className="text-sm text-muted-foreground">{formatOffset(block.span.start)}</span>
      </div>
      {onResize && <DurationField block={block} onResize={onResize} />}
    </>
  );
}

/** Content for program.enroll / program.unenroll blocks */
function ProgramContent({ block }: { block: ScenarioBlock }) {
  return (
    <>
      <TargetDisplay target={block.target} />
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Time Offset</label>
        <span className="text-sm text-muted-foreground">{formatOffset(block.span.start)}</span>
      </div>
    </>
  );
}

/** Fallback for generator types — read-only param display */
function GeneratorContent({
  block,
  onResize,
}: {
  block: ScenarioBlock;
  onResize?: (span: { start: number; end: number }) => void;
}) {
  return (
    <>
      <TargetDisplay target={block.target} />
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Action</label>
        <span className="text-xs text-muted-foreground font-mono">{block.action}</span>
      </div>
      {Object.entries(block.params).map(([key, value]) => (
        <div key={key} className="flex flex-col gap-0.5">
          <label className="text-xs font-medium text-muted-foreground">{key}</label>
          <span className="text-xs text-muted-foreground font-mono">{String(value)}</span>
        </div>
      ))}
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium text-muted-foreground">Time Offset</label>
        <span className="text-sm text-muted-foreground">{formatOffset(block.span.start)}</span>
      </div>
      {onResize && <DurationField block={block} onResize={onResize} />}
    </>
  );
}

export function BlockPopover({ block, onUpdate, onResize, onDelete, onClose, children }: BlockPopoverProps) {
  if (!block) {
    return <>{children}</>;
  }

  const handleUpdate = (params: Record<string, unknown>) => {
    onUpdate(block.id, params);
  };

  const handleResize = onResize
    ? (span: { start: number; end: number }) => onResize(block.id, span)
    : undefined;

  const renderContent = () => {
    switch (block.action) {
      case "control.session.start":
      case "control.session.stop":
        return <SessionContent block={block} onUpdate={handleUpdate} />;
      case "control.setpoint":
        return <SetpointContent block={block} onUpdate={handleUpdate} onResize={handleResize} />;
      case "control.envelope":
        return <EnvelopeContent block={block} onUpdate={handleUpdate} onResize={handleResize} />;
      case "program.enroll":
      case "program.unenroll":
        return <ProgramContent block={block} />;
      default:
        return <GeneratorContent block={block} onResize={handleResize} />;
    }
  };

  return (
    <Popover
      open={!!block}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        collisionPadding={8}
        className="w-64 p-3"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium capitalize">
              {block.label}
            </span>
          </div>

          {renderContent()}

          <div className="pt-1 border-t border-border">
            <Button
              variant="destructive"
              size="sm"
              className="w-full h-7 text-xs"
              onClick={() => {
                onDelete(block.id);
                onClose();
              }}
            >
              <Trash2 className="h-3 w-3" />
              Delete Block
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
