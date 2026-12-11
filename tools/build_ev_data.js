#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * build_ev_data.js — One-time extraction script
 *
 * Reads SimPy EV charging CSV data (resolution + latency tests) and produces
 * vcn_runtime/ev_models_data.json with per-model parameters:
 *   - max_charge_a  (max observed current across both CSVs)
 *   - ramp_rate_a_per_s { up, down }  (99th-percentile slopes from latency CSV)
 *
 * Usage:
 *   node tools/build_ev_data.js --simpy-path /path/to/regd-simulation
 */

import { createReadStream, writeFileSync, readdirSync } from 'fs';
import { createInterface } from 'readline';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function parseArgs() {
  const args = process.argv.slice(2);
  let simpyPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--simpy-path' && args[i + 1]) {
      simpyPath = args[i + 1];
      i++;
    }
  }
  if (!simpyPath) {
    console.error('Usage: node tools/build_ev_data.js --simpy-path /path/to/regd-simulation');
    process.exit(1);
  }
  return { simpyPath };
}

// Quantile helper for sorted array
function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Read CSV and return rows as objects keyed by header names.
// Only returns the requested columns to save memory.
async function readCsv(filePath, columns) {
  const rows = [];
  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  let headers = null;
  let colIndices = null;

  for await (const line of rl) {
    if (!headers) {
      headers = line.split(',').map(h => h.trim());
      colIndices = columns.map(c => {
        const idx = headers.indexOf(c);
        if (idx === -1) throw new Error(`Column "${c}" not found in ${filePath}. Headers: ${headers.join(', ')}`);
        return idx;
      });
      continue;
    }
    const parts = line.split(',');
    const row = {};
    for (let i = 0; i < columns.length; i++) {
      row[columns[i]] = parseFloat(parts[colIndices[i]]);
    }
    // Skip rows with NaN values
    if (columns.some(c => isNaN(row[c]))) continue;
    rows.push(row);
  }
  return rows;
}

// Compute 99th-percentile ramp rates from latency CSV
// Matches SimPy ev_model.py:100-122 get_file_change_rate_a_by_s()
async function computeRampRates(latencyFile) {
  const rows = await readCsv(latencyFile, ['Epoch Time', 'Current']);
  if (rows.length < 2) throw new Error(`Not enough rows in ${latencyFile}`);

  // Compute slopes = current_diff / time_diff (time in seconds)
  const slopes = [];
  for (let i = 1; i < rows.length; i++) {
    const timeDiffS = (rows[i]['Epoch Time'] - rows[i - 1]['Epoch Time']) / 1000;
    if (timeDiffS <= 0) continue;
    const currentDiff = rows[i]['Current'] - rows[i - 1]['Current'];
    const slope = currentDiff / timeDiffS;
    // Filter out small changes to avoid noise (matches SimPy: slopes.abs() > 0.1)
    if (Math.abs(slope) > 0.1) {
      slopes.push(slope);
    }
  }

  slopes.sort((a, b) => a - b);

  // 99th percentile for up rate, -(1st percentile) for down rate
  // Matches SimPy: max_slope = slopes.quantile(0.99), min_slope = -slopes.quantile(0.01)
  const up = quantile(slopes, 0.99);
  const down = -quantile(slopes, 0.01);

  if (up <= 0) throw new Error(`Up ramp rate <= 0 in ${latencyFile}`);
  if (down <= 0) throw new Error(`Down ramp rate <= 0 in ${latencyFile}`);

  return { up: Math.round(up * 1000) / 1000, down: Math.round(down * 1000) / 1000 };
}

// Get max current from a CSV
async function getMaxCurrent(filePath) {
  const rows = await readCsv(filePath, ['Current']);
  let max = 0;
  for (const row of rows) {
    if (row['Current'] > max) max = row['Current'];
  }
  return Math.round(max * 1000) / 1000;
}

// Find a file in directory containing the model name
function findFile(dir, modelName) {
  const files = readdirSync(dir);
  const match = files.find(f => f.includes(modelName));
  if (!match) throw new Error(`No file found for model "${modelName}" in ${dir}`);
  return join(dir, match);
}

async function main() {
  const { simpyPath } = parseArgs();

  const chargingDataPath = join(simpyPath, 'regd_simulation', 'ev', 'charging_data');
  const latencyDir = join(chargingDataPath, 'latency');
  const resolutionDir = join(chargingDataPath, 'resolution');

  const models = [
    '2019_Etron', '2023_ID4', '2024_Cybertruck',
    '2024_Prologue', 'Bolt', 'GV60', 'Polestar3'
  ];

  const result = {};

  for (const model of models) {
    console.log(`Processing ${model}...`);

    const latencyFile = findFile(latencyDir, model);
    const resolutionFile = findFile(resolutionDir, model);

    const [rampRates, maxCurrentLatency, maxCurrentResolution] = await Promise.all([
      computeRampRates(latencyFile),
      getMaxCurrent(latencyFile),
      getMaxCurrent(resolutionFile),
    ]);

    const maxChargeA = Math.max(maxCurrentLatency, maxCurrentResolution);

    result[model] = {
      max_charge_a: Math.round(maxChargeA * 1000) / 1000,
      ramp_rate_a_per_s: rampRates,
    };

    console.log(`  max_charge_a: ${result[model].max_charge_a} A`);
    console.log(`  ramp_rate: up=${rampRates.up} A/s, down=${rampRates.down} A/s`);
  }

  const outputPath = join(ROOT, 'vcn_runtime', 'ev_models_data.json');
  writeFileSync(outputPath, JSON.stringify(result, null, 2) + '\n');
  console.log(`\nOutput written to: ${outputPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
