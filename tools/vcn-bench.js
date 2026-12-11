#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * VCN-BENCH CLI Entry Point
 * Real-Time Flexible Load Validation Platform
 *
 * Commands:
 *   validate-scenario  Validate a scenario YAML file
 *   run                Execute a scenario and produce run artifacts
 *   score              Run TypeScript metrics scoring on a completed run
 */

import { Command } from 'commander';
import { loadScenario, resolveScenario } from '../scenario/loader.js';
import { validateScenario, printValidationResult } from '../scenario/validator.js';
import { createClock } from '../vcn_runtime/clock.js';
import { DeterministicScheduler } from '../vcn_runtime/scheduler.js';
import { createVcnCohort } from '../vcn_runtime/vcn.js';
import { createAdapter, getAdapterConfigFromScenario, resolveChargeBoxIdentities } from '../adapters/index.ts';
import { TelemetryWriter } from '../telemetry/writer.js';
import { generateRunId } from '../core/utils/ids.js';
import { RuntimeMetricsCollector } from '../vcn_runtime/runtime_metrics.js';
import { normalizeAction } from '../scenario/actions.js';
import { createRunManifest } from '../core/contracts/run_manifest.js';
import { AuditPackBuilder } from '../audit/builder.js';
import { computeScorecard } from '../metrics/score.js';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { join, resolve, basename, dirname, relative, sep } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';

// ─── Output directory guard (F114) ─────────────────────────────────────────────

/** Repo root — this file lives in tools/. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Directories a run must never write into. A run scatters
 * `resolved_scenario.json`, `run_manifest.json`, `audit_pack.zip`,
 * `metrics/*.json` and `telemetry/events.jsonl` across its `--out` dir.
 */
const PROTECTED_DIRS = [
  '.git', '.github', '.planning', 'node_modules', 'adapters', 'audit', 'client',
  'core', 'docs', 'loadtest', 'metrics', 'scenario', 'script', 'server',
  'shared', 'telemetry', 'tools', 'vcn_runtime',
];

/**
 * Reject an `--out` that would scatter artifacts across the repo, or null if fine.
 *
 * On 2026-06-23 a run with `--out .` wrote six artifacts into the repo root AND
 * into `metrics/` and `telemetry/` — all untracked and unignored, so they became
 * permanent `git status` noise and false grep hits inside source trees (F114).
 * The files were cleaned up; this stops it happening again.
 *
 * Writing OUTSIDE the repo is always allowed — this only guards the repo itself.
 */
