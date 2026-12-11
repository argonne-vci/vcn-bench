// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Child process entry point for scorecard computation.
// Spawned by computeScorecard() via child_process.spawn under tsx,
// so all .js → .ts imports resolve correctly.
import { readFileSync, statSync } from 'node:fs';
import { computeScorecardSync, streamScore } from './score.js';

// ---------------------------------------------------------------------------
// Dual-path configuration
// ---------------------------------------------------------------------------

/** File size threshold above which the streaming accumulator path is used.
 * Constant — NOT configurable via env var (D-02).
 *
 * F104: was 500 MB. Measured on a 470 MB / 830k-event slice of run 3d407e69,
 * i.e. a file that sat just under the old bar:
 *   legacy (parse the whole file into objects)  1237 MB peak RSS, 5.9 s
 *   streaming (one readline pass)                200 MB peak RSS, 4.3 s
 * The streaming path is cheaper AND faster, and after F148-F151 both paths agree
 * on all 6,720 scorecard values for that file, so the only thing the old bar
 * bought was a gigabyte of heap in the child process.
 */
export const STREAMING_THRESHOLD_BYTES = 150 * 1024 * 1024; // 150 MB

/**
 * Selects the scoring path based on file size.
 * Exported for unit testing without spawning a child process.
 */
export function selectScoringPath(fileSize: number): 'streaming' | 'legacy' {
  return fileSize > STREAMING_THRESHOLD_BYTES ? 'streaming' : 'legacy';
}

// ---------------------------------------------------------------------------
// Child process entry point
// ---------------------------------------------------------------------------

/**
 * Main worker entry point — only runs when invoked as a child process
 * (i.e., when --arg-file is present in argv). When imported as a module
 * for unit testing, the exported helpers above are safe to use.
 */
async function runWorker() {
  // Args written to a temp file to avoid ARG_MAX limits with large scenario objects.
  const argFileIdx = process.argv.indexOf('--arg-file');
  if (argFileIdx === -1 || !process.argv[argFileIdx + 1]) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'Missing --arg-file argument' }) + '\n');
    process.exit(1);
  }
  const input = JSON.parse(readFileSync(process.argv[argFileIdx + 1], 'utf-8'));
  const { runId, outDir, scenario, runtimeMetrics, siteCapKw, siteLimitSchedule, evModelConfig } = input;

  try {
    const { join } = await import('node:path');
    const eventsPath = join(outDir, 'telemetry', 'events.jsonl');

    // Determine file size for dual-path gate (T-25-01-04: wrapped in try/catch)
    let fileSize = 0;
    try {
      fileSize = statSync(eventsPath).size;
    } catch {
      // File missing — size stays 0; legacy path handles graceful-degradation via existsSync
    }

    let result;
    if (selectScoringPath(fileSize) === 'streaming') {
      // Large file (> STREAMING_THRESHOLD_BYTES): use streaming accumulator path
      result = await streamScore(eventsPath, runId, outDir, scenario, runtimeMetrics, siteCapKw, siteLimitSchedule, evModelConfig);
    } else {
      // Small file: computeScorecardSync parses the file itself. Do NOT
      // pre-parse and pass the array in — a preloaded array cannot carry the
      // malformed-line count, so the F082 warning would be lost on this path.
      result = computeScorecardSync(runId, outDir, scenario, runtimeMetrics, undefined, siteCapKw, siteLimitSchedule, evModelConfig);
    }

    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    process.exit(0);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err) }) + '\n');
    process.exit(1);
  }
}

// Only run the worker main body when invoked as a CLI child process (--arg-file present).
// When imported as a module (e.g., for unit tests of selectScoringPath / STREAMING_THRESHOLD_BYTES),
// the side-effectful entry point is skipped.
if (process.argv.includes('--arg-file')) {
  runWorker();
}
