// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { createReadStream, existsSync } from "fs";
import { createInterface } from "readline";
import {
  MAX_COMPARE_EVENTS,
  type StreamResult,
} from "./telemetryStream.js";

/**
 * Event types relevant to comparison view charts.
 */
export const COMPARE_EVENT_TYPES: Set<string> = new Set([
  "control.envelope_received",
  "control.setpoint_received",
  "model.meter_sample",
  "vcn.state_transition",
]);

export { MAX_COMPARE_EVENTS };

/**
 * Stream a telemetry JSONL file and return compare-relevant events with
 * envelope deduplication in a single pass.
 *
 * Problem: high-VCN runs emit O(vcnCount × setpoints) envelope_received
 * events (~56k for 1000 VCNs), exhausting the event cap before any
 * meter_sample events are seen.
 *
 * Single-pass solution:
 *   - envelope_received: overwrite lastEnvelopeByVcn[vcnId] in-place — never
 *     counted toward the cap. At end of scan, prepend the final per-VCN
 *     envelope values (O(vcnCount) ≤ ~1000 events for any fleet size).
 *   - All other compare event types: collected up to MAX_COMPARE_EVENTS cap.
 *
 * This guarantees full meter_sample coverage for the complete run duration
 * regardless of fleet size, in a single O(N) file scan.
 *
 * Returns `{ events: [], truncated: false }` for missing/empty path.
 * Skips malformed JSON lines. Respects AbortSignal.
 */
export async function loadRunTelemetry(
  telemetryPath: string,
  signal?: AbortSignal,
): Promise<StreamResult> {
  if (signal?.aborted) {
    throw new Error("AbortError: stream aborted before start");
  }

  if (!telemetryPath || !existsSync(telemetryPath)) {
    return { events: [], truncated: false };
  }

  // last envelope per VCN — overwritten on each occurrence, never capped
  const lastEnvelopeByVcn = new Map<string, object>();
  // non-envelope compare events, capped at MAX_COMPARE_EVENTS
  const nonEnvelopeEvents: object[] = [];
  let truncated = false;

  const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
  const rl = createInterface({ input: fileStream, crlfDelay: Infinity });

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try { rl.close(); } catch { /* ignore */ }
    try { fileStream.destroy(); } catch { /* ignore */ }
  };
  signal?.addEventListener("abort", onAbort);

  try {
    for await (const line of rl) {
      if (aborted) break;
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        const et = ev["event_type"] as string | undefined;
        if (!et || !COMPARE_EVENT_TYPES.has(et)) continue;

        if (et === "control.envelope_received") {
          // Always overwrite — keeps only last envelope per VCN, no cap needed
          const vcnId = (ev["vcn_id"] as string | undefined) ?? "";
          lastEnvelopeByVcn.set(vcnId, ev);
        } else {
          nonEnvelopeEvents.push(ev);
          if (nonEnvelopeEvents.length >= MAX_COMPARE_EVENTS) {
            truncated = true;
            rl.close();
            fileStream.destroy();
            break;
          }
        }
      } catch { continue; }
    }

    if (aborted) throw new Error("AbortError: stream aborted mid-read");

    // Prepend deduped envelopes so carry-forward works correctly in chart-builders
    const events: object[] = [...lastEnvelopeByVcn.values(), ...nonEnvelopeEvents];
    return { events, truncated };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { rl.close(); } catch { /* ignore */ }
    if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /* ignore */ }
  }
}
