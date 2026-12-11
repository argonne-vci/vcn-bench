// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ResultBadge — Phase 50 Plan 01 Task 3 (PD-50-04).
 *
 * v3 badge styling (13px/500 per UI-SPEC Typography) over a `RunResultKind`
 * from `@/lib/run-result`.
 */
import React from "react";
import { cn } from "@/lib/utils";
import { RESULT_BADGE_CLASSES, type RunResultKind } from "@/lib/run-result";

export function ResultBadge({ kind, label }: { kind: RunResultKind; label: string }) {
  return (
    <span
      className={cn(
        "inline-block whitespace-nowrap rounded-control border px-2 py-[3px] text-fs-caption font-medium",
        RESULT_BADGE_CLASSES[kind],
      )}
    >
      {label}
    </span>
  );
}
