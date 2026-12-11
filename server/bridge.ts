// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Simulation Bridge
 *
 * Wraps the CLI execution pipeline into a re-entrant module suitable for HTTP
 * triggering. Unlike the CLI, this module:
 *   - Never calls process.exit() — errors become DB state transitions
 *   - Is silent (no console.log banners)
 *   - Uses a synchronous single-run guard before any await
 *   - Supports cancellation via cancelRequested flag
 */

import { join, resolve } from "path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { randomUUID } from "crypto";
import YAML from "yaml";
import { computeScorecard } from "../metrics/score.js";
import { buildChartData, buildPerVcnChartData } from "./chartAggregator.js";
import { writeFleetCache, writePerVcnCache, PERVCN_CACHE_MAX_VCNS } from "./chartCache.js";
import { storage } from "./storage.js";
import type { CreateRunRequest, EvModelConfig } from "@shared/schema";
import * as broadcaster from "./broadcaster.js";
import * as runGuard from "./runGuard.js";
 
/* eslint-disable @typescript-eslint/no-explicit-any */
// @ts-expect-error — JS module without type declarations
import { loadScenario, resolveScenario } from "../scenario/loader.js";
// @ts-expect-error — JS module without type declarations
import { validateScenario } from "../scenario/validator.js";
// @ts-expect-error — JS module without type declarations
import { createClock } from "../vcn_runtime/clock.js";
// @ts-expect-error — JS module without type declarations
import { DeterministicScheduler } from "../vcn_runtime/scheduler.js";
// @ts-expect-error — JS module without type declarations
import { createVcnCohort } from "../vcn_runtime/vcn.js";
import { createAdapter, getAdapterConfigFromScenario, resolveChargeBoxIdentities } from "../adapters/index.ts";
import type { Adapter } from "../adapters/index.ts";
// @ts-expect-error — JS module without type declarations
import { TelemetryWriter } from "../telemetry/writer.js";
// @ts-expect-error — JS module without type declarations
import { createRunManifest } from "../core/contracts/run_manifest.js";
import { EV_MODELS } from "../vcn_runtime/ev_models.js";
// @ts-expect-error — JS module without type declarations
import { RuntimeMetricsCollector } from "../vcn_runtime/runtime_metrics.js";
import { isValidNominalVoltage, nominalVoltageList } from "../shared/voltage.js";
import { APP_VERSION } from "./appVersion.js";
import { stripUrlCredentials, isEc2CsmsUrl } from "./urlSanitize.js";

// A curtailment is "confirmed" once power settles at or below (target + this
// margin). Observed physics quantization/dead-band/noise on real EV model
// params is on the order of 0.07-0.12 kW at 240 V; 0.1 kW covers that with
// a little room without masking a real failure to curtail.
const CURTAILMENT_CONFIRM_TOLERANCE_KW = 0.1;

// ---- EV Model resolution ----

/**
 * Resolve evModelConfig into per-VCN EvModelParams objects.
 *
 * Builds a Map<vcnId, params> keyed by VCN ID string (e.g. "vcn_0"). Each entry
 * contains the physics parameters for the assigned EV model — following the same
 * pattern as scenario/generator.js expandEvChargeProfile (lines 297-318).
 *
 * @param evModelConfig - Optional evModelConfig from CreateRunRequest
 * @param vcnIds        - Array of VCN IDs in index order (vcnIds[i] = id of VCN index i)
 * @returns Map of vcnId -> EvModelParams object, empty if no evModelConfig
 */
export function resolveEvModelParams(
  evModelConfig: EvModelConfig | undefined,
  vcnIds: string[],
  nominalVoltageV: number = 240,
): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!evModelConfig) return result;

  const cfg = evModelConfig;

  for (let i = 0; i < vcnIds.length; i++) {
    const modelName = cfg.overrides?.[String(i)] ?? cfg.default;
    const model = (EV_MODELS as Record<string, any>)[modelName];
    if (!model) continue;

    // Handle ramp_rate_a_per_s as {up, down} object or scalar — same as generator.js
    const rampRates = model.ramp_rate_a_per_s;
    const rampUpAPerS = typeof rampRates === "object" && rampRates !== null ? rampRates.up : rampRates;
    const rampDownAPerS = typeof rampRates === "object" && rampRates !== null ? rampRates.down : rampRates;

    // Handle response_latency_s as {up, down} object or scalar
    const latency = model.response_latency_s;
    const latencyValue = typeof latency === "object" && latency !== null ? latency : (latency || 0);

    result.set(vcnIds[i], {
      model_name: modelName,
      capacity_kwh: model.capacity_kwh,
      max_charge_a: model.max_charge_a,
      voltage_v: nominalVoltageV,
      min_current_a: 6,         // MIN_CURRENT_A_REAL from ev_models.js
      ramp_rate_up_a_per_s: rampUpAPerS || 10,
      ramp_rate_down_a_per_s: rampDownAPerS || 10,
      response_latency_s: latencyValue,
      offset_table: model.offset_table || [],
      resolution: model.resolution || {},
    });
  }

  return result;
}

// ---- Helper functions (duplicated from tools/vcn-bench.js — that file has zero exports) ----

/**
 * Select VCNs matching a target selector from the scenario timeline.
 *
 * @param vcns   Full VCN cohort array
 * @param target One of: 'all', 'vcn_<N>', or 'cohort:<name>'
 * @returns Matching VCN subset
 */
function getTargetVcns(vcns: any[], target: string): any[] {
  if (!target || target === "all") {
    return vcns;
  }

  if (target.startsWith("vcn_")) {
    const index = parseInt(target.replace("vcn_", ""), 10);
    if (index >= 0 && index < vcns.length) {
      return [vcns[index]];
    }
    console.warn(`Warning: target '${target}' out of range, applying to all VCNs`);
    return vcns;
  }

  if (target.startsWith("cohort:")) {
    const cohortName = target.replace("cohort:", "");
    const filtered = vcns.filter(
      (vcn) => vcn.config && vcn.config.cohort === cohortName,
    );
    if (filtered.length > 0) {
      return filtered;
    }
    console.warn(
      `Warning: no VCNs matched cohort '${cohortName}', applying to all VCNs`,
    );
    return vcns;
  }

  console.warn(
    `Warning: unknown target selector '${target}', applying to all VCNs`,
  );
  return vcns;
}

/**
 * Create an async action handler that invokes vcn.executeAction().
 *
 * @param action Canonical or legacy action name
 * @param params Parameters to pass through
 * @returns Async handler accepting { vcn, params }
 */
function createActionHandler(action: string, params: object) {
  return async ({ vcn, params: ctxParams }: { vcn: any; params: any }) => {
    const mergedParams = { ...params, ...ctxParams };
    return vcn.executeAction(action, mergedParams);
  };
}

// ---- startRun ----

/**
 * Start a simulation run asynchronously.
 *
 * CRITICAL: The activeRunId guard MUST be set BEFORE any await to prevent
 * race conditions. This is the single-run invariant.
 */
/**
 * Bridge accepts two scenario sources: a filesystem name (legacy /configure flow)
 * or inline YAML content (DB-backed scenarios from the builder). Exactly one
 * must be set — the route layer is responsible for that invariant.
 */
/**
 * F138: outcome of the site-limit schedule push to the Opti-VGI sidecar, recorded verbatim
 * into `run_manifest.json` so downstream evidence can distinguish a cap that was actually
 * dispatched from one that was only requested.
 *
 *  - `applied`       — sidecar returned 2xx; Opti-VGI has the schedule.
 *  - `failed`        — a schedule was present but the push did not succeed (non-2xx, timeout,
 *                      connection refused). Opti-VGI is on its `SITE_POWER_LIMIT_KW` fallback.
 *  - `not_attempted` — the scenario carried no schedule, so nothing was pushed.
 *
 * There is deliberately no `unknown` here: the bridge always knows. `unknown` exists only on
 * the consumer side, for runs recorded before this field existed.
 */