function checkOutDir(outDir) {
  if (outDir === REPO_ROOT) {
    return 'refusing to write run artifacts into the repository root';
  }
  const rel = relative(REPO_ROOT, outDir);
  // Outside the repo, or on another drive — not our business.
  if (rel.startsWith('..') || resolve(rel) === rel) return null;

  const top = rel.split(sep)[0];
  if (PROTECTED_DIRS.includes(top)) {
    return `refusing to write run artifacts into the source directory '${top}/'`;
  }
  return null;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Select VCNs matching a target selector from the scenario timeline.
 *
 * @param {Array} vcns   Full VCN cohort array
 * @param {string} target  One of: 'all', 'vcn_<N>', or 'cohort:<name>'
 * @returns {Array} Matching VCN subset
 */
function getTargetVcns(vcns, target) {
  if (!target || target === 'all') {
    return vcns;
  }

  if (target.startsWith('vcn_')) {
    const index = parseInt(target.replace('vcn_', ''), 10);
    if (index >= 0 && index < vcns.length) {
      return [vcns[index]];
    }
    console.warn(`Warning: target '${target}' out of range, applying to all VCNs`);
    return vcns;
  }

  if (target.startsWith('cohort:')) {
    const cohortName = target.replace('cohort:', '');
    const filtered = vcns.filter(vcn => vcn.config && vcn.config.cohort === cohortName);
    if (filtered.length > 0) {
      return filtered;
    }
    console.warn(`Warning: no VCNs matched cohort '${cohortName}', applying to all VCNs`);
    return vcns;
  }

  console.warn(`Warning: unknown target selector '${target}', applying to all VCNs`);
  return vcns;
}

/**
 * Create an async action handler that invokes vcn.executeAction().
 *
 * @param {string} action    Canonical or legacy action name
 * @param {object} params    Parameters to pass through
 * @returns {Function} Async handler accepting { vcn, params }
 */
function createActionHandler(action, params) {
  return async ({ vcn, params: ctxParams }) => {
    const mergedParams = { ...params, ...ctxParams };
    return vcn.executeAction(action, mergedParams);
  };
}

// ─── CLI Setup ─────────────────────────────────────────────────────────────────

const program = new Command();

program
  .name('vcn-bench')
  .description('Real-Time Flexible Load Validation Platform CLI')
  .version('1.0.0');

// ─── validate-scenario ────────────────────────────────────────────────────────

program
  .command('validate-scenario')
  .description('Validate a scenario YAML file for structural correctness')
  .requiredOption('--scenario <path>', 'Path to the scenario YAML file')
  .action((opts) => {
    try {
      const scenarioPath = resolve(opts.scenario);
      const scenario = loadScenario(scenarioPath);
      const result = validateScenario(scenario);
      const valid = printValidationResult(result, scenarioPath);

      if (!valid) {
        process.exit(1);
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  });

// ─── run ──────────────────────────────────────────────────────────────────────

program
  .command('run')
  .description('Execute a scenario and produce run artifacts')
  .requiredOption('--scenario <path>', 'Path to the scenario YAML file')
  .requiredOption('--out <path>', 'Output directory for run artifacts')
  .option('--seed <number>', 'Random seed for deterministic execution', '12345')
  .option('--csms <url>', "Override the scenario's adapter.options.csms_url (ws:// or wss://)")
  .option('--no-zip', 'Skip creating the audit pack zip file')
  .action(async (opts) => {
    try {
      const scenarioPath = resolve(opts.scenario);
      const outDir = resolve(opts.out);

      // F114: fail before doing any work, not after scattering artifacts.
      const outDirProblem = checkOutDir(outDir);
      if (outDirProblem) {
        console.error(`\n✗ --out ${opts.out} → ${outDir}`);
        console.error(`  ${outDirProblem}.`);
        console.error('  Use a dedicated directory, e.g. --out runs/$(date +%s).\n');
        process.exit(1);
      }

      const seed = parseInt(opts.seed, 10);
      const createZip = opts.zip !== false;

      console.log('');
      console.log('┌─────────────────────────────────────────────────┐');
      console.log('│  VCN-BENCH Run                                      │');
      console.log('└─────────────────────────────────────────────────┘');
      console.log('');

      // ── Validate scenario ──────────────────────────────────────────────────

      const rawScenario = loadScenario(scenarioPath);
      const validationResult = validateScenario(rawScenario);

      if (!validationResult.valid) {
        printValidationResult(validationResult, scenarioPath);
        process.exit(1);
      }

      console.log(`✓ Scenario valid: ${scenarioPath}`);

      // ── Resolve scenario ───────────────────────────────────────────────────

      // Real time only since 2026-09-10. `timeSpeed` used to default to 10 here (not 1 like
      // the bridge), so every scenario without a `time:` block recorded speed 10 in its
      // manifest while RealClock ignored the value entirely — 24 archived manifests say
      // real_time/10 and none of them ran at 10x.
      const timeConfig = rawScenario.time || {};
      const startTime = timeConfig.start_time || new Date().toISOString();

      const resolvedScenario = resolveScenario(rawScenario, { seed, startTime });
      console.log(`✓ Scenario resolved (seed=${seed})`);

      // F132: --csms overrides the scenario's CSMS URL. Applied BEFORE
      // resolved_scenario.json is written so the artifact records the endpoint the
      // run actually used, not the placeholder the YAML shipped with. Mirrors what
      // server/bridge.ts already does with params.csmsUrl for web-triggered runs.
      if (opts.csms) {
        if (!/^wss?:\/\//.test(opts.csms)) {
          console.error(`\n✗ --csms ${opts.csms}`);
          console.error('  Must be a WebSocket URL starting with ws:// or wss://.\n');
          process.exit(1);
        }
        if (!resolvedScenario.adapter) {
          // Don't invent an adapter block. A scenario with none runs on the stub
          // adapter, which never opens a socket — silently accepting --csms here
          // would let an operator believe they were pointed at a live CSMS.
          console.error(`\n✗ --csms ${opts.csms}`);
          console.error(`  ${scenarioPath} declares no 'adapter:' block, so it runs on the stub`);
          console.error('  adapter and never connects to a CSMS. Nothing to override.\n');
          process.exit(1);
        }
        resolvedScenario.adapter.options = resolvedScenario.adapter.options || {};
        // ocpp16j reads csms_url; the stub adapter ignores both. Set both for safety.
        resolvedScenario.adapter.options.csms_url = opts.csms;
        resolvedScenario.adapter.options.url = opts.csms;
        console.log(`✓ CSMS URL overridden: ${opts.csms}`);
      }

      // ── Set up output directory ────────────────────────────────────────────

      mkdirSync(outDir, { recursive: true });
      mkdirSync(join(outDir, 'telemetry'), { recursive: true });
      mkdirSync(join(outDir, 'metrics'), { recursive: true });
      mkdirSync(join(outDir, 'logs'), { recursive: true });

      console.log(`✓ Output directory: ${outDir}`);

      // ── Generate run ID ────────────────────────────────────────────────────

      const runId = generateRunId(seed);
      console.log(`✓ Run ID: ${runId}`);

      // ── Set up telemetry ───────────────────────────────────────────────────

      const telemetryPath = join(outDir, 'telemetry', 'events.jsonl');
      const telemetryWriter = new TelemetryWriter(telemetryPath);
      telemetryWriter.init();

      const runStartTime = new Date().toISOString();
      telemetryWriter.writeRunStarted(runId, resolvedScenario.name, seed, runStartTime);

      // ── Set up clock ───────────────────────────────────────────────────────

      const clock = createClock();
      clock.start(startTime);
      telemetryWriter.setClock(clock);

      console.log(`✓ Time mode: real_time`);

      // ── Set up scheduler ───────────────────────────────────────────────────

      const scheduler = new DeterministicScheduler(seed);
      scheduler.setBaseLogicalTime(clock.logicalNow());

      // ── Create VCN cohort ──────────────────────────────────────────────────

      const vcnCount = resolvedScenario.vcn_cohort.count;
      const vcns = createVcnCohort(vcnCount, seed, resolvedScenario.vcn_cohort?.config || {});
      console.log(`✓ Created VCN cohort: ${vcnCount} nodes`);

      // ── Set up adapter ─────────────────────────────────────────────────────

      const adapterConfig = getAdapterConfigFromScenario(resolvedScenario);
      const adapter = createAdapter(adapterConfig.type, adapterConfig.options || {});

      // CBID-06: record the identity each VCN will present, then write the
      // resolved scenario. This write used to happen before the cohort existed,
      // so the artifact could never name the identities that actually connected.
      // null (stub adapter) means "unknown", which is not the same as "none".
      const chargeBoxIdentities = resolveChargeBoxIdentities(adapter, vcns);
      resolvedScenario._resolved = {
        ...(resolvedScenario._resolved || {}),
        charge_box_identities: chargeBoxIdentities,
      };
      writeFileSync(
        join(outDir, 'resolved_scenario.json'),
        JSON.stringify(resolvedScenario, null, 2)
      );
      adapter.setTelemetryWriter(telemetryWriter);
      adapter.setRunId(runId);
      adapter.setClock(clock);

      // ── Wire VCNs ──────────────────────────────────────────────────────────

      for (const vcn of vcns) {
        vcn.setAdapter(adapter);
        vcn.setTelemetryWriter(telemetryWriter);
        vcn.setRunId(runId);
      }

      // ── Schedule timeline events ───────────────────────────────────────────

      console.log('\n─ Scheduling timeline events ─');

      const baseLogicalTime = clock.logicalNow();
      let sequenceNumber = 0;

      // pendingCommands tracks dispatch.command_sent events for onPowerSample matching
      const pendingCommands = new Map(); // commandId -> { vcnId, targetKw, sentLogicalSec, confirmed }

      // Wire CSMS-initiated commands into pendingCommands so onPowerSample can emit
      // dispatch.power_confirmed when the VCN's power confirms the setpoint.
      if (typeof adapter.setOnCommandRegistered === 'function') {
        adapter.setOnCommandRegistered((commandId, vcnId, targetKw, powerAtDispatch, sentLogicalSec, isCurtailment) => {
          pendingCommands.set(commandId, { vcnId, targetKw, powerAtDispatch, sentLogicalSec, confirmed: false, isCurtailment, raiseReacted: false });
        });
      }

      for (const timelineEvent of resolvedScenario.timeline) {
        const scheduledLogicalMs = baseLogicalTime + timelineEvent.offset_ms;
        const action = timelineEvent.action;
        const target = timelineEvent.target;

        const targetVcns = getTargetVcns(vcns, target);

        for (const vcn of targetVcns) {
          let handler = createActionHandler(action, timelineEvent.params);

          // Wrap setpoint actions to emit dispatch.command_sent telemetry
          if (action === 'control.setpoint' || action === 'session.setpoint') {
            const originalHandler = handler;
            const capturedVcnId = vcn.id;
            const capturedParams = timelineEvent.params;
            handler = async (context) => {
              const targetKw = capturedParams?.setpoint_kw || capturedParams?.target_kw || 0;
              const commandId = randomUUID();
              const sentLogicalSec = clock.logicalNow() / 1000;
              const powerAtDispatch = context.vcn?.currentPowerKw ?? 0;
              const isCurtailment = targetKw < powerAtDispatch;
              pendingCommands.set(commandId, {
                vcnId: capturedVcnId,
                targetKw,
                powerAtDispatch,
                sentLogicalSec,
                confirmed: false,
                isCurtailment,
                raiseReacted: false
              });
              telemetryWriter.writeDispatchCommandSent(capturedVcnId, commandId, 'setpoint', targetKw, isCurtailment);
              return originalHandler(context);
            };
          }

          scheduler.schedule(timelineEvent.offset_ms, action, handler, {
            vcnId: vcn.id,
            vcn: vcn,
            params: timelineEvent.params
          });

          telemetryWriter.writeScheduled(scheduledLogicalMs, sequenceNumber, action, {
            runId: runId,
            vcnId: vcn.id,
            timestamps: clock.getTimestamps()
          });

          sequenceNumber++;

          // control.envelope's duration_ms previously had no runtime effect — nothing
          // cleared VCN.currentEnvelope when it elapsed, so a scenario-set cap (e.g. a
          // demand-response window) could stay latched past its window and leak into
          // the live fleet aggregate as a stale, unbounded setpoint.
          const envelopeDurationMs = timelineEvent.params?.duration_ms;
          if (action === 'control.envelope' && envelopeDurationMs > 0) {
            const clearOffsetMs = timelineEvent.offset_ms + envelopeDurationMs;
            const clearHandler = createActionHandler('control.envelope', { clear: true });
            scheduler.schedule(clearOffsetMs, 'control.envelope', clearHandler, {
              vcnId: vcn.id,
              vcn: vcn,
              params: {}
            });
            telemetryWriter.writeScheduled(baseLogicalTime + clearOffsetMs, sequenceNumber, 'control.envelope', {
              runId: runId,
              vcnId: vcn.id,
              timestamps: clock.getTimestamps()
            });
            sequenceNumber++;
          }
        }

        // Schedule fleet availability snapshot after per-VCN actions for setpoint/session-start events
        if (action === 'control.setpoint' || action === 'control.session.start' ||
            action === 'session.setpoint' || action === 'session.start') {
          const snapshotAllVcns = vcns; // capture full cohort for fleet count
          const triggerEventType = (action === 'control.setpoint' || action === 'session.setpoint')
            ? 'session.setpoint'
            : 'session.start';
          scheduler.schedule(timelineEvent.offset_ms, 'fleet.availability_snapshot', async () => {
            const enrolledCount = snapshotAllVcns.length;
            let activeCount = 0;
            for (const v of snapshotAllVcns) {
              const state = v.getState();
              if (state === 'active' || state === 'finishing') {
                activeCount++;
              }
            }
            if (activeCount === 0) return; // no sessions established yet — skip noise snapshot
            const availRate = enrolledCount > 0 ? activeCount / enrolledCount : 0;
            telemetryWriter.writeFleetAvailabilitySnapshot(
              enrolledCount,
              activeCount,
              availRate,
              triggerEventType
            );
          }, {});
        }

        console.log(
          `  scheduled: ${action} → ${target || 'all'} ` +
          `(+${timelineEvent.offset_ms}ms, ${targetVcns.length} VCNs)`
        );
      }

      console.log(`✓ ${sequenceNumber} events scheduled`);

      // ── Start runtime metrics collector ────────────────────────────────────

      const metricsCollector = new RuntimeMetricsCollector(100);
      metricsCollector.start();

      // ── Execute ────────────────────────────────────────────────────────────

      console.log('\n─ Executing timeline ─');

      const sampleIntervalMs = resolvedScenario.time?.sample_interval_ms || 50;

      const onPowerSample = (vcnId, logicalSec, powerKw, _targetKw) => {
        for (const [commandId, cmd] of pendingCommands.entries()) {
          if (cmd.vcnId !== vcnId) continue;
          const responseTimeSec = logicalSec - cmd.sentLogicalSec;
          if (cmd.isCurtailment && !cmd.confirmed) {
            // Curtailment: fire when power falls to ≤ new limit
            if (powerKw <= cmd.targetKw) {
              cmd.confirmed = true;
              telemetryWriter.writeDispatchPowerConfirmed(vcnId, commandId, powerKw, cmd.targetKw, responseTimeSec);
            }
          } else if (!cmd.isCurtailment && !cmd.raiseReacted) {
            // Raise: fire on first measurable power increase above level at dispatch time
            if (powerKw > cmd.powerAtDispatch) {
              cmd.raiseReacted = true;
              telemetryWriter.writeDispatchRaiseReacted(vcnId, commandId, powerKw, cmd.targetKw, responseTimeSec);
            }
          }
        }
      };

      const results = await scheduler.run(clock, telemetryWriter, runId, {
        vcns: vcns,
        sampleIntervalMs: sampleIntervalMs,
        onPowerSample
      });

      metricsCollector.stop();

      // ── Summarize execution results ────────────────────────────────────────

      const successes = results.filter(r => r.success).length;
      const failures = results.filter(r => !r.success).length;

      console.log(`\n✓ Execution complete: ${successes} succeeded, ${failures} failed`);

      if (failures > 0) {
        for (const r of results.filter(r => !r.success)) {
          console.log(`  ✗ ${r.event.eventType} (vcn=${r.event.context.vcnId}): ${r.error}`);
        }
      }

      // ── Compute timing stats ───────────────────────────────────────────────

      const errorValues = results.map(r => Math.abs(r.errorMs));
      const maxErrorMs = errorValues.length > 0 ? Math.max(...errorValues) : 0;
      const avgErrorMs = errorValues.length > 0
        ? errorValues.reduce((a, b) => a + b, 0) / errorValues.length
        : 0;

      console.log(`  Timing: avg_error=${avgErrorMs.toFixed(2)}ms, max_error=${maxErrorMs.toFixed(2)}ms`);

      // ── Write run completion telemetry ─────────────────────────────────────

      const runEndTime = new Date().toISOString();
      const runStatus = failures === 0 ? 'completed' : 'completed_with_errors';
      telemetryWriter.writeRunCompleted(runId, runStatus, telemetryWriter.getEventCount(), runEndTime);

      // ── Runtime metrics summary ────────────────────────────────────────────

      const runtimeMetricsSummary = metricsCollector.getSummary();

      console.log(`\n─ Runtime Metrics ─`);
      console.log(`  CPU: avg=${runtimeMetricsSummary.cpu_pct.avg.toFixed(1)}%, max=${runtimeMetricsSummary.cpu_pct.max.toFixed(1)}%`);
      console.log(`  RSS: avg=${runtimeMetricsSummary.rss_mb.avg.toFixed(1)}MB, max=${runtimeMetricsSummary.rss_mb.max.toFixed(1)}MB`);
      console.log(`  Event loop lag: avg=${runtimeMetricsSummary.event_loop_lag_ms.avg.toFixed(2)}ms, p95=${runtimeMetricsSummary.event_loop_lag_ms.p95.toFixed(2)}ms`);

      // ── Write runtime metrics to file ──────────────────────────────────────

      const runtimeMetricsPath = join(outDir, 'metrics', 'runtime_metrics.json');
      writeFileSync(runtimeMetricsPath, JSON.stringify({
        summary: runtimeMetricsSummary,
        raw_samples: metricsCollector.getRawSamples()
      }, null, 2));

      // ── Write run manifest ─────────────────────────────────────────────────

      const manifest = createRunManifest({
        runId: runId,
        scenarioPath: scenarioPath,
        scenarioName: resolvedScenario.name,
        scenarioConfig: resolvedScenario,
        adapterConfig: adapterConfig,
        timeConfig: { mode: 'real_time', speed: 1 },
        seed: seed,
        startTime: runStartTime,
        endTime: runEndTime,
        status: runStatus,
        vcnCount: vcnCount,
        eventCount: telemetryWriter.getEventCount()
      });

      // Attach runtime metrics summary to the manifest
      manifest.runtime_metrics = runtimeMetricsSummary;

      const manifestPath = join(outDir, 'run_manifest.json');
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      console.log(`\n✓ Run manifest: ${manifestPath}`);

      // ── Compute TypeScript scorecard ───────────────────────────────────────

      try {
        // VCN-level counts, derived exactly as server/bridge.ts:634-639 does.
        // Without these, platform_health cannot produce vcn_success_rate /
        // vcns_failed / vcns_total, so a CLI-scored run silently omitted three
        // keys a bridge-scored run of the same scenario reports (F022).
        // results[] is per-dispatch-event, not per-VCN: a VCN counts as failed
        // if ANY of its dispatched events errored.
        const vcnFailedIds = new Set(
          results
            .filter(r => !r.success && r.event?.context?.vcnId)
            .map(r => r.event.context.vcnId)
        );
        const scorecard = await computeScorecard(runId, outDir, resolvedScenario, {
          ...runtimeMetricsSummary,
          vcnSuccessCount: vcnCount - vcnFailedIds.size,
          vcnTotalCount: vcnCount,
        });
        const scorecardPath = join(outDir, 'metrics', 'scorecard.json');
        writeFileSync(scorecardPath, JSON.stringify(scorecard, null, 2));
        console.log(`✓ Scorecard: ${scorecardPath} (overall=${scorecard.overall})`);
      } catch (err) {
        // Scoring is best-effort — don't fail the run if scorer throws
        console.warn(`Warning: Scorecard computation failed: ${err.message}`);
      }

      // ── Build audit pack ───────────────────────────────────────────────────

      console.log('\n─ Building audit pack ─');

      const auditBuilder = new AuditPackBuilder(outDir);
      await auditBuilder.build(manifest);
      console.log(`✓ Audit pack directory: ${join(outDir, 'audit_pack')}`);

      if (createZip) {
        const zipPath = await auditBuilder.createZip();
        console.log(`✓ Audit pack zip: ${zipPath}`);
      } else {
        console.log('  (zip creation skipped via --no-zip)');
      }

      // ── Done ───────────────────────────────────────────────────────────────

      // ── Cleanup adapter (close WebSocket connections) ───────────────────
      if (typeof adapter.cleanup === 'function') {
        await adapter.cleanup();
      }

      console.log('\n┌─────────────────────────────────────────────────┐');
      console.log('│  Run Complete                                    │');
      console.log('└─────────────────────────────────────────────────┘');
      console.log(`  Run ID:     ${runId}`);
      console.log(`  Output:     ${outDir}`);
      console.log(`  Events:     ${telemetryWriter.getEventCount()}`);
      console.log(`  Status:     ${runStatus}`);
      console.log('');

      process.exit(failures > 0 ? 1 : 0);

    } catch (err) {
      console.error(`\nFatal error: ${err.message}`);
      if (err.stack) {
        console.error(err.stack);
      }
      process.exit(1);
    }
  });

// ─── score ────────────────────────────────────────────────────────────────────

program
  .command('score')
  .description('Run TypeScript metrics scoring on a completed run')
  .requiredOption('--run <path>', 'Path to run directory')
  .option('--quiet', 'Suppress verbose output')
  .action(async (opts) => {
    try {
      const runDir = resolve(opts.run);

      if (!existsSync(runDir)) {
        console.error(`Error: Run directory not found: ${runDir}`);
        process.exit(1);
      }

      // Load resolved scenario for category modules (optional — scoring still works without it)
      let scenario = {};
      const resolvedScenarioPath = join(runDir, 'resolved_scenario.json');
      if (existsSync(resolvedScenarioPath)) {
        scenario = JSON.parse(readFileSync(resolvedScenarioPath, 'utf-8'));
      }

      const runId = basename(runDir);
      if (!opts.quiet) {
        console.log(`Scoring run: ${runId}`);
      }

      const scorecard = await computeScorecard(runId, runDir, scenario);
      const scorecardPath = join(runDir, 'metrics', 'scorecard.json');
      writeFileSync(scorecardPath, JSON.stringify(scorecard, null, 2));

      if (!opts.quiet) {
        console.log(`\n─ Scorecard ─`);
        console.log(`  Overall:    ${scorecard.overall}`);
        console.log(`  Status:     ${scorecard.overall_status}`);
        const { pass, fail, warn } = scorecard.summary;
        console.log(`  Categories: ${pass} PASS, ${fail} FAIL, ${warn} WARN`);
        if (scorecard.critical_failures.length > 0) {
          console.log(`  Failures:   ${scorecard.critical_failures.join(', ')}`);
        }
        console.log(`\n✓ Scorecard written: ${scorecardPath}`);
      }

      process.exit(scorecard.overall === 'FAIL' ? 1 : 0);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  });

// ─── scale-test ───────────────────────────────────────────────────────────────

program
  .command('scale-test')
  .description('Run a scale load test and report timing/resource metrics')
  .requiredOption('--csms <url>', 'CSMS WebSocket URL (e.g. ws://localhost:9000 for mock)')
  .option('--vcns <number>', 'Number of VCNs to simulate', '1000')
  .option('--duration <seconds>', 'Test duration in seconds', '60')
  .option('--meter-interval <seconds>', 'MeterValues interval in seconds', '10')
  .option('--concurrency <number>', 'Max parallel OCPP handshakes (1=sequential for low-throughput CSMS backends, 50+ for mock CSMS)', '1')
  .option('--skip-scp-wait', 'Skip waiting for SetChargingProfile after StartTransaction (for CSMS that does not send SCP)')
  .action(async (opts) => {
    try {
      const { runScaleTest } = await import('./scale-test.ts');
      await runScaleTest({
        csms: opts.csms,
        vcns: parseInt(opts.vcns, 10),
        duration: parseInt(opts.duration, 10),
        meterInterval: parseInt(opts.meterInterval, 10),
        concurrency: parseInt(opts.concurrency, 10),
        skipScpWait: !!opts.skipScpWait,
      });
    } catch (err) {
      console.error(`\nFatal error: ${err.message}`);
      if (err.stack) {
        console.error(err.stack);
      }
      process.exit(1);
    }
  });

// ─── audit ────────────────────────────────────────────────────────────────────

program
  .command('audit')
  .description('Export per-control-action audit records from a completed run')
  .requiredOption('--run <run-id-or-path>', 'Run ID (e.g. b844062f-c37f-4933-b513-a03833eafa91) or direct path to events.jsonl')
  .option('--actions <list>', 'Comma-separated OCPP action names or "all" (default: control-action set)')
  .option('--window-seconds <n>', 'Forward-window duration in seconds (default: 30)', '30')
  .option('--out <dir>', 'Override output directory (default: runs/<run-id>/audit/)')
  .option('--allow-incomplete', 'Proceed even if runtime.run_completed event is missing')
  .action(async (opts) => {
    try {
      const windowSec = parseInt(opts.windowSeconds, 10);
      if (Number.isNaN(windowSec) || windowSec <= 0) {
        console.error(`\nError: --window-seconds must be a positive integer, got: ${opts.windowSeconds}`);
        process.exit(1);
      }
      const { exportAuditRecords } = await import('./audit_exporter.ts');
      const result = await exportAuditRecords({
        run: opts.run,
        actions: opts.actions,
        windowSeconds: windowSec,
        out: opts.out,
        allowIncomplete: !!opts.allowIncomplete,
      });
      console.log(`\n✓ CSV:  ${result.csvPath}`);
      console.log(`✓ JSON: ${result.jsonPath}`);
      console.log(`  Records: ${result.recordCount} (${result.orphanCount} orphaned)`);
      if (result.malformedLineCount > 0) {
        console.warn(`  Warning: ${result.malformedLineCount} malformed JSONL lines skipped`);
      }
    } catch (err) {
      console.error(`\nError: ${err.message}`);
      if (err.stack) {
        console.error(err.stack);
      }
      process.exit(1);
    }
  });

// ─── Parse and run ────────────────────────────────────────────────────────────

program.parseAsync(process.argv);
