#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { buildChartData, buildPerVcnChartData } from "../server/chartAggregator.js";
import { writeFleetCache, writePerVcnCache, PERVCN_CACHE_MAX_VCNS } from "../server/chartCache.js";

async function main() {
  const RUN_ID = process.argv[2];
  if (!RUN_ID) { console.error("Usage: precompute-chart-cache.ts <runId>"); process.exit(1); }
  const telemetryPath = `runs/${RUN_ID}/telemetry/events.jsonl`;

  console.log(`Pre-computing fleet chart cache for ${RUN_ID}...`);
  const t0 = Date.now();
  const fleet = await buildChartData(telemetryPath, 720);
  writeFleetCache(RUN_ID, 720, fleet);
  console.log(`Fleet done in ${((Date.now()-t0)/1000).toFixed(1)}s — ${fleet.physics.length} pts`);

  console.log(`Pre-computing per-VCN chart cache (${PERVCN_CACHE_MAX_VCNS} VCNs, 3000 pts)...`);
  const t1 = Date.now();
  const perVcn = await buildPerVcnChartData(telemetryPath, 3000, PERVCN_CACHE_MAX_VCNS);
  writePerVcnCache(RUN_ID, 3000, perVcn);
  console.log(`Per-VCN done in ${((Date.now()-t1)/1000).toFixed(1)}s — ${perVcn.vcns.length} VCNs`);
}

main().catch(e => { console.error(e); process.exit(1); });
