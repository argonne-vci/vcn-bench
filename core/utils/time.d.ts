/**
 * Type declarations for core/utils/time.js
 *
 * Added for F050: three separate `isoNow` implementations had grown across the
 * OCPP adapter while this module already exported one. Importing it from
 * TypeScript needed this shim, since `core/` has no `.ts` implementation files.
 *
 * Keep in step with core/utils/time.js if its exports change.
 */

/** Current time as an ISO 8601 string. */
export function isoNow(): string;

/** Current time as milliseconds since the epoch. */
export function timestampMs(): number;

/**
 * Format a millisecond duration for display: "850ms", "12.34s", "2m 5.0s".
 *
 * NOT the same as `client/src/lib/format.ts`'s `formatDuration`, which takes
 * SECONDS and renders "2m 5s" for UI. This one is for CLI and log output.
 */
export function formatDuration(ms: number): string;
