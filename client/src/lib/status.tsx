// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared status vocabulary: badge variants and status icons.
 *
 * F051 — these were copy-pasted per page. `STATUS_VARIANTS` (run status) was
 * byte-identical in run-detail.tsx and run-list.tsx; `MetricStatusIcon` was
 * byte-identical in run-detail.tsx and scorecard-categories.tsx; and the
 * PASS/WARN/FAIL badge map existed twice under two different names
 * (`SCORECARD_VARIANTS` in run-list.tsx, `STATUS_VARIANTS` in
 * scorecard-categories.tsx). Four copies of the same three ideas is four places
 * to forget when a status is added.
 *
 * `.tsx` rather than joining `format.ts` because the icons are components.
 */

import React from "react";
import { CheckCircle2, XCircle, AlertTriangle } from "lucide-react";

export type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

/**
 * Run lifecycle status → badge variant. Callers should still apply
 * `?? "outline"` so an unrecognised status degrades instead of rendering blank.
 */
export const RUN_STATUS_VARIANTS: Record<string, BadgeVariant> = {
  completed: "default",
  running: "secondary",
  enrolling: "secondary",
  pending: "outline",
  failed: "destructive",
  cancelled: "outline",
};

/** Scorecard verdict → badge variant. */
export const VERDICT_VARIANTS: Record<string, BadgeVariant> = {
  PASS: "default",
  WARN: "secondary",
  FAIL: "destructive",
  "n/a": "outline",
};

/**
 * Icon for a category verdict (uppercase PASS/WARN/FAIL).
 * Anything unrecognised renders a neutral dot rather than nothing, so a missing
 * verdict is visible on screen instead of silently collapsing the row.
 */
export function CategoryStatusIcon({ status }: { status: string }) {
  if (status === "PASS") return <CheckCircle2 className="h-4 w-4 text-green-500 shrink-0" />;
  if (status === "FAIL") return <XCircle className="h-4 w-4 text-destructive shrink-0" />;
  if (status === "WARN") return <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />;
  return <span className="h-4 w-4 rounded-full bg-muted inline-block shrink-0" />;
}

/**
 * Icon for an individual metric status (lowercase pass/fail).
 *
 * Deliberately has no WARN arm: individual metrics are pass/fail/informational,
 * and an informational metric gets the neutral dot. Kept beside
 * `CategoryStatusIcon` so the difference is visible rather than looking like an
 * omission in one of two scattered copies.
 */
export function MetricStatusIcon({ status }: { status: string }) {
  if (status === "pass") return <CheckCircle2 className="h-4 w-4 text-green-500 shrink-0" />;
  if (status === "fail") return <XCircle className="h-4 w-4 text-destructive shrink-0" />;
  return <span className="h-4 w-4 rounded-full bg-muted inline-block shrink-0" />;
}
