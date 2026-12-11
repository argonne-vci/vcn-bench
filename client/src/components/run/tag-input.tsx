// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Phase 42 — the tag component family (42-UI-SPEC § Tag Chip Contract).
 *
 * One family, three configurations: `TagChip` is the shared presentational
 * wrapper used by the read-only display state and the run list's filter state,
 * and `TagInput` is the editable state. Keeping the chip in one place is what
 * stops the three states drifting apart visually.
 *
 * Caps and normalisation come from `@shared/declared-metadata` — the same
 * module the server writes through — so the client and the server cannot
 * disagree about what a tag is. Do not retype the numbers here.
 */
import * as React from "react";
import { X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { apiJson } from "@/lib/queryClient";
import {
  MAX_TAGS,
  MAX_TAG_LENGTH,
  normalizeTags,
} from "@shared/declared-metadata";

/**
 * How many tags an operator must reach before the counter appears. Not a cap,
 * so it is local rather than shared — it exists only to warn that the shared
 * cap is close.
 */
const COUNTER_VISIBLE_FROM = 7;

export interface TagChipProps {
  children: React.ReactNode;
  /** Badge variant — `secondary` for display, `outline`/`default` for filters. */
  variant?: "default" | "secondary" | "outline";
  /** When present the chip renders a real button, never a div with a handler. */
  onClick?: () => void;
  /** Filter state, reflected as `aria-pressed` on the button form. */
  pressed?: boolean;
  className?: string;
}

/**
 * The one presentational chip. Same rounded, extra-small, same-padding
 * treatment in every state.
 */
export function TagChip({
  children,
  variant = "secondary",
  onClick,
  pressed,
  className,
}: TagChipProps) {
  const badge = (
    <Badge variant={variant} className={cn("gap-1 text-xs", className)}>
      {children}
    </Badge>
  );

  if (!onClick) return badge;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className="rounded-md cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {badge}
    </button>
  );
}

export interface TagInputProps {
  /** Committed tags, already normalised. */
  value: string[];
  /** Called with the whole normalised next list. */
  onChange: (tags: string[]) => void;
  /**
   * Autocomplete source. When omitted the component fetches the org's tags
   * from `GET /api/runs/tags` itself; pass it to avoid the request.
   */
  suggestions?: string[];
  /** Id for an external `<Label htmlFor>`. */
  id?: string;
  placeholder?: string;
  "aria-label"?: string;
}

/**
 * The editable tag state: chips plus a typing surface, with an org-scoped
 * autocomplete listbox. Keyboard-complete — Enter commits, Backspace on an
 * empty input removes the last chip, the arrow keys walk the suggestions and
 * Escape dismisses them.
 */
export function TagInput({
  value,
  onChange,
  suggestions,
  id,
  placeholder = "Add a tag, then press Enter",
  "aria-label": ariaLabel = "Tags",
}: TagInputProps) {
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(-1);
  const [dismissed, setDismissed] = React.useState(false);
  const [announcement, setAnnouncement] = React.useState("");
  const [fetched, setFetched] = React.useState<string[]>([]);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listboxId = React.useId();

  const provided = suggestions !== undefined;

  // Fetch the org's existing tags only when the caller did not supply them.
  // A failure here degrades to "no suggestions"; it must never break typing.
  React.useEffect(() => {
    if (provided) return;
    let cancelled = false;
    apiJson<{ tags: string[] }>("GET", "/api/runs/tags")
      .then((body) => {
        if (!cancelled) setFetched(body?.tags ?? []);
      })
      .catch(() => {
        if (!cancelled) setFetched([]);
      });
    return () => {
      cancelled = true;
    };
  }, [provided]);

  const pool = provided ? suggestions! : fetched;
  const atCap = value.length >= MAX_TAGS;

  const matches = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return pool.filter((tag) => tag.includes(q) && !value.includes(tag));
  }, [pool, query, value]);

  const open = !dismissed && !atCap && matches.length > 0;

  const commit = React.useCallback(
    (raw: string) => {
      const next = normalizeTags([...value, raw]);
      if (next.length > MAX_TAGS) return;
      setQuery("");
      setActiveIndex(-1);
      setDismissed(false);
      if (next.length !== value.length) {
        setAnnouncement(`Added tag ${next[next.length - 1]}`);
        onChange(next);
      }
    },
    [onChange, value],
  );

  const removeAt = React.useCallback(
    (index: number) => {
      const tag = value[index];
      if (tag === undefined) return;
      setAnnouncement(`Removed tag ${tag}`);
      onChange(value.filter((_, i) => i !== index));
    },
    [onChange, value],
  );

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" && matches.length > 0) {
      event.preventDefault();
      setDismissed(false);
      setActiveIndex((i) => (i + 1) % matches.length);
      return;
    }
    if (event.key === "ArrowUp" && matches.length > 0) {
      event.preventDefault();
      setDismissed(false);
      setActiveIndex((i) => (i <= 0 ? matches.length - 1 : i - 1));
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setDismissed(true);
        setActiveIndex(-1);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (open && activeIndex >= 0) {
        commit(matches[activeIndex]);
      } else if (query.trim()) {
        commit(query);
      }
      return;
    }
    if (event.key === "Backspace" && query === "" && value.length > 0) {
      event.preventDefault();
      removeAt(value.length - 1);
    }
  }

  return (
    <div className="relative">
      {/* The chip row and the typing surface share one bordered box so the
          whole thing reads as a single field, matching the signed-off mockup. */}
      <div
        className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2"
        onClick={() => inputRef.current?.focus()}
      >
        {value.map((tag, index) => (
          <TagChip key={tag}>
            {tag}
            <button
              type="button"
              aria-label={`Remove tag ${tag}`}
              onClick={(event) => {
                event.stopPropagation();
                removeAt(index);
                inputRef.current?.focus();
              }}
              className="rounded-sm hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </TagChip>
        ))}
        <input
          ref={inputRef}
          id={id}
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={
            open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined
          }
          autoComplete="off"
          disabled={atCap}
          maxLength={MAX_TAG_LENGTH}
          placeholder={value.length === 0 ? placeholder : undefined}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(-1);
            setDismissed(false);
          }}
          onKeyDown={handleKeyDown}
          className="h-7 min-w-24 flex-1 border-0 bg-transparent px-1 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
      </div>

      {value.length >= COUNTER_VISIBLE_FROM && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {value.length}/{MAX_TAGS}
        </p>
      )}

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Tag suggestions"
          className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-md border border-border bg-popover p-1 shadow-md"
        >
          {matches.map((tag, index) => (
            <li
              key={tag}
              id={`${listboxId}-opt-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              onMouseDown={(event) => {
                event.preventDefault();
                commit(tag);
              }}
              className={cn(
                "cursor-pointer rounded-sm px-2 py-1 text-sm",
                index === activeIndex && "bg-accent text-accent-foreground",
              )}
            >
              {tag}
            </li>
          ))}
        </ul>
      )}

      {/* Screen readers get every add and remove; sighted users see the chips. */}
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}
