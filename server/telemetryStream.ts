// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { createReadStream, existsSync } from "fs";
import { createInterface } from "readline";

/**
 * Hard caps and timeouts for telemetry endpoints (WR-04 / HARD-08 / HARD-09 / HARD-10).
 *
 * Rationale: telemetry JSONL files are produced by long-running scenarios and
 * can be arbitrarily large. Without bounds the server can OOM (unbounded
 * accumulation), pin file handles (no abort on disconnect), or block a worker
 * indefinitely (slow disk + slow client). These three numbers + the
 * AbortSignal contract close all three surfaces.
 *
 * Environment overrides exist for test-time injection (see test file); they
 * default to the production values when unset or unparseable.
 *
 * Phase 25 large-run support: reads on telemetry files above LARGE_RUN_THRESHOLD_BYTES
 * (500 MiB) use TELEMETRY_REQUEST_TIMEOUT_LARGE_MS instead of TELEMETRY_REQUEST_TIMEOUT_MS.
 * TELEMETRY_REQUEST_TIMEOUT_LARGE_MS is env-var-overridable (same as TELEMETRY_REQUEST_TIMEOUT_MS);
 * LARGE_RUN_THRESHOLD_BYTES is a fixed 500 MiB constant per Phase 25 D-02.
 */
function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const MAX_TELEMETRY_EVENTS = parsePositiveInt(
  process.env.MAX_TELEMETRY_EVENTS,
  50_000,
);
export const MAX_COMPARE_EVENTS = parsePositiveInt(
  process.env.MAX_COMPARE_EVENTS,
  50_000,
);
export const TELEMETRY_REQUEST_TIMEOUT_MS = parsePositiveInt(
  process.env.TELEMETRY_REQUEST_TIMEOUT_MS,
  30_000,
);
export const TELEMETRY_REQUEST_TIMEOUT_LARGE_MS = parsePositiveInt(
  process.env.TELEMETRY_REQUEST_TIMEOUT_LARGE_MS,
  300_000,
);
export const LARGE_RUN_THRESHOLD_BYTES = 500 * 1024 * 1024;

export interface StreamResult {
  events: object[];
  truncated: boolean;
}

/**
 * Stream a telemetry JSONL file with a hard event cap, an optional filter
 * predicate, and AbortSignal-based cancellation.
 *
 * Contract:
 * - Missing/empty path → resolves to { events: [], truncated: false } (parity
 *   with the legacy loadRunTelemetry contract — telemetry is optional).
 * - Malformed JSON lines and blank lines are skipped silently.
 * - When `events.length >= cap`, the readline is closed immediately and the
 *   underlying file stream is destroyed; result.truncated is set true.
 * - When `signal.aborted` is already true on entry, rejects with an AbortError
 *   without opening the file.
 * - When `signal` fires mid-stream, the readline is closed, the file stream
 *   is destroyed, and the promise rejects with an AbortError.
 * - The readline is always closed in a finally block — no file descriptor
 *   leaks on any code path.
 */
export async function streamTelemetryWithCap(
  telemetryPath: string,
  filter: (ev: Record<string, unknown>) => boolean,
  cap: number,
  signal?: AbortSignal,
): Promise<StreamResult> {
  if (signal?.aborted) {
    throw new Error("AbortError: stream aborted before start");
  }

  if (!telemetryPath || !existsSync(telemetryPath)) {
    return { events: [], truncated: false };
  }

  const events: object[] = [];
  let truncated = false;
  const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
  const rl = createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      rl.close();
    } catch {
      /* ignore */
    }
    try {
      fileStream.destroy();
    } catch {
      /* ignore */
    }
  };
  signal?.addEventListener("abort", onAbort);

  try {
    for await (const line of rl) {
      if (aborted) break;
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (filter(ev)) {
          events.push(ev);
          if (events.length >= cap) {
            truncated = true;
            rl.close();
            fileStream.destroy();
            break;
          }
        }
      } catch {
        // Skip malformed JSON lines — telemetry writer is best-effort.
        continue;
      }
    }

    if (aborted) {
      throw new Error("AbortError: stream aborted mid-read");
    }

    return { events, truncated };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      rl.close();
    } catch {
      /* ignore */
    }
    if (!fileStream.destroyed) {
      try {
        fileStream.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}
