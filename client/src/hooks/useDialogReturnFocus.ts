// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { useEffect, useRef } from "react";

/**
 * Radix's `DialogContent` only restores focus to the element that opened it
 * when that element is a `DialogTrigger` — it tracks the trigger via a ref
 * set by that component. A `<Dialog open={...}>` driven by external state
 * (no `DialogTrigger`) has no trigger ref, so Radix's default
 * `onCloseAutoFocus` still calls `event.preventDefault()` and focus silently
 * drops to `<body>` on close. Capture whatever was focused when the dialog
 * opened and hand back an `onCloseAutoFocus` that restores it.
 */
export function useDialogReturnFocus(open: boolean) {
  const previouslyFocused = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      previouslyFocused.current = document.activeElement as HTMLElement | null;
    }
  }, [open]);

  return (event: Event) => {
    event.preventDefault();
    previouslyFocused.current?.focus();
  };
}