export type SiteLimitInjection = {
  status: 'applied' | 'failed' | 'not_attempted';
  /** Number of schedule steps pushed. 0 when nothing was requested. */
  steps: number;
  sidecar_url: string;
  /** Human-readable failure reason; null on success and on `not_attempted`. */
  error: string | null;
};

/**
 * Phase 45 OPTI-02: outcome of the per-VCN config push (energy target + power ceiling) to the
 * Opti-VGI sidecar's `/vcn_config` endpoint, recorded verbatim into `run_manifest.json` with the
 * same fail-closed discipline as `SiteLimitInjection` above.
 *
 *  - `applied`       — sidecar returned 2xx; Opti-VGI has the per-VCN overlay.
 *  - `failed`        — entries existed but the push did not succeed (non-2xx, timeout,
 *                      connection refused). Opti-VGI is still on its registration-time
 *                      `CONN_XX_*` defaults.
 *  - `not_attempted` — there was genuinely nothing to push (no resolvable charge box
 *                      identities, or no VCN yielded a usable energy target).
 *
 * There is deliberately no `unknown` here: the bridge always knows. `unknown` exists only on
 * the consumer side, for runs recorded before this field existed.
 */
export type VcnConfigInjection = {
  status: 'applied' | 'failed' | 'not_attempted';
  /** Number of per-VCN entries pushed. 0 when nothing was requested. */
  vcns: number;
  sidecar_url: string;
  /** Human-readable failure reason; null on success and on `not_attempted`. */
  error: string | null;
};

/**
 * F142 — separate *absent* from *malformed* for `site_limit_schedule`.
 *
 * The old guard was a bare `Array.isArray(...)`. Anything that was not an array — a YAML mapping,
 * a string, a number — fell through to the no-schedule branch, which records
 * `site_limit_injection.status: "not_attempted"` AND fires the clearing DELETE. So a scenario
 * that asked for a cap silently got the cap *cleared*, recorded as a non-event. The author's
 * intent was inverted and the evidence said nothing had been requested.
 *
 * Returns the validated steps, or `null` when no schedule was asked for. Throws on malformed
 * input so `startRun`'s catch turns it into a failed run with a message, exactly as the
 * `nominal_voltage_v` check does.
 *
 * Deliberately permitted:
 *   - key absent / `null` → `null` (no schedule)
 *   - `[]` → `null` (an explicit "no cap"; the DELETE still runs, unchanged behaviour)
 *   - `kw: 0` → valid. Full curtailment is a real instruction, so this can never be a
 *     truthiness check.
 */
export type SiteLimitStep = { offset_s: number; kw: number };

export function validateSiteLimitSchedule(raw: unknown): SiteLimitStep[] | null {
  if (raw === undefined || raw === null) return null;

  if (!Array.isArray(raw)) {
    throw new Error(
      `Scenario has a site_limit_schedule that is not a list (got ${typeof raw}). ` +
        `Write it as a list of steps, e.g. "site_limit_schedule: [{offset_s: 0, kw: 25}]", ` +
        `or remove the key entirely if this run has no site cap. ` +
        `Refusing to run: a malformed schedule would clear the site cap instead of setting it.`,
    );
  }

  if (raw.length === 0) return null;

  const steps: SiteLimitStep[] = raw.map((step, i) => {
    const where = `site_limit_schedule[${i}]`;
    if (typeof step !== 'object' || step === null || Array.isArray(step)) {
      throw new Error(`Scenario ${where} must be an object with offset_s and kw (got ${typeof step}).`);
    }
    const { offset_s: offsetS, kw } = step as Record<string, unknown>;
    if (typeof offsetS !== 'number' || !Number.isFinite(offsetS) || offsetS < 0) {
      throw new Error(`Scenario ${where}.offset_s must be a number >= 0 (got ${JSON.stringify(offsetS)}).`);
    }
    // kw === 0 is full curtailment and is valid; only negatives and non-numbers are rejected.
    if (typeof kw !== 'number' || !Number.isFinite(kw) || kw < 0) {
      throw new Error(`Scenario ${where}.kw must be a number >= 0 — 0 means full curtailment (got ${JSON.stringify(kw)}).`);
    }
    return { offset_s: offsetS, kw };
  });

  return steps;
}

export type BridgeStartParams = CreateRunRequest & {
  /** Inline YAML content; if set, used instead of reading from disk. */
  scenarioYaml?: string;
  /** Display name used when loading inline YAML (for logs/manifest). */
  scenarioName?: string;
};

