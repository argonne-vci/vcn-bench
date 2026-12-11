// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Re-score a completed run from its telemetry, rewrite metrics/scorecard.json,
 * and patch the row in Postgres.
 *
 *   npx tsx tools/recompute-scorecard.mts <runId>
 *
 * Skips the DB patch when DATABASE_URL is unset.
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { computeScorecardSync, parseEvents } from '../metrics/score.js';

const runId = process.argv[2];
if (!runId) { console.error('usage: recompute-scorecard.mts <runId>'); process.exit(1); }

const outDir = join(import.meta.dirname, '..', 'runs', runId);
const scenario = JSON.parse(readFileSync(join(outDir, 'resolved_scenario.json'), 'utf-8'));

console.log('parsing events...');
const eventsPath = join(outDir, 'telemetry', 'events.jsonl');
const events = parseEvents(eventsPath);
console.log(`parsed ${events.length} events`);

const result = computeScorecardSync(runId, outDir, scenario, undefined, events);
console.log('overall:', result.overall);
console.log('summary:', JSON.stringify(result.summary));
for (const [k, v] of Object.entries(result.categories)) {
  console.log(' ', k, (v as any).status);
}

mkdirSync(join(outDir, 'metrics'), { recursive: true });
writeFileSync(join(outDir, 'metrics', 'scorecard.json'), JSON.stringify(result, null, 2));
console.log('wrote scorecard.json');

const url = process.env.DATABASE_URL;
if (!url) { console.warn('DATABASE_URL not set — skipping DB patch'); process.exit(0); }
const client = new pg.Client({ connectionString: url });
await client.connect();
const { pass = 0, fail = 0 } = result.summary;
const score = pass + fail > 0 ? pass / (pass + fail) : null;
await client.query(`UPDATE runs SET metrics_json = $1, score = $2 WHERE id = $3`, [result, score, runId]);
console.log('patched DB — score:', score);
await client.end();
