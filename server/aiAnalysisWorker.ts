// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { workerData, parentPort } from "worker_threads";
import { computeAiSummary } from "./aiAnalysis.js";
import type { ScenarioTimeline } from "./aiAnalysis.js";

interface WorkerInput {
  runId: string;
  telemetryPath: string;
  scenarioMeta: {
    name: string;
    description: string | null;
    cap_kw: number | null;
    timeline: ScenarioTimeline | null;
    /** F138 — injection outcome from run_manifest.json; absent/null means unknown. */
    site_limit_injection_status?: "applied" | "failed" | "not_attempted" | null;
  };
}

const { runId, telemetryPath, scenarioMeta } = workerData as WorkerInput;

computeAiSummary(runId, telemetryPath, undefined, scenarioMeta)
  .then((summary) => {
    parentPort!.postMessage({ ok: true, summary });
  })
  .catch((err: unknown) => {
    parentPort!.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