export async function startRun(
  runId: string,
  params: BridgeStartParams,
): Promise<void> {
  // SYNCHRONOUS guard — MUST be before any await
  if (!runGuard.acquire(runId)) {
    throw new Error(`Run ${runGuard.getActiveRunId()} already active`);
  }

  // Resources that must be released even when the run throws mid-way (F004, F005).
  // Each is assigned as soon as it is constructed inside the try; the `finally`
  // releases whatever exists. All three release calls are idempotent, so the
  // happy-path calls further down stay where they are.
  let pendingTelemetryWriter: TelemetryWriter | null = null;
  // F091: was `{ cleanup?: () => Promise<void> | void } | null`, a hand-written
  // shape that happened to fit because the adapter arrived as `any`. Typing it
  // as the real union is what makes the `cleanup` guard at the failure path
  // below a checked narrowing instead of an optional-call on a guess.
  let pendingAdapter: Adapter | null = null;
  let pendingMetricsCollector: RuntimeMetricsCollector | null = null;

  try {
    // 1. Update status to "running"
    await storage.updateRun(runId, { status: "running", startedAt: new Date() });

    // 2. Load + validate scenario from inline YAML or filesystem.
    let rawScenario: any;
    let scenarioPath: string;

    if (params.scenarioYaml) {
      // DB-backed scenario — parse inline YAML, no filesystem read.
      rawScenario = YAML.parse(params.scenarioYaml);
      scenarioPath = `<db:${params.scenarioName ?? "scenario"}>`;
    } else if (params.scenario) {
      const scenarioDir = join(process.cwd(), "scenario", "examples");
      const safeName = params.scenario.replace(/[/\\]/g, "");
      scenarioPath = join(scenarioDir, `${safeName}.yaml`);

      // Verify path stays within scenario directory (path traversal prevention)
      const resolvedPath = resolve(scenarioPath);
      const resolvedDir = resolve(scenarioDir);
      if (!resolvedPath.startsWith(resolvedDir + "/") && resolvedPath !== resolvedDir) {
        throw new Error(`Invalid scenario name: ${params.scenario}`);
      }
      rawScenario = loadScenario(scenarioPath);
    } else {
      throw new Error("Bridge startRun: neither `scenario` nor `scenarioYaml` provided");
    }

    const validationResult = validateScenario(rawScenario);
    if (!validationResult.valid) {
      throw new Error(
        `Scenario validation failed: ${validationResult.errors?.join(", ")}`,
      );
    }

    // 3. Configure time. Real time only since 2026-09-10 — accelerated mode was removed.
    // A `time.mode` in scenario YAML is now ignored rather than rejected, so older scenarios
    // still load; they simply run at 1x.
    const timeConfig = (rawScenario as any).time || {};
    const startTime = timeConfig.start_time || new Date().toISOString();
    const seed = params.seed ?? Math.floor(Math.random() * 1_000_000);

    const resolvedScenario = resolveScenario(rawScenario, { seed, startTime });

    // 4. Set up output directory
    const outDir = join(process.cwd(), "runs", runId);
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(outDir, "telemetry"), { recursive: true });
    mkdirSync(join(outDir, "metrics"), { recursive: true });

    // AUDIT-06 D-07: write scenario.yaml early so partial runs still capture the artifact
    if (params.scenarioYaml) {
      writeFileSync(join(outDir, "scenario.yaml"), params.scenarioYaml);
    } else if (params.scenario) {
      writeFileSync(join(outDir, "scenario.yaml"), readFileSync(scenarioPath, "utf-8"));
    }

    // 5. Set up telemetry
    const telemetryPath = join(outDir, "telemetry", "events.jsonl");
    const telemetryWriter = new TelemetryWriter(telemetryPath);
    pendingTelemetryWriter = telemetryWriter;
    telemetryWriter.init();

    // 5a. Register broadcaster OCPP message tap
    broadcaster.registerTelemetryTap(telemetryWriter);

    // Store telemetry path in DB immediately
    await storage.updateRun(runId, { telemetryPath });

    const runStartTime = new Date().toISOString();
    telemetryWriter.writeRunStarted(
      runId,
      (resolvedScenario as any).name,
      seed,
      runStartTime,
    );

    // D-01/D-07 + REVIEWS HIGH #3/#4: Push or clear site limit schedule at the Opti-VGI sidecar
    // before VCNs connect. Emits a visible warn log on failure (REVIEWS HIGH #4 — no more
    // silent skip). Calls DELETE on no-schedule runs to guarantee no stale state from a prior
    // run leaks (REVIEWS HIGH #3, SC4 protection). AbortSignal.timeout(3000) caps both calls
    // at 3s so a hung sidecar cannot block startRun indefinitely (T-31-12).
    //
    // Placement: after runStartTime assignment, before clock/VCN setup — Opti-VGI's SCM worker
    // has a SCM_START_DELAY_S=60s startup delay, so posting in the first few ms trivially
    // satisfies the "schedule before first SCM cycle" requirement (Pitfall 4, RESEARCH.md).
    //
    // F138: the outcome of this call is recorded into run_manifest.json below. Injection is a
    // deliberate silent-skip, and Opti-VGI falls back to SITE_POWER_LIMIT_KW when nothing was
    // pushed — so without this record, downstream artifacts (ai-summary.json) cannot tell a
    // dispatched cap from a merely requested one, and end up certifying compliance with a cap
    // that was never applied.
    // Phase 41 RMETA-01: three-tier site-cap resolution happens inside the
    // site-limit block below, once the validated schedule is available.
    let measuredSiteCapKw: number | null = null;
    let siteLimitInjection: SiteLimitInjection = {
      status: 'not_attempted',
      steps: 0,
      sidecar_url: process.env.OPTIVGI_SIDECAR_URL ?? 'http://localhost:5100',
      error: null,
    };
    // Phase 45 OPTI-02: declared here (not inside the `/vcn_config` block below) so it is in
    // scope both at the injection site and at the `createRunManifest({...})` call later in
    // this function.
    let vcnConfigInjection: VcnConfigInjection = {
      status: 'not_attempted',
      vcns: 0,
      sidecar_url: process.env.OPTIVGI_SIDECAR_URL ?? 'http://localhost:5100',
      error: null,
    };
    {
      // Opti-VGI is only ever deployed co-located with CitrineOS on EC2 (see
      // `docs/optivgi-sidecar.md` — CitrineOS OCPP on :8092, the sidecar on
      // :5100, same box). Gate on whether THIS run's CSMS is actually EC2 (isEc2CsmsUrl),
      // not on whether OPTIVGI_SIDECAR_URL's hostname happens to match it — the documented,
      // recommended way to reach the sidecar is an SSH tunnel (OPTIVGI_SIDECAR_URL=
      // http://localhost:5100, see .env.example), so a hostname comparison would always
      // disagree with a genuinely-EC2 CSMS URL and permanently disable the one case dispatch
      // should fire for. `cap_kw` and the rest of the analysis still come from
      // `site_limit_schedule` either way (see `computeAiSummary` in aiAnalysis.ts) — only the
      // dispatch attempt is gated. Fails CLOSED (does not attempt) when no csms_url is
      // resolvable yet, since there is nothing EC2-shaped to confirm.
      const sidecarUrlEnv = process.env.OPTIVGI_SIDECAR_URL;
      const sidecarUrl = sidecarUrlEnv ?? 'http://localhost:5100';
      const effectiveCsmsUrl =
        (typeof params.csmsUrl === 'string' && params.csmsUrl.length > 0)
          ? params.csmsUrl
          : (typeof (rawScenario as any)?.adapter?.options?.csms_url === 'string'
            ? (rawScenario as any).adapter.options.csms_url
            : null);
      const optivgiConfigured = effectiveCsmsUrl !== null && isEc2CsmsUrl(effectiveCsmsUrl);
      // ScenarioContent interface (REVIEWS MED #8) — rawScenario is typed as `any` above
      // (legacy loader pattern), so we read site_limit_schedule via property access.
      // No `as any` cast is needed on rawScenario here since it is already `any`.
      // F142: throws on a malformed schedule rather than silently treating it as "none",
      // which would clear the cap the scenario asked for. Returns null for absent / [].
      const siteLimitSchedule = validateSiteLimitSchedule(rawScenario?.site_limit_schedule);

      // Phase 41 RMETA-01: resolve the measured site cap, three tiers, each
      // decided by a presence check against null/undefined and never by
      // truthiness — a cap of zero is full curtailment and a real measured
      // value. Tier 1: minimum kw across a validated schedule (matches the
      // `cap_kw = min(steps)` convention ai-summary.json already uses). Tier
      // 2: params.siteCapKw when it is a number. Tier 3: the scenario's
      // static model.site_cap_kw, read directly off rawScenario since
      // scenarioModelBlock is not declared until later in this function.
      if (siteLimitSchedule !== null) {
        measuredSiteCapKw = Math.min(...siteLimitSchedule.map((step) => step.kw));
      } else if (typeof params.siteCapKw === 'number') {
        measuredSiteCapKw = params.siteCapKw;
      } else if (typeof (rawScenario as any)?.model?.site_cap_kw === 'number') {
        measuredSiteCapKw = (rawScenario as any).model.site_cap_kw;
      }

      // F139: the sidecar enforces a bearer token only when OPTIVGI_SIDECAR_TOKEN is set
      // on ITS side. Send it whenever we have one; an unauthenticated sidecar ignores the
      // header, so this is safe to send unconditionally and keeps the two deployments
      // (tokened and not) on the same code path.
      const sidecarToken = process.env.OPTIVGI_SIDECAR_TOKEN;
      const sidecarAuth: Record<string, string> = sidecarToken
        ? { Authorization: `Bearer ${sidecarToken}` }
        : {};

      if (siteLimitSchedule !== null && !optivgiConfigured) {
        // This run's CSMS is not EC2 — do not even attempt the network call. `cap_kw`/analysis
        // still work (derived from siteLimitSchedule above); this only prevents a guaranteed
        // 3s timeout and a misleading "failed" status on every run against a non-EC2 CSMS.
        console.log(
          `[bridge] site-limit schedule present but CSMS is not EC2 — skipping ` +
            `dispatch attempt (expected for non-Opti-VGI CSMS targets)`,
        );
        siteLimitInjection = {
          status: 'not_attempted',
          steps: siteLimitSchedule.length,
          sidecar_url: sidecarUrl,
          error: null,
        };
      } else if (siteLimitSchedule !== null) {
        siteLimitInjection = {
          status: 'failed',
          steps: siteLimitSchedule.length,
          sidecar_url: sidecarUrl,
          error: 'injection did not complete',
        };
        try {
          const res = await fetch(`${sidecarUrl}/site_limit_schedule`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...sidecarAuth },
            body: JSON.stringify({ run_start_utc: runStartTime, schedule: siteLimitSchedule }),
            signal: AbortSignal.timeout(3000),
          });
          if (!res.ok) {
            // REVIEWS HIGH #4: visible warn log — grep-able for operators / smoke-tests
            console.warn(`[bridge] site-limit schedule injection failed: HTTP ${res.status} from sidecar`);
            siteLimitInjection.error = `HTTP ${res.status} from sidecar`;
          } else {
            console.log(`[bridge] Site limit schedule pushed to sidecar (${siteLimitSchedule.length} steps)`);
            siteLimitInjection.status = 'applied';
            siteLimitInjection.error = null;
          }
        } catch (err) {
          // REVIEWS HIGH #4: catch emits a prominent warn with sidecar URL and note that
          // DR schedule was NOT applied so operators know to investigate
          console.warn(
            `[bridge] site-limit schedule injection failed: ${(err as Error).message} ` +
              `(sidecar at ${sidecarUrl}; DR schedule NOT applied — operator should investigate)`,
          );
          siteLimitInjection.error = (err as Error).message;
        }
      } else if (optivgiConfigured) {
        // REVIEWS HIGH #3: No-schedule branch — call DELETE to clear any stale schedule from
        // a prior run so no-schedule runs behave exactly like runs before this feature (SC4).
        // Only attempted when a sidecar is actually configured — no-schedule runs with no
        // Opti-VGI at all have nothing to clear.
        try {
          await fetch(`${sidecarUrl}/site_limit_schedule`, {
            method: 'DELETE',
            headers: sidecarAuth,
            signal: AbortSignal.timeout(3000),
          });
        } catch (err) {
          // Sidecar unreachable on a no-schedule run is expected for standard stacks.
          console.log(
            `[bridge] site-limit sidecar clear skipped (sidecar unreachable): ${(err as Error).message}`,
          );
        }
      }
    }

    // Phase 41 RMETA-01 Write Point 1 (D-01, first of two writes): the five
    // values that are resolvable before the adapter config is built. `seed` is
    // resolved above at `const seed = params.seed ?? ...`; `concurrency` and
    // `sampleIntervalMs` are read from params on a presence check (never
    // truthiness — a run explicitly asking for 0 would be swallowed by `||`);
    // `siteCapKw` is the three-tier resolution assigned in the site-limit
    // block above; `appVersion` is the boot-time-resolved constant. Write
    // Point 2 (below, once adapterConfig exists) adds the effective CSMS URL
    // on its own disjoint key, so neither write can clear the other's field.
    await storage.updateRun(runId, {
      seed,
      concurrency: typeof params.concurrency === "number" ? params.concurrency : null,
      sampleIntervalMs: typeof params.sampleIntervalMs === "number" ? params.sampleIntervalMs : null,
      siteCapKw: measuredSiteCapKw,
      appVersion: APP_VERSION,
    });

    // 6. Clock + scheduler
    const clock = createClock();
    clock.start(startTime);
    telemetryWriter.setClock(clock);

    const scheduler = new DeterministicScheduler(seed);
    scheduler.setBaseLogicalTime(clock.logicalNow());

    // 7. VCN cohort
    const vcnCount =
      params.vcnCount ?? (resolvedScenario as any).vcn_cohort.count;
    const vcns = createVcnCohort(
      vcnCount,
      seed,
      (resolvedScenario as any).vcn_cohort?.config || {},
    );

    // Reconcile the DB record's vcnCount with the cohort actually created.
    // routes.ts writes `reqData.vcnCount ?? 1` at creation time, before the
    // scenario has been resolved here — a caller that omits vcnCount (every
    // caller except RunFromBuilderModal, which always supplies it) would
    // otherwise leave a permanently wrong "1" on a run that actually ran the
    // scenario's own cohort size. This is the first point the real count is
    // known (D9: one source for every number).
    await storage.updateRun(runId, { vcnCount });

    // 7a. Resolve evModelConfig into per-VCN physics params
    const vcnIds = vcns.map((v: any) => v.id as string);
    // 7b. Extract nominal_voltage_v — required; fail at load time, not mid-run
    const scenarioModelBlock = (rawScenario as any).model ?? {};
    const nominalVoltageV: number = (() => {
      const v = scenarioModelBlock.nominal_voltage_v;
      if (!isValidNominalVoltage(v)) {
        // Message is generated from the shared list so a newly-accepted voltage
        // can never go undocumented to the user (F111 — 480 was missing).
        throw new Error(
          `Scenario is missing model.nominal_voltage_v — open the scenario in the builder and select a nominal site voltage (${nominalVoltageList()} Vrms)`,
        );
      }
      return v;
    })();

    const bridgeVcnEvModelParams = resolveEvModelParams(params.evModelConfig, vcnIds, nominalVoltageV);

    // Persist evModelConfig on run record if provided (for reproducibility).
    // Also embed vcnIds so the UI can map override indices to real VCN IDs.
    if (params.evModelConfig) {
      await storage.updateRun(runId, {
        evModelConfig: { ...(params.evModelConfig as Record<string, unknown>), vcnIds },
      });
    }

    // 8. Adapter

    const adapterConfig = getAdapterConfigFromScenario(resolvedScenario);
    adapterConfig.options = adapterConfig.options || {};
    // Pass nominal voltage into adapter so physics, MeterValues, and A↔kW conversions
    // all use the scenario's declared site voltage — not any hardcoded fallback.
    adapterConfig.options.voltage_v = nominalVoltageV;
    // Pass run seed to adapter so VoltageProcess generates correlated OU voltage noise.
    adapterConfig.options.run_seed = seed;
    if (params.csmsUrl) {
      // ocpp16j reads csms_url; stub adapter ignores both. Set both for safety.
      adapterConfig.options.csms_url = params.csmsUrl;
      adapterConfig.options.url = params.csmsUrl;
    }
    // Wire UI "Meter Interval" to the adapter's OCPP MeterValues interval
    if (params.sampleIntervalMs) {
      adapterConfig.options.meter_values_interval_s = params.sampleIntervalMs / 1000;
    }
    if (params.concurrency && params.concurrency > 1) {
      adapterConfig.options.concurrency = params.concurrency;
    }

    // Phase 41 RMETA-01 Write Point 2 (D-01, second of two writes): the
    // effective CSMS URL — read from adapterConfig.options.csms_url AFTER the
    // params.csmsUrl override above has been applied, never params.csmsUrl
    // itself, since that is only the requested value and may not be what the
    // adapter is actually given. Placed before `createAdapter` so a
    // constructor throw still leaves the URL recorded (RMETA-03). Credentials
    // are stripped before the value can ever reach durable storage (D-05); a
    // scenario with no adapter block, or an unparseable URL, writes NULL
    // rather than an empty string or throwing.
    const effectiveCsmsUrl =
      typeof adapterConfig.options.csms_url === "string" && adapterConfig.options.csms_url.length > 0
        ? stripUrlCredentials(adapterConfig.options.csms_url)
        : null;
    await storage.updateRun(runId, { csmsUrl: effectiveCsmsUrl });

    // F091: no `as any`. `createAdapter` returns `StubAdapter | Ocpp16jAdapter`,
    // so the calls below are type-checked and the guards below actually narrow.
    const adapter = createAdapter(adapterConfig.type, adapterConfig.options || {});
    pendingAdapter = adapter;
    adapter.setTelemetryWriter(telemetryWriter);
    adapter.setRunId(runId);
    adapter.setClock(clock);
    // Wire CSMS-initiated commands into pendingCommands so onPowerSample can emit
    // dispatch.power_confirmed when the VCN's power confirms the setpoint.
    // `in`, not `typeof` — StubAdapter has no such property, so only `in`
    // narrows the union (see the `Adapter` doc comment in adapters/index.ts).
    if ('setOnCommandRegistered' in adapter) {
      adapter.setOnCommandRegistered((commandId: string, vcnId: string, targetKw: number, powerAtDispatch: number, sentLogicalSec: number, isCurtailment: boolean) => {
        // Expire any older unconfirmed commands for this VCN — a new SCP supersedes them
        // and they should not be confirmed retroactively (same logic as scheduler-dispatched path).
        for (const [oldId, old] of pendingCommands.entries()) {
          if (old.vcnId === vcnId && !old.confirmed && !old.raiseReacted) {
            pendingCommands.delete(oldId);
          }
        }
        pendingCommands.set(commandId, { vcnId, targetKw, powerAtDispatch, sentLogicalSec, confirmed: false, isCurtailment, raiseReacted: false });
      });
    }

    // 9. Wire VCNs
    for (const vcn of vcns) {
      vcn.setAdapter(adapter);
      vcn.setTelemetryWriter(telemetryWriter);
      vcn.setRunId(runId);
    }

    // 9a-vcn-config. Phase 45 OPTI-02: push each VCN's pre-computed energy target and power
    // ceiling to the Opti-VGI sidecar's /vcn_config endpoint, keyed by the OCPP charge-box
    // identity STRING — never by array index or EV.station_id (the vendor's internal 0-based
    // int index; see 45-RESEARCH.md Architecture Pattern 2). Must run after createAdapter()
    // and the VCN-wiring loop above, because the join key is only obtainable from the
    // adapter. Fail-open: any sidecar failure leaves Opti-VGI on its registration-time
    // CONN_XX_* defaults (D-03 fallback discipline) — the run always proceeds. The outcome is
    // recorded fail-closed into vcnConfigInjection below, mirroring F138's site_limit_injection
    // discipline exactly: status starts at `failed` once there is something to push and only
    // flips to `applied` on a confirmed 2xx.
    //
    // The energy value is READ from the scenario's own control.session.start event, never
    // recomputed: the generator already applies the correct efficiency divisor (see
    // vcn_runtime/ev_models.js), so an independently-written formula here would silently
    // disagree with what the VCN physics simulator is targeting.
    //
    // The sidecar locals here are deliberately re-derived rather than reused from the
    // site-limit block above (lines ~382-413): those are block-scoped to that `{ ... }` and
    // are out of scope at this point in the function. `effectiveCsmsUrl` (the sanitized,
    // fully-resolved CSMS URL set at Write Point 2 above) IS in scope here, so the EC2 gate
    // reuses it directly rather than re-deriving it a second way.
    {
      const vcnSidecarUrl = process.env.OPTIVGI_SIDECAR_URL ?? 'http://localhost:5100';
      const vcnSidecarToken = process.env.OPTIVGI_SIDECAR_TOKEN;
      const vcnSidecarAuth: Record<string, string> = vcnSidecarToken
        ? { Authorization: `Bearer ${vcnSidecarToken}` }
        : {};
      // Same gate as the site-limit block above: Opti-VGI is only ever on EC2, and dispatch
      // must not even be attempted against a non-EC2 CSMS — see isEc2CsmsUrl's doc comment
      // in urlSanitize.ts for why this checks the CSMS URL's own shape rather than comparing
      // hostnames against OPTIVGI_SIDECAR_URL.
      const isEc2Target = effectiveCsmsUrl !== null && isEc2CsmsUrl(effectiveCsmsUrl);

      const identities = resolveChargeBoxIdentities(adapter, vcns);
      const vcnConfigEntries: Array<{
        station_id: string;
        connector_id: number;
        energy_needed_kwh: number;
        max_power_kw?: number;
      }> = [];

      if (identities === null) {
        console.log('[bridge] No charge box identities resolvable (stub adapter) — skipping /vcn_config push');
      } else {
        const identityByVcnId = new Map<string, string>();
        for (const identity of identities) {
          identityByVcnId.set(identity.vcn_id, identity.charge_box_identity);
        }

        // Scan the resolved timeline for each VCN's control.session.start event, reading its
        // pre-computed target_energy_kwh and capturing its own ev_model_params as the
        // power-ceiling fallback source when the UI supplied no override (see the precedence
        // note below). The two captures are independent — a VCN can have one without the
        // other.
        const energyByVcnId = new Map<string, number>();
        const timelineEvModelParamsByVcnId = new Map<string, Record<string, unknown>>();
        for (const timelineEvent of (resolvedScenario as any).timeline) {
          if (timelineEvent.action !== 'control.session.start' && timelineEvent.action !== 'session.start') {
            continue;
          }
          const targetEnergyKwh = timelineEvent.params?.target_energy_kwh;
          const eventEvModelParams = timelineEvent.params?.ev_model_params;
          for (const vcn of getTargetVcns(vcns, timelineEvent.target)) {
            if (typeof targetEnergyKwh === 'number' && Number.isFinite(targetEnergyKwh)) {
              energyByVcnId.set(vcn.id as string, targetEnergyKwh);
            }
            if (eventEvModelParams && typeof eventEvModelParams === 'object') {
              timelineEvModelParamsByVcnId.set(vcn.id as string, eventEvModelParams as Record<string, unknown>);
            }
          }
        }

        // Power-ceiling precedence mirrors the timeline dispatch loop further below (the one
        // that decides what the VCN physics simulator actually targets): a UI-supplied
        // evModelConfig override wins, else the timeline event's own ev_model_params. Known
        // limitation: when an override is in play, max_power_kw follows the override while
        // energy_needed_kwh still comes from the timeline's generator-computed value, which
        // was computed against the scenario's ORIGINAL model. Recomputing the energy target
        // for an overridden model is out of scope for this phase.
        const resolveMaxPowerKw = (vcnId: string): number | undefined => {
          const modelParams = bridgeVcnEvModelParams.get(vcnId) ?? timelineEvModelParamsByVcnId.get(vcnId);
          const maxChargeA = modelParams?.max_charge_a;
          const voltageV = modelParams?.voltage_v;
          if (typeof maxChargeA !== 'number' || !Number.isFinite(maxChargeA)) return undefined;
          if (typeof voltageV !== 'number' || !Number.isFinite(voltageV)) return undefined;
          return Math.round(((maxChargeA * voltageV) / 1000) * 1000) / 1000;
        };

        // Assumption A2 fallback: a VCN missing either half (identity or energy target) is
        // skipped with a named warning — never crash, never forward `undefined` to the
        // sidecar, and let the registration-time default stand for that VCN. A VCN missing
        // ONLY a resolvable power ceiling still gets its entry — max_power_kw is simply
        // omitted and the sidecar treats an absent field as "no override" for that field
        // alone, leaving the registration-time CONN_XX_MAX_POWER_KW default in place.
        let skippedVcnCount = 0;
        for (const vcn of vcns) {
          const vcnId = vcn.id as string;
          const stationId = identityByVcnId.get(vcnId);
          const energyNeededKwh = energyByVcnId.get(vcnId);
          if (stationId === undefined && energyNeededKwh === undefined) {
            continue;
          }
          if (stationId === undefined) {
            console.warn(`[bridge] vcn_config: ${vcnId} has a target_energy_kwh but no resolvable charge box identity — skipping`);
            skippedVcnCount++;
            continue;
          }
          if (energyNeededKwh === undefined) {
            console.warn(`[bridge] vcn_config: ${vcnId} has a charge box identity but no target_energy_kwh in its control.session.start event — skipping`);
            skippedVcnCount++;
            continue;
          }
          const entry: { station_id: string; connector_id: number; energy_needed_kwh: number; max_power_kw?: number } = {
            station_id: stationId,
            connector_id: 1,
            energy_needed_kwh: energyNeededKwh,
          };
          const maxPowerKw = resolveMaxPowerKw(vcnId);
          if (maxPowerKw !== undefined) {
            entry.max_power_kw = maxPowerKw;
          }
          vcnConfigEntries.push(entry);
        }
        if (skippedVcnCount > 0) {
          // REVIEWS-style loud warning: an all-skipped run is exactly the silent-failure mode
          // Phase 20 hit (994/1000 VCNs uncurtailed) and must be grep-able in the log.
          console.warn(`[bridge] vcn_config: ${skippedVcnCount}/${vcns.length} VCNs skipped — Opti-VGI will use registration-time defaults for those stations`);
        }
      }

      if (vcnConfigEntries.length > 0 && !isEc2Target) {
        // This run's CSMS is not EC2 — do not even attempt the network call. Mirrors the
        // site_limit_schedule gate above: prevents a guaranteed 3s timeout and a misleading
        // "failed" status on every run against a non-Opti-VGI CSMS.
        console.log(
          `[bridge] vcn_config entries present but CSMS is not EC2 — skipping dispatch ` +
            `attempt (expected for non-Opti-VGI CSMS targets)`,
        );
        vcnConfigInjection = {
          status: 'not_attempted',
          vcns: vcnConfigEntries.length,
          sidecar_url: vcnSidecarUrl,
          error: null,
        };
      } else if (vcnConfigEntries.length > 0) {
        vcnConfigInjection = {
          status: 'failed',
          vcns: vcnConfigEntries.length,
          sidecar_url: vcnSidecarUrl,
          error: 'injection did not complete',
        };
        try {
          const res = await fetch(`${vcnSidecarUrl}/vcn_config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...vcnSidecarAuth },
            body: JSON.stringify({ run_id: runId, vcns: vcnConfigEntries }),
            signal: AbortSignal.timeout(3000),
          });
          if (!res.ok) {
            console.warn(`[bridge] vcn_config injection failed: HTTP ${res.status} from sidecar`);
            vcnConfigInjection.error = `HTTP ${res.status} from sidecar`;
          } else {
            console.log(`[bridge] VCN config pushed to sidecar (${vcnConfigEntries.length} entries)`);
            vcnConfigInjection.status = 'applied';
            vcnConfigInjection.error = null;
          }
        } catch (err) {
          console.warn(
            `[bridge] vcn_config injection failed: ${(err as Error).message} (sidecar at ${vcnSidecarUrl})`,
          );
          vcnConfigInjection.error = (err as Error).message;
        }
      } else if (isEc2Target) {
        // Stale-state clear: a run with nothing to push must not let a previous run's
        // per-VCN overlay silently keep applying — that would contaminate an OPTI-03
        // baseline run with the wired run's values. Only attempted when the CSMS is actually
        // EC2 — a non-EC2 run has nothing to clear. ECONNREFUSED / timeout is still expected
        // on an EC2 stack with no sidecar reachable — log at info level only. (The DELETE
        // /vcn_config route itself is added by plan 45-03; a 404/405 from a sidecar that
        // predates it is likewise just logged, not treated as an error.) vcnConfigInjection
        // stays at its `not_attempted` default on this path.
        try {
          await fetch(`${vcnSidecarUrl}/vcn_config`, {
            method: 'DELETE',
            headers: vcnSidecarAuth,
            signal: AbortSignal.timeout(3000),
          });
        } catch (err) {
          console.log(
            `[bridge] vcn_config sidecar clear skipped (sidecar unreachable): ${(err as Error).message}`,
          );
        }
      }
    }

    // 9a. Start broadcasting fleet state
    broadcaster.startBroadcasting(vcns, runId);
    broadcaster.notifyRunStarted(
      runId,
      (resolvedScenario as any).name,
      vcnCount,
    );

    // 10. Schedule timeline events
    const baseLogicalTime = clock.logicalNow();
    let sequenceNumber = 0;

    // pendingCommands tracks dispatch.command_sent events for onPowerSample matching
    const pendingCommands = new Map<string, { vcnId: string; targetKw: number; powerAtDispatch: number; sentLogicalSec: number; confirmed: boolean; isCurtailment: boolean; raiseReacted: boolean }>();

    /**
     * Emit a fleet.availability_snapshot event at dispatch time.
     * Called from session.start and session.setpoint handlers — NOT from a scheduled
     * timeline event. This ensures snapshots reflect actual fleet state at dispatch.
     */
    function emitFleetAvailabilitySnapshot(
      triggerEvent: string,
      _logicalSec: number
    ): void {
      let activeCount = 0;
      for (const v of vcns) {
        const state = v.getState();
        if (state === 'active' || state === 'finishing') {
          activeCount++;
        }
      }
      if (activeCount === 0) return; // no sessions established yet — skip noise snapshot
      const availRate = vcns.length > 0 ? activeCount / vcns.length : 0;
      telemetryWriter.writeFleetAvailabilitySnapshot(
        vcns.length,
        activeCount,
        availRate,
        triggerEvent,
      );
    }

    for (const timelineEvent of (resolvedScenario as any).timeline) {
      const targetVcns = getTargetVcns(vcns, timelineEvent.target);
      for (const vcn of targetVcns) {
        // For session.start events, inject per-VCN ev_model_params if available.
        // Clone params per-VCN to avoid sharing mutable params across VCNs.
        let eventParams = timelineEvent.params;
        if (
          (timelineEvent.action === 'control.session.start' || timelineEvent.action === 'session.start') &&
          bridgeVcnEvModelParams.size > 0
        ) {
          const vcnModelParams = bridgeVcnEvModelParams.get(vcn.id);
          if (vcnModelParams) {
            eventParams = { ...(timelineEvent.params || {}), ev_model_params: vcnModelParams };
          }
        }

        let handler = createActionHandler(
          timelineEvent.action,
          eventParams,
        );

        // Wrap setpoint actions to emit dispatch.command_sent telemetry and
        // fleet.availability_snapshot (emitted at dispatch time, not scheduled)
        if (timelineEvent.action === 'control.setpoint' || timelineEvent.action === 'session.setpoint') {
          const originalHandler = handler;
          const capturedVcnId = vcn.id;
          const capturedParams = timelineEvent.params;
          const capturedEventWindowId = (timelineEvent as any).event_window_id;
          handler = async (context: { vcn: any; params: any }) => {
            const targetKw = capturedParams?.setpoint_kw || capturedParams?.target_kw || 0;
            const commandId = randomUUID();
            const sentLogicalSec = clock.logicalNow() / 1000;
            const powerAtDispatch = context.vcn?.currentPowerKw ?? 0;
            const isCurtailment = targetKw < powerAtDispatch;
            // Expire any older unconfirmed commands for this VCN — a new command
            // supersedes them and they should not be confirmed retroactively.
            for (const [oldId, old] of pendingCommands.entries()) {
              if (old.vcnId === capturedVcnId && !old.confirmed && !old.raiseReacted) {
                pendingCommands.delete(oldId);
              }
            }
            pendingCommands.set(commandId, {
              vcnId: capturedVcnId,
              targetKw,
              powerAtDispatch,
              sentLogicalSec,
              confirmed: false,
              isCurtailment,
              raiseReacted: false,
            });
            // Include event_window_id if present on the timeline event
            telemetryWriter.writeDispatchCommandSent(capturedVcnId, commandId, 'setpoint', targetKw, isCurtailment);
            // Emit fleet availability snapshot at dispatch time (CONTEXT decision: not from scheduler)
            emitFleetAvailabilitySnapshot('session.setpoint', sentLogicalSec);
            const result = await originalHandler(context);
            // Suppress unused-variable warning for capturedEventWindowId — used in future metric grouping
            void capturedEventWindowId;
            return result;
          };
        }

        // Wrap session.start actions to emit fleet.availability_snapshot at dispatch time
        if (timelineEvent.action === 'control.session.start' || timelineEvent.action === 'session.start') {
          const originalHandler = handler;
          handler = async (context: { vcn: any; params: any }) => {
            const result = await originalHandler(context);
            const logicalSec = clock.logicalNow() / 1000;
            emitFleetAvailabilitySnapshot('session.start', logicalSec);
            return result;
          };
        }

        scheduler.schedule(timelineEvent.offset_ms, timelineEvent.action, handler, {
          vcnId: vcn.id,
          vcn,
          params: eventParams,
        });
        telemetryWriter.writeScheduled(
          baseLogicalTime + timelineEvent.offset_ms,
          sequenceNumber,
          timelineEvent.action,
          {
            runId,
            vcnId: vcn.id,
            timestamps: clock.getTimestamps(),
          },
        );
        sequenceNumber++;

        // Fleet builder session blocks carry session_duration_ms so the runtime
        // knows when to stop. Schedule the stop as a proper scheduler event so
        // the queue stays live until sessions actually end — without this the
        // scheduler drains (all starts are at offset_ms=0) and declares the run
        // complete in ~9s while sessions keep running via setTimeout.
        const sessionDurationMs = (eventParams as any)?.session_duration_ms;
        if (
          (timelineEvent.action === 'control.session.start' || timelineEvent.action === 'session.start') &&
          sessionDurationMs > 0
        ) {
          const stopOffsetMs = timelineEvent.offset_ms + sessionDurationMs;
          const stopHandler = createActionHandler('control.session.stop', {});
          scheduler.schedule(stopOffsetMs, 'control.session.stop', stopHandler, {
            vcnId: vcn.id,
            vcn,
            params: {},
          });
          telemetryWriter.writeScheduled(
            baseLogicalTime + stopOffsetMs,
            sequenceNumber,
            'control.session.stop',
            {
              runId,
              vcnId: vcn.id,
              timestamps: clock.getTimestamps(),
            },
          );
          sequenceNumber++;
        }

        // control.envelope's duration_ms previously had no runtime effect — nothing
        // cleared VCN.currentEnvelope when it elapsed, so a scenario-set cap (e.g. a
        // demand-response window) could stay latched past its window. Mirrors the
        // session_duration_ms -> control.session.stop pattern above.
        const envelopeDurationMs = (eventParams as any)?.duration_ms;
        if (timelineEvent.action === 'control.envelope' && envelopeDurationMs > 0) {
          const clearOffsetMs = timelineEvent.offset_ms + envelopeDurationMs;
          const clearHandler = createActionHandler('control.envelope', { clear: true });
          scheduler.schedule(clearOffsetMs, 'control.envelope', clearHandler, {
            vcnId: vcn.id,
            vcn,
            params: {},
          });
          telemetryWriter.writeScheduled(
            baseLogicalTime + clearOffsetMs,
            sequenceNumber,
            'control.envelope',
            {
              runId,
              vcnId: vcn.id,
              timestamps: clock.getTimestamps(),
            },
          );
          sequenceNumber++;
        }
      }

      // fleet.availability_snapshot is now emitted directly from dispatch handler wrappers above,
      // NOT from a scheduled timeline event. See emitFleetAvailabilitySnapshot() helper.
    }

    // 11. Check for cancellation before expensive execution
    if (runGuard.isCancelled()) {
      throw new Error("Run cancelled before execution");
    }

    // 12. Execute
    // Physics model tick rate — read from model.physics_sample_interval_ms, floored at 50 ms.
    // Distinct from model.sample_interval_ms which controls OCPP MeterValues cadence only.
    const rawPhysicsInterval = (resolvedScenario as any).model?.physics_sample_interval_ms;
    const sampleIntervalMs = typeof rawPhysicsInterval === "number"
      ? Math.max(50, rawPhysicsInterval)
      : 50;

    const onPowerSample = (vcnId: string, logicalSec: number, powerKw: number, _targetKw: number) => {
      for (const [commandId, cmd] of pendingCommands.entries()) {
        if (cmd.vcnId !== vcnId) continue;
        const responseTimeSec = logicalSec - cmd.sentLogicalSec;
        if (cmd.isCurtailment && !cmd.confirmed) {
          // Curtailment: fire when power falls to ~ the new limit. Not an exact
          // `<=` — the physics model's current quantization/dead-band/noise
          // (commonly ~0.1-0.3 A, a few hundredths of a kW at line voltage) can
          // settle a hair ABOVE the exact target even when the real-world
          // response was instant. An exact comparison then waits forever and
          // only "confirms" by accident once the session itself ends and power
          // drops to 0 — reporting a near-instant curtailment as taking the
          // length of the whole remaining session.
          if (powerKw <= cmd.targetKw + CURTAILMENT_CONFIRM_TOLERANCE_KW) {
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

    const metricsCollector = new RuntimeMetricsCollector(100);
    pendingMetricsCollector = metricsCollector;
    metricsCollector.start();

    const results = await scheduler.run(clock, telemetryWriter, runId, {
      vcns,
      sampleIntervalMs,
      onPowerSample,
      isCancelled: () => runGuard.isCancelled(),
    });

    metricsCollector.stop();
    const runtimeMetricsSummary = metricsCollector.getSummary();

    // 13. Compute results
    // results[] is per-dispatch-event (one entry per scheduler tick per VCN),
    // not per-VCN — count at event level for run status, then derive VCN-level counts.
    const failures = results.filter((r: any) => !r.success).length;

    // VCN-level success: a VCN failed if any of its dispatched events errored.
    // VCNs with zero results (never dispatched) count as failures.
    const vcnFailedIds = new Set<string>(
      results
        .filter((r: any) => !r.success && r.event?.context?.vcnId)
        .map((r: any) => r.event.context.vcnId as string)
    );
    const vcnSuccessCount = vcnCount - vcnFailedIds.size;

    const runEndTime = new Date().toISOString();
    // Cancellation takes precedence over the failure count: scheduler.run()
    // returns cleanly (no throw, no per-event failures) when a cancelled run
    // breaks out of its dispatch loop between batches, so `failures === 0`
    // alone would mislabel every cancelled run as "completed" here and in
    // every downstream consumer of `runStatus` (telemetry's run_completed
    // event, run_manifest.json, and the broadcaster's live `run_ended`
    // notification — which is what the Live Dashboard's cancel banner reads).
    // Previously only the DB write below special-cased `runGuard.isCancelled()`,
    // so the live UI showed "Run completed" for a user-initiated cancel
    // (discovered via the 49-11 real-browser proof's live cancel-flow test).
    const runStatus = runGuard.isCancelled()
      ? "cancelled"
      : failures === 0
        ? "completed"
        : "failed";
    telemetryWriter.writeRunCompleted(
      runId,
      runStatus,
      telemetryWriter.getEventCount(),
      runEndTime,
    );
    telemetryWriter.close();

    // 14. Write manifest + resolved scenario (required by score.py)
    // CBID-06: record the identity each VCN presented. null (stub adapter) means
    // "unknown" and must not be read as "none".
    (resolvedScenario as Record<string, unknown>)._resolved = {
      ...(((resolvedScenario as Record<string, unknown>)._resolved as Record<string, unknown>) ?? {}),
      charge_box_identities: resolveChargeBoxIdentities(adapter, vcns),
    };
    writeFileSync(
      join(outDir, "resolved_scenario.json"),
      JSON.stringify(resolvedScenario, null, 2),
    );
    // Phase 42 RDECL-08: read the STORED run row, not `params`. `params` is the caller's
    // copy of the request; the row is what was actually persisted, and it also carries the
    // values Phase 41's two write points resolved during this run (effective CSMS URL,
    // resolved site cap, app version) which `params` never had. A later PATCH to the
    // declared metadata deliberately does NOT rewrite this manifest — the pack records the
    // claim as it stood when the run finished.
    const runRow = await storage.getRun(runId);
    const declaredValues = {
      label: runRow?.label ?? null,
      csmsProduct: runRow?.csmsProduct ?? null,
      csmsVersion: runRow?.csmsVersion ?? null,
      environment: runRow?.environment ?? null,
      tags: runRow?.tags ?? null,
      algorithm: runRow?.operatorMetadata?.algorithm ?? null,
      ticket: runRow?.operatorMetadata?.ticket ?? null,
      operator: runRow?.operatorMetadata?.operator ?? null,
      notes: runRow?.operatorMetadata?.notes ?? null,
    };
    // null, never `{}`: "nothing was declared" must not read as "declared and empty".
    const operatorDeclared = Object.values(declaredValues).some((v) => v !== null)
      ? declaredValues
      : null;

    const manifest = createRunManifest({
      runId,
      scenarioPath,
      scenarioName: (resolvedScenario as any).name,
      scenarioConfig: resolvedScenario,
      adapterConfig,
      timeConfig: { mode: "real_time", speed: 1 },
      seed,
      evModelSeed: params.evModelConfig?.seed ?? null,
      startTime: runStartTime,
      endTime: runEndTime,
      status: runStatus,
      vcnCount,
      eventCount: telemetryWriter.getEventCount(),
      siteLimitInjection,
      vcnConfigInjection,
      // Phase 41 RMETA-01 — evidence. Read off the row so the manifest records the values
      // the run actually resolved, not the ones it was asked for.
      measured: {
        csmsUrl: runRow?.csmsUrl ?? null,
        seed: runRow?.seed ?? seed,
        concurrency: runRow?.concurrency ?? null,
        sampleIntervalMs: runRow?.sampleIntervalMs ?? null,
        siteCapKw: runRow?.siteCapKw ?? null,
        appVersion: runRow?.appVersion ?? APP_VERSION,
      },
      // Phase 42 RDECL-08 — claims. A sibling block, never merged into `measured`.
      operatorDeclared,
    });
    writeFileSync(join(outDir, "run_manifest.json"), JSON.stringify(manifest, null, 2));

    // 15. Cleanup adapter. StubAdapter has no `cleanup`; `in` narrows (F091).
    if ('cleanup' in adapter) {
      await adapter.cleanup();
    }

    // 15a. Notify broadcaster of run completion
    broadcaster.notifyRunEnded(runId, runStatus);

    // 15b. Read accumulated run metrics before broadcaster.stop() clears them
    const runMetrics = broadcaster.getRunMetrics();

    // 15c. Compute TypeScript scorecard — produces <outDir>/metrics/scorecard.json
    let scorecard: Record<string, unknown> | null = null;
    let score: number | null = null;
    try {
      const runtimeMetrics = {
        ...runtimeMetricsSummary,
        vcnSuccessCount: vcnSuccessCount,
        vcnTotalCount: vcnCount,
      };
      const result = await computeScorecard(runId, outDir, resolvedScenario, runtimeMetrics, params.siteCapKw, params.evModelConfig);
      scorecard = result as unknown as Record<string, unknown>;
      // Write scorecard.json to run metrics directory
      const metricsDir = join(outDir, "metrics");
      if (!existsSync(metricsDir)) mkdirSync(metricsDir, { recursive: true });
      writeFileSync(join(metricsDir, "scorecard.json"), JSON.stringify(result, null, 2));

      // Eager-fill chart cache so first UI visit is instant (fire-and-forget)
      const FLEET_MAX_POINTS = 720;
      const PERVCN_MAX_POINTS = 3000;
      buildChartData(telemetryPath, FLEET_MAX_POINTS).then((chartData) => {
        writeFleetCache(runId, FLEET_MAX_POINTS, chartData);
      }).catch(() => { /* best-effort */ });
      buildPerVcnChartData(telemetryPath, PERVCN_MAX_POINTS, PERVCN_CACHE_MAX_VCNS).then((perVcnData) => {
        writePerVcnCache(runId, PERVCN_MAX_POINTS, perVcnData);
      }).catch(() => { /* best-effort */ });

      const summary = result.summary;
      const pass = summary.pass ?? 0;
      const fail = summary.fail ?? 0;
      score = pass + fail > 0 ? pass / (pass + fail) : null;
    } catch (err) {
      // Scoring is best-effort — don't fail the run if scorer throws
      console.error("Scorecard computation failed:", err);
    }

    // 16. Update DB with final status + computed metrics
    const durationMs =
      new Date(runEndTime).getTime() - new Date(runStartTime).getTime();
    // The status shown on Runs list / Compare / Audit Packs must agree with the
    // scorecard shown on Run Detail — it used to come from `runStatus`, a raw
    // count of per-dispatch-event failures, so a couple of VCNs hitting a
    // connection hiccup out of a large fleet flipped the WHOLE run to "failed"
    // even when the scorecard found nothing worse than a warning. Prefer the
    // scorecard's verdict; fall back to the dispatch-based runStatus only when
    // no scorecard exists (scorer threw) or the run was cancelled.
    const scorecardOverall = (scorecard as { overall?: string } | null)?.overall;
    const dbStatus =
      runStatus === "cancelled"
        ? "cancelled"
        : scorecardOverall === "FAIL"
          ? "failed"
          : scorecardOverall
            ? "completed"
            : runStatus;
    await storage.updateRun(runId, {
      status: dbStatus as any,
      completedAt: new Date(),
      durationSeconds: durationMs / 1000,
      score,
      metricsJson: scorecard ?? undefined,
      peakPowerKw: runMetrics.peakPowerKw || null,
      avgTrackingError: runMetrics.avgTrackingError || null,
      totalEnergyKwh: runMetrics.totalEnergyKwh || null,
    });
  } catch (err: unknown) {
    // Update DB with failure status
    const errorMessage = err instanceof Error ? err.message : String(err);
    // Notify dashboard clients of run failure/cancellation (INT-02 fix)
    // Safe to call even if broadcaster was never started — guarded by null checks
    broadcaster.notifyRunEnded(runId, runGuard.isCancelled() ? "cancelled" : "failed");
    try {
      await storage.updateRun(runId, {
        status: runGuard.isCancelled() ? "cancelled" : "failed",
        completedAt: new Date(),
        metricsJson: { error: errorMessage } as Record<string, unknown>,
      });
    } catch {
      // Swallow — don't let error handling errors crash the server
    }
  } finally {
    // Release run-scoped resources. Every call here is idempotent, so a run that
    // reached the happy path releases twice and that is fine. A run that threw
    // (scheduler error, cancellation at bridge.ts:573) reaches them only here.
    // RuntimeMetricsCollector holds a 10ms interval pushing into an unbounded
    // array; the adapter holds one live CSMS WebSocket per VCN (F004, F005).
    pendingMetricsCollector?.stop();
    pendingTelemetryWriter?.close();
    try {
      if (pendingAdapter !== null && 'cleanup' in pendingAdapter) {
        await pendingAdapter.cleanup();
      }
    } catch (cleanupErr) {
      console.error("[bridge] adapter cleanup failed:", cleanupErr);
    }
    // Stop broadcasting (safe to call even if never started — guarded with null checks)
    broadcaster.stop();
    // ALWAYS clear active run, even on errors
    runGuard.release();
  }
}
