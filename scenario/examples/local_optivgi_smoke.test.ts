// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Wave-0 test for scenario/examples/local_optivgi_smoke.yaml (Phase 17 LOCAL-02).
 *
 * Per 17-02-PLAN.md Task 1 <behavior>: structural validity of the 6-VCN Opti-VGI
 * smoke scenario, the research-delta-#3 cohort selection (Volkswagen_ID4_2023),
 * the D-04 site cap / verify.py header documentation, and the voltage/CitrineOS
 * port conventions. The aggregate-demand check (Test 5) enforces the >30 kW
 * oversubscription that makes curtailment unambiguous (LOCAL-02 success criterion 3).
 *
 * D-03, D-04, research delta #3, research delta #4 (perVcnIdTag CitrineOS
 * footgun).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
// @ts-expect-error — JS module without type declarations (F094)
import { loadScenario } from '../loader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(__dirname, '..', '..');
const SCENARIO_PATH = resolvePath(REPO_ROOT, 'scenario/examples/local_optivgi_smoke.yaml');
const EV_MODELS_PATH = resolvePath(REPO_ROOT, 'vcn_runtime/ev_models_data.json');

describe('local_optivgi_smoke.yaml (Phase 17 LOCAL-02)', () => {
  it('Test 1: validates via project-native CLI (validate-scenario exits 0)', () => {
    expect(() => {
      execSync(
        `npx tsx tools/vcn-bench.js validate-scenario --scenario ${SCENARIO_PATH}`,
        { cwd: REPO_ROOT, stdio: 'pipe' }
      );
    }).not.toThrow();
  });

  it('Test 2: vcn_cohort.count === 6 (D-03 cohort size)', () => {
    const scenario = loadScenario(SCENARIO_PATH);
    expect(scenario.vcn_cohort).toBeDefined();
    expect(scenario.vcn_cohort.count).toBe(6);
  });

  it('Test 3: ev_charge_profile generator uses Volkswagen_ID4_2023 (research delta #3)', () => {
    const scenario = loadScenario(SCENARIO_PATH);
    const evGen = (scenario.generators || []).find(
      (g: { type: string }) => g.type === 'ev_charge_profile'
    );
    expect(evGen, 'ev_charge_profile generator must be present').toBeDefined();
    expect(evGen.ev_model).toBe('Volkswagen_ID4_2023');
  });

  it('Test 4: adapter targets ws://localhost:8092 with per-VCN idTags (DEV-16: perVcnIdTag=true; pre-registered by citrineos-init.sh --vcn-count/--seed)', () => {
    const scenario = loadScenario(SCENARIO_PATH);
    expect(scenario.adapter, 'adapter block required').toBeDefined();
    expect(scenario.adapter.options, 'adapter.options required').toBeDefined();
    expect(scenario.adapter.options.csms_url).toBe('ws://localhost:8092');
    expect(scenario.adapter.options.idTag).toBe('VCN-BENCH_TAG_001');
    expect(scenario.adapter.options.perVcnIdTag).toBe(true);
  });

  it('Test 5: aggregate demand exceeds 30 kW site cap (forces curtailment per D-04)', () => {
    const evModels = JSON.parse(readFileSync(EV_MODELS_PATH, 'utf-8'));
    const vwId4 = evModels['Volkswagen_ID4_2023'];
    expect(vwId4, 'Volkswagen_ID4_2023 must exist in ev_models_data.json').toBeDefined();
    // 240 V VCN-BENCH convention (feedback_voltage_default_na.md): 230 V is a regression
    const aggregateKw = (vwId4.max_charge_a * 240 * 6) / 1000;
    expect(aggregateKw).toBeGreaterThan(30);
  });

  it('Test 6: YAML header (first 30 lines) documents 30 kW cap and verify.py PASS criteria', () => {
    const yamlText = readFileSync(SCENARIO_PATH, 'utf-8');
    const header = yamlText.split('\n').slice(0, 30).join('\n');
    expect(header).toMatch(/30 kW/);
    expect(header).toMatch(/verify\.py/);
  });
});
