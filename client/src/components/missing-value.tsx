// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * MissingValue — Phase 47 Plan 02 Task 1 (COPY-01).
 *
 * The shared "no value" primitive: a visible, aria-hidden em dash plus an
 * sr-only "Not available" label, so screen readers announce a real word
 * instead of a stray punctuation mark. The default text colour is the OLD
 * palette's muted grey on purpose — screens not yet reskinned this milestone
 * must render pixel-identical until their own phase lands; pass
 * `className="text-text-4"` on a reskinned screen to use the v3 token instead.
 */
import React from "react";
import { cn } from "@/lib/utils";
import { MISSING_DASH } from "@/lib/format";

export function MissingValue({ className }: { className?: string }) {
  return (
    <span className={cn("text-muted-foreground", className)}>
      <span aria-hidden="true">{MISSING_DASH}</span>
      <span className="sr-only">Not available</span>
    </span>
  );
}
