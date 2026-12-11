// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// shadcn primitives (DropdownMenuContent/Item/Label, etc.) merge their
// className through cn(). The stock tailwind-merge config reads the v3
// `text-fs-*` classes as text colours (so a v3 font-size override collides
// with and sometimes loses to `text-sm`) and has no idea `rounded-control`/
// `rounded-panel` are radii (so they merely sit beside `rounded-sm`/
// `rounded-md` instead of replacing them). Teaching these as their own
// classGroups makes a v3 override replace the shadcn default it's meant to.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "fs-verdict",
            "fs-value",
            "fs-title",
            "fs-section",
            "fs-panel",
            "fs-body",
            "fs-label",
            "fs-caption",
          ],
        },
      ],
      rounded: [{ rounded: ["control", "panel"] }],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
