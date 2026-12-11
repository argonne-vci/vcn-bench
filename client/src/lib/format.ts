// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Shared display formatters.
 *
 * These used to be copy-pasted per page, which let them drift: the AI Analysis
 * tab rendered 120 s as "2m" while the Run Detail header rendered the same
 * value as "2m 0s", on the same page (F052). One implementation, one rule.
 */

/**
 * The em dash DESIGN.md's Writing section specifies for "no value" — never a
 * bare hyphen. Used by formatScore/formatDuration below and by the shared
 * `<MissingValue>` component (client/src/components/missing-value.tsx).
 */
export const MISSING_DASH = "—";

/** Render an integer count with thousands separators (DESIGN.md L37: "1000" must read "1,000"). */
export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** Render a 0..1 score as a percentage, or the em dash when unknown. */
export function formatScore(score: number | null): string {
  if (score === null) return MISSING_DASH;
  return `${(score * 100).toFixed(1)}%`;
}

/**
 * Render a duration in seconds per DESIGN.md's v3 wording contract:
 * "45 s", "3 min 39 s", "8 h 00 min" — never "3:39", "8:00 h" or "3m 39s".
 *
 * Seconds are floored, not rounded, so 119.7 s cannot render as "1 min 60 s".
 * Under a minute: "<s> s". Under an hour: "<m> min <ss> s" with seconds
 * zero-padded to 2 digits. An hour or more: "<h> h <mm> min" with minutes
 * zero-padded to 2 digits and seconds dropped entirely.
 */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return MISSING_DASH;
  const clamped = Math.max(0, seconds);
  const total = Math.floor(clamped);
  if (total < 60) return `${total} s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m} min ${String(s).padStart(2, "0")} s`;
  }
  const h = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  return `${h} h ${String(mm).padStart(2, "0")} min`;
}

/** Render an ISO timestamp as "3 hours ago", "2 days ago", etc. */
export function formatRelativeTime(dateStr: string | Date): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes !== 1 ? "s" : ""} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours !== 1 ? "s" : ""} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days !== 1 ? "s" : ""} ago`;
  return date.toLocaleDateString();
}
