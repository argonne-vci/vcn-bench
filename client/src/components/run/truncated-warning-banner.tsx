// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import React from "react";
import { AlertTriangle } from "lucide-react";

export interface TruncatedWarningBannerProps {
  label?: string;
}

export function TruncatedWarningBanner({ label }: TruncatedWarningBannerProps) {
  return (
    <div
      data-testid="truncated-warning-banner"
      className="rounded-md border border-amber-500/40 bg-amber-50/60 dark:bg-amber-950/20 p-3 flex items-start gap-3"
    >
      <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
          {label ? `${label}: Showing first 50,000 events` : "Showing first 50,000 events"}
        </p>
        <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
          Large run was truncated. Charts may be incomplete.
        </p>
      </div>
    </div>
  );
}
