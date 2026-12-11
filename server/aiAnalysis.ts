// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { createReadStream, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { createInterface } from "readline";
import { join } from "path";

export interface FleetTimelinePoint {
  rel_s: number;
  total_kw: number;
  active_vcns: number;
  active_cap_kw?: number | null;
}

export interface WindowViolationSummary {
  label: string;         // e.g. "+0–61s"
  cap_kw: number;
  total_buckets: number;
  over_cap_buckets: number;
  over_cap_pct: number;
  avg_kw: number;
  peak_kw: number;
  peak_excess_pct: number; // (peak - cap) / cap * 100, 0 if compliant
}

export interface SetpointBucket {
  kw: number;
  count: number;
}

export interface SiteLimitStep {
  offset_s: number;
  kw: number;
}

/**
 * F138 — provenance for `cap_kw` and every `window_violations[].cap_kw` in this artifact.
 *
 * Before this existed, the summary reported the cap the scenario *asked for* and said nothing
 * about whether Opti-VGI ever received it. Site-limit injection is a deliberate silent-skip
 * (`server/bridge.ts` warns to stdout and the run proceeds) and Opti-VGI then falls back to
 * `SITE_POWER_LIMIT_KW` (default 50) — so on a failed injection the artifact certified
 * compliance with a cap that was never applied.
 *
 * `verified` is the only field callers should gate a compliance claim on.
 */
export interface CapProvenance {
  /**
   *  - `site_limit_schedule` — cap comes from the scenario's dynamic `site_limit_schedule`.
   *  - `scenario_declared`   — cap was parsed from the scenario's own declared/prose site cap.
   *                            Nothing dispatches this to a CSMS, so it is never verifiable.
   *  - `none`                — no cap of any kind; the compliance fields are meaningless.
   */
  source: "site_limit_schedule" | "scenario_declared" | "none";
  /**
   * Injection outcome copied from `run_manifest.json`. `unknown` covers both runs recorded
   * before F138 and run paths that never write the field — it is NOT a synonym for `applied`.
   */
  injection: "applied" | "failed" | "not_attempted" | "unknown";
  /**
   * true only when the cap in this artifact is known to have been dispatched: the cap came
   * from a `site_limit_schedule` AND the sidecar acknowledged it. When false, every cap-relative
   * number here (`over_cap_pct`, `compliance_pct`, `window_violations`) is measured against a
   * *requested* cap and must not be presented as evidence of compliance.
   */
  verified: boolean;
}

export interface ScenarioTimeline {
  enroll_window_s: [number, number] | null;
  start_window_s: [number, number] | null;
  stop_window_s: [number, number] | null;
  vcn_count: number | null;
  peak_uncurtailed_kw: number | null;
  oversubscription: number | null;
  meter_values_interval_s: number | null;
  site_limit_schedule: SiteLimitStep[] | null;
}

export interface PhaseActuals {
  enroll_actual_s: [number, number] | null;       // [first, last] idle→enrolled transition
  enroll_scheduled_s: [number, number] | null;    // from runtime.event_scheduled for program.enroll
  enroll_count: number;
  enroll_rate_vcns_per_s: number | null;          // count / (last - first)
  enroll_slip_s: number | null;                   // actual_last - scheduled_last

  session_start_actual_s: [number, number] | null;    // [first, last] enrolled→active
  session_start_scheduled_s: [number, number] | null; // from runtime.event_scheduled for control.session.start
  session_start_count: number;
  session_start_slip_s: number | null;            // actual_first - scheduled_first

  session_stop_actual_s: [number, number] | null; // [first, last] active→finishing
}

export interface RunAiSummary {
  run_id: string;
  scenario_name: string;
  scenario_description: string | null;
  duration_s: number;
  vcns_total: number;
  cap_kw: number | null;
  /** F138 — where `cap_kw` came from and whether it was actually dispatched. */
  cap_provenance: CapProvenance;
  peak_kw: number;
  over_cap_pct: number;
  first_setpoint_s: number | null;
  fleet_exceeded_cap_s: number | null;
  fleet_response_lag_s: number | null;
  total_setpoints: number;
  vcns_curtailed: number;
  vcns_curtailed_at_cap: number;
  vcns_curtailed_60s: number;
  vcns_curtailed_120s: number;
  vcns_curtailed_300s: number;
  /**
   * F093 — fraction of curtailment demands that the fleet actually met, as a
   * percentage. `null` when no setpoint in the run required a power reduction,
   * i.e. there was nothing to comply with. Was hardcoded to 100 until
   * 2026-09-15; treat any value in an `ai-summary.json` generated before that
   * date as meaningless.
   */
  compliance_pct: number | null;
  response_lag_median_s: number | null;
  response_lag_p90_s: number | null;
  response_lag_p99_s: number | null;
  response_lag_max_s: number | null;
  fleet_timeline: FleetTimelinePoint[];
  setpoint_dist: SetpointBucket[];
  scenario_timeline: ScenarioTimeline | null;
  phase_actuals: PhaseActuals | null;
  window_violations: WindowViolationSummary[] | null;
}

const BUCKET_S = 30;

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.floor(sorted.length * p)] ?? sorted[sorted.length - 1];
}

export async function computeAiSummary(
  runId: string,
  telemetryPath: string,
  signal?: AbortSignal,
  scenarioMeta?: {
    name: string;
    description: string | null;
    cap_kw: number | null;
    timeline: ScenarioTimeline | null;
    /**
     * F138 — `site_limit_injection.status` read out of the run's `run_manifest.json`.
     * Omitted / undefined means unknown, which is NOT treated as applied.
     */
    site_limit_injection_status?: "applied" | "failed" | "not_attempted" | null;
  },
): Promise<RunAiSummary> {
  if (!existsSync(telemetryPath)) {
    throw new Error("No telemetry data for this run");
  }

  // --- per-VCN state ---
  const vcnActive = new Set<string>();
  const vcnPower = new Map<string, number>();
  const vcnSetpoint = new Map<string, number>();
  const vcnFirstSetpointS = new Map<string, number>();
  const vcnSetpointCount = new Map<string, number>();
  // For real EV compliance lag: track pending setpoint change per VCN
  const vcnPendingCompliance = new Map<string, { setpoint_kw: number; ts: number }>();
  const responseLags: number[] = [];
  // F093 — compliance counted separately from responseLags, which discards any
  // response slower than 120 s. A VCN that took 150 s DID comply; dropping it
  // from both numerator and denominator would quietly flatter the rate.
  let complianceMet = 0;

  let runStartS: number | null = null;
  let runEndS: number | null = null;

  // --- pass 1: find run boundaries ---
  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Record<string, unknown>;
          const et = e["event_type"] as string;
          if (et === "runtime.run_started" || et === "runtime.run_completed") {
            const ts = e["ts"] as { logical_s: number } | undefined;
            if (ts) {
              if (et === "runtime.run_started") runStartS = ts.logical_s;
              else runEndS = ts.logical_s;
            }
          }
        } catch { /**/ }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  if (runStartS === null || runEndS === null || runEndS <= runStartS) {
    throw new Error("Could not determine run boundaries from telemetry");
  }

  const spanS = runEndS - runStartS;
  const numBuckets = Math.ceil(spanS / BUCKET_S) + 1;

  // fleet timeline buckets
  const bucketPower = new Float64Array(numBuckets);
  const bucketVcns = new Uint32Array(numBuckets);
  const bucketSet = new Uint8Array(numBuckets);

  // setpoint histogram: kw (rounded to 1 decimal) → count
  const setpointHist = new Map<number, number>();
  // all setpoint timestamps for fleet response lag computation
  const allSetpointTimes: number[] = [];

  let totalSetpoints = 0;
  let peakKw = 0;
  let firstSetpointS: number | null = null;
  const capKw: number | null = scenarioMeta?.cap_kw ?? null;
  const siteLimitSchedule = scenarioMeta?.timeline?.site_limit_schedule ?? null;
  // Sort schedule ascending by offset so binary-search lookups work
  const sortedSchedule = siteLimitSchedule ? [...siteLimitSchedule].sort((a, b) => a.offset_s - b.offset_s) : null;

  // F138 — resolve provenance for every cap number this artifact will emit. Computed here,
  // next to the caps themselves, so a future change to cap resolution cannot drift from it.
  const capProvenance: CapProvenance = ((): CapProvenance => {
    const injection = scenarioMeta?.site_limit_injection_status ?? "unknown";
    const source: CapProvenance["source"] =
      sortedSchedule && sortedSchedule.length > 0
        ? "site_limit_schedule"
        : capKw !== null
          ? "scenario_declared"
          : "none";
    // Only a schedule that the sidecar acknowledged is a cap we can claim was applied. A
    // scenario-declared cap has no dispatch path at all, so it can never be verified.
    return { source, injection, verified: source === "site_limit_schedule" && injection === "applied" };
  })();

  // Returns the active site-limit cap at relS (seconds into the run), or null if no schedule
  const getActiveCapKw = (relS: number): number | null => {
    if (sortedSchedule && sortedSchedule.length > 0) {
      let active = sortedSchedule[0].kw;
      for (const step of sortedSchedule) {
        if (relS >= step.offset_s) active = step.kw;
        else break;
      }
      return active;
    }
    return capKw;
  };

  let vcnsTotal = 0;

  // event-level cap exceed tracking
  let fleetExceededCapS: number | null = null;
  let currentFleetKw = 0;

  // phase actuals tracking
  const enrolledVcns = new Set<string>(); // deduplicate to first enrollment per VCN
  let enrollFirstS: number | null = null;
  let enrollLastS: number | null = null;
  let enrollCount = 0;
  let enrollScheduledFirstS: number | null = null;
  let enrollScheduledLastS: number | null = null;
  let sessionStartFirstS: number | null = null;
  let sessionStartLastS: number | null = null;
  let sessionStartCount = 0;
  let sessionStartScheduledFirstS: number | null = null;
  let sessionStartScheduledLastS: number | null = null;
  let sessionStopFirstS: number | null = null;
  let sessionStopLastS: number | null = null;

  // track fleet power at each moment for bucket sampling
  let lastFleetBucket = -1;

  const snapshotBucket = (b: number) => {
    if (b !== lastFleetBucket) {
      if (lastFleetBucket >= 0 && !bucketSet[lastFleetBucket]) {
        bucketPower[lastFleetBucket] = currentFleetKw;
        bucketVcns[lastFleetBucket] = vcnActive.size;
        bucketSet[lastFleetBucket] = 1;
      }
      lastFleetBucket = b;
    }
  };

  // --- pass 2: accumulate ---
  {
    const fileStream = createReadStream(telemetryPath, { encoding: "utf-8" });
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity });
    const onAbort = () => { try { rl.close(); } catch { /**/ } try { fileStream.destroy(); } catch { /**/ } };
    signal?.addEventListener("abort", onAbort);
    try {
      for await (const line of rl) {
        if (signal?.aborted) throw new Error("AbortError");
        if (!line.trim()) continue;
        let e: Record<string, unknown>;
        try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

        const et = e["event_type"] as string | undefined;
        if (!et) continue;
        const tsObj = e["ts"] as { logical_s: number } | undefined;
        if (!tsObj) continue;
        const logS = tsObj.logical_s;
        const relS = logS - runStartS;
        const vcnId = (e["vcn_id"] as string | undefined) ?? "";
        const payload = (e["payload"] ?? {}) as Record<string, unknown>;
        const bucket = Math.floor(relS / BUCKET_S);

        if (et === "model.power_output") {
          snapshotBucket(bucket);
          const pw = (payload["power_kw"] as number) ?? 0;
          const prev = vcnPower.get(vcnId) ?? 0;
          vcnPower.set(vcnId, pw);
          currentFleetKw = currentFleetKw - prev + pw;

          // event-level cap exceed detection (dynamic schedule or static cap)
          const activeCap = getActiveCapKw(relS);
          if (activeCap !== null && fleetExceededCapS === null && currentFleetKw > activeCap) {
            fleetExceededCapS = relS;
          }

          if (currentFleetKw > peakKw) peakKw = currentFleetKw;

          // EV compliance lag: check if power now satisfies pending setpoint
          const pending = vcnPendingCompliance.get(vcnId);
          if (pending && pw <= pending.setpoint_kw + 0.01) {
            const lag = relS - pending.ts;
            if (lag >= 0) complianceMet++;
            // The lag percentiles keep their 120 s window; compliance does not.
            if (lag >= 0 && lag < 120) responseLags.push(lag);
            vcnPendingCompliance.delete(vcnId);
          }
        } else if (et === "vcn.state_transition") {
          snapshotBucket(bucket);
          const fromState = payload["from_state"] as string | undefined;
          const toState = payload["to_state"] as string | undefined;
          if (toState === "active") {
            vcnActive.add(vcnId);
            vcnsTotal = Math.max(vcnsTotal, vcnActive.size);
          } else {
            vcnActive.delete(vcnId);
            const prev = vcnPower.get(vcnId) ?? 0;
            currentFleetKw -= prev;
            vcnPower.set(vcnId, 0);
            vcnPendingCompliance.delete(vcnId);
          }
          // phase actuals: idle→enrolled (deduplicate to first enrollment per VCN)
          if (fromState === "idle" && toState === "enrolled" && !enrolledVcns.has(vcnId)) {
            enrolledVcns.add(vcnId);
            enrollCount++;
            if (enrollFirstS === null || relS < enrollFirstS) enrollFirstS = relS;
            if (enrollLastS === null || relS > enrollLastS) enrollLastS = relS;
          }
          // phase actuals: enrolled→active (session start)
          if (fromState === "enrolled" && toState === "active") {
            sessionStartCount++;
            if (sessionStartFirstS === null || relS < sessionStartFirstS) sessionStartFirstS = relS;
            if (sessionStartLastS === null || relS > sessionStartLastS) sessionStartLastS = relS;
          }
          // phase actuals: active→finishing (session stop)
          if (fromState === "active" && (toState === "finishing" || toState === "idle")) {
            if (sessionStopFirstS === null || relS < sessionStopFirstS) sessionStopFirstS = relS;
            if (sessionStopLastS === null || relS > sessionStopLastS) sessionStopLastS = relS;
          }
        } else if (et === "runtime.event_scheduled") {
          const targetEventType = payload["target_event_type"] as string | undefined;
          const scheduledLogMs = payload["scheduled_logical_ms"] as number | undefined;
          if (scheduledLogMs !== undefined && runStartS !== null) {
            const scheduledRelS = (scheduledLogMs / 1000) - runStartS;
            if (targetEventType === "program.enroll") {
              if (enrollScheduledFirstS === null || scheduledRelS < enrollScheduledFirstS) enrollScheduledFirstS = scheduledRelS;
              if (enrollScheduledLastS === null || scheduledRelS > enrollScheduledLastS) enrollScheduledLastS = scheduledRelS;
            } else if (targetEventType === "control.session.start") {
              if (sessionStartScheduledFirstS === null || scheduledRelS < sessionStartScheduledFirstS) sessionStartScheduledFirstS = scheduledRelS;
              if (sessionStartScheduledLastS === null || scheduledRelS > sessionStartScheduledLastS) sessionStartScheduledLastS = scheduledRelS;
            }
          }
        } else if (et === "control.setpoint_received") {
          const spKw = (payload["setpoint_kw"] as number) ?? 0;
          totalSetpoints++;

          if (firstSetpointS === null) firstSetpointS = relS;
          if (!vcnFirstSetpointS.has(vcnId)) vcnFirstSetpointS.set(vcnId, relS);

          allSetpointTimes.push(relS);

          // setpoint histogram (1-kW buckets)
          const rounded = Math.round(spKw * 10) / 10;
          setpointHist.set(rounded, (setpointHist.get(rounded) ?? 0) + 1);
          vcnSetpointCount.set(vcnId, (vcnSetpointCount.get(vcnId) ?? 0) + 1);

          // track compliance: new setpoint → start measuring lag
          const prevSp = vcnSetpoint.get(vcnId);
          if (prevSp === undefined || Math.abs(prevSp - spKw) > 0.1) {
            const currentPw = vcnPower.get(vcnId) ?? 0;
            // only track lag if current power exceeds new setpoint (otherwise no compliance needed)
            if (currentPw > spKw + 0.1) {
              vcnPendingCompliance.set(vcnId, { setpoint_kw: spKw, ts: relS });
            }
          }
          vcnSetpoint.set(vcnId, spKw);
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try { rl.close(); } catch { /**/ }
      if (!fileStream.destroyed) try { fileStream.destroy(); } catch { /**/ }
    }
  }

  // flush last bucket
  if (lastFleetBucket >= 0 && !bucketSet[lastFleetBucket]) {
    bucketPower[lastFleetBucket] = currentFleetKw;
    bucketVcns[lastFleetBucket] = vcnActive.size;
    bucketSet[lastFleetBucket] = 1;
  }

  // Build fleet timeline — annotate each bucket with its active cap
  const fleetTimeline: FleetTimelinePoint[] = [];
  for (let b = 0; b < numBuckets; b++) {
    if (bucketSet[b]) {
      const relS = Math.round(b * BUCKET_S);
      fleetTimeline.push({
        rel_s: relS,
        total_kw: Math.round(bucketPower[b] * 10) / 10,
        active_vcns: bucketVcns[b],
        active_cap_kw: getActiveCapKw(b * BUCKET_S),
      });
    }
  }

  // Cap-exceed: count over-cap buckets for display (dynamic schedule or static cap)
  let overCapBuckets = 0;
  const hasAnyCap = capKw !== null || (sortedSchedule && sortedSchedule.length > 0);
  if (hasAnyCap) {
    for (let b = 0; b < numBuckets; b++) {
      if (bucketSet[b]) {
        const bucketRelS = b * BUCKET_S;
        const bucketCap = getActiveCapKw(bucketRelS);
        if (bucketCap !== null && bucketPower[b] > bucketCap) overCapBuckets++;
      }
    }
  }
  const activeBuckets = fleetTimeline.length;
  const overCapPct = activeBuckets > 0 ? Math.round((overCapBuckets / activeBuckets) * 100) : 0;

  // Per-window violation summary for dynamic schedule (each schedule step is one window)
  let windowViolations: WindowViolationSummary[] | null = null;
  if (sortedSchedule && sortedSchedule.length > 0) {
    windowViolations = sortedSchedule.map((step, i) => {
      const windowStart = step.offset_s;
      const windowEnd = sortedSchedule[i + 1]?.offset_s ?? Infinity;
      const cap = step.kw;
      const pts = fleetTimeline.filter(p => p.rel_s >= windowStart && p.rel_s < windowEnd);
      const overPts = pts.filter(p => p.total_kw > cap);
      const avgKw = pts.length > 0 ? pts.reduce((s, p) => s + p.total_kw, 0) / pts.length : 0;
      const peakKw = pts.length > 0 ? Math.max(...pts.map(p => p.total_kw)) : 0;
      const peakExcessPct = peakKw > cap ? Math.round(((peakKw - cap) / cap) * 100) : 0;
      const endLabel = windowEnd === Infinity ? `${Math.round(spanS)}s` : `${windowEnd}s`;
      return {
        label: `+${windowStart}–${endLabel}`,
        cap_kw: cap,
        total_buckets: pts.length,
        over_cap_buckets: overPts.length,
        over_cap_pct: pts.length > 0 ? Math.round((overPts.length / pts.length) * 100) : 0,
        avg_kw: Math.round(avgKw * 10) / 10,
        peak_kw: Math.round(peakKw * 10) / 10,
        peak_excess_pct: peakExcessPct,
      };
    });
  }

  // Fleet response lag: first setpoint issued at or after cap exceed
  let fleetResponseLagS: number | null = null;
  if (fleetExceededCapS !== null && allSetpointTimes.length > 0) {
    allSetpointTimes.sort((a, b) => a - b);
    const firstAfterCap = allSetpointTimes.find((t) => t >= fleetExceededCapS!);
    if (firstAfterCap !== undefined) {
      fleetResponseLagS = Math.round((firstAfterCap - fleetExceededCapS) * 100) / 100;
    }
  }

  // VCN rollout timing relative to fleet cap exceed
  let vcnsCurtailedAtCap = 0;
  let vcnsCurtailed60 = 0;
  let vcnsCurtailed120 = 0;
  let vcnsCurtailed300 = 0;
  if (fleetExceededCapS !== null) {
    for (const firstSpS of vcnFirstSetpointS.values()) {
      if (firstSpS <= fleetExceededCapS) vcnsCurtailedAtCap++;
      if (firstSpS <= fleetExceededCapS + 60) vcnsCurtailed60++;
      if (firstSpS <= fleetExceededCapS + 120) vcnsCurtailed120++;
      if (firstSpS <= fleetExceededCapS + 300) vcnsCurtailed300++;
    }
  }

  // VCNs curtailed = VCNs that received at least one setpoint
  const vcnsCurtailed = vcnSetpointCount.size;

  // F093 — real compliance rate. Anything still sitting in vcnPendingCompliance
  // at the end of the run was asked to curtail and never did.
  //
  // Note what is NOT counted: a VCN whose session ended while a demand was
  // pending had its entry deleted at the state transition, so it lands in
  // neither bucket. That is deliberate — the run stopped, the EV did not refuse.
  const complianceUnmet = vcnPendingCompliance.size;
  const complianceTracked = complianceMet + complianceUnmet;
  const compliancePct = complianceTracked > 0
    ? Math.round((complianceMet / complianceTracked) * 1000) / 10
    : null;

  // Response lag percentiles (real EV compliance time)
  responseLags.sort((a, b) => a - b);
  const medianLag = percentile(responseLags, 0.5);
  const p90Lag = percentile(responseLags, 0.9);
  const p99Lag = percentile(responseLags, 0.99);
  const maxLag = responseLags.length > 0 ? responseLags[responseLags.length - 1] : null;

  // Setpoint distribution (top 20 buckets by count)
  const setpointDist: SetpointBucket[] = [...setpointHist.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([kw, count]) => ({ kw, count }));

  // Phase actuals
  const enrollRate =
    enrollFirstS !== null && enrollLastS !== null && enrollLastS > enrollFirstS && enrollCount > 1
      ? Math.round((enrollCount / (enrollLastS - enrollFirstS)) * 100) / 100
      : null;
  const enrollSlip =
    enrollLastS !== null && enrollScheduledLastS !== null
      ? Math.round((enrollLastS - enrollScheduledLastS) * 10) / 10
      : null;
  const sessionStartSlip =
    sessionStartFirstS !== null && sessionStartScheduledFirstS !== null
      ? Math.round((sessionStartFirstS - sessionStartScheduledFirstS) * 10) / 10
      : null;

  const phaseActuals: PhaseActuals | null =
    enrollCount > 0 || sessionStartCount > 0
      ? {
          enroll_actual_s: enrollFirstS !== null && enrollLastS !== null ? [Math.round(enrollFirstS * 10) / 10, Math.round(enrollLastS * 10) / 10] : null,
          enroll_scheduled_s: enrollScheduledFirstS !== null && enrollScheduledLastS !== null ? [Math.round(enrollScheduledFirstS * 10) / 10, Math.round(enrollScheduledLastS * 10) / 10] : null,
          enroll_count: enrollCount,
          enroll_rate_vcns_per_s: enrollRate,
          enroll_slip_s: enrollSlip,
          session_start_actual_s: sessionStartFirstS !== null && sessionStartLastS !== null ? [Math.round(sessionStartFirstS * 10) / 10, Math.round(sessionStartLastS * 10) / 10] : null,
          session_start_scheduled_s: sessionStartScheduledFirstS !== null && sessionStartScheduledLastS !== null ? [Math.round(sessionStartScheduledFirstS * 10) / 10, Math.round(sessionStartScheduledLastS * 10) / 10] : null,
          session_start_count: sessionStartCount,
          session_start_slip_s: sessionStartSlip,
          session_stop_actual_s: sessionStopFirstS !== null && sessionStopLastS !== null ? [Math.round(sessionStopFirstS * 10) / 10, Math.round(sessionStopLastS * 10) / 10] : null,
        }
      : null;

  return {
    run_id: runId,
    scenario_name: scenarioMeta?.name ?? runId,
    scenario_description: scenarioMeta?.description ?? null,
    duration_s: Math.round(spanS),
    vcns_total: vcnsTotal || vcnActive.size,
    cap_kw: capKw,
    cap_provenance: capProvenance,
    peak_kw: Math.round(peakKw * 10) / 10,
    over_cap_pct: overCapPct,
    first_setpoint_s: firstSetpointS !== null ? Math.round(firstSetpointS) : null,
    fleet_exceeded_cap_s: fleetExceededCapS !== null ? Math.round(fleetExceededCapS) : null,
    fleet_response_lag_s: fleetResponseLagS,
    total_setpoints: totalSetpoints,
    vcns_curtailed: vcnsCurtailed,
    vcns_curtailed_at_cap: vcnsCurtailedAtCap,
    vcns_curtailed_60s: vcnsCurtailed60,
    vcns_curtailed_120s: vcnsCurtailed120,
    vcns_curtailed_300s: vcnsCurtailed300,
    compliance_pct: compliancePct,
    response_lag_median_s: medianLag !== null ? Math.round(medianLag * 100) / 100 : null,
    response_lag_p90_s: p90Lag !== null ? Math.round(p90Lag * 100) / 100 : null,
    response_lag_p99_s: p99Lag !== null ? Math.round(p99Lag * 100) / 100 : null,
    response_lag_max_s: maxLag !== null ? Math.round(maxLag * 100) / 100 : null,
    fleet_timeline: fleetTimeline,
    setpoint_dist: setpointDist,
    scenario_timeline: scenarioMeta?.timeline ?? null,
    phase_actuals: phaseActuals,
    window_violations: windowViolations,
  };
}

export function getCachedSummary(runId: string): RunAiSummary | null {
  const cachePath = join(process.cwd(), "runs", runId, "metrics", "ai-summary.json");
  if (!existsSync(cachePath)) return null;
  try {
    return JSON.parse(readFileSync(cachePath, "utf-8")) as RunAiSummary;
  } catch {
    return null;
  }
}

export function cacheSummary(runId: string, summary: RunAiSummary): void {
  const metricsDir = join(process.cwd(), "runs", runId, "metrics");
  if (!existsSync(metricsDir)) mkdirSync(metricsDir, { recursive: true });
  writeFileSync(join(metricsDir, "ai-summary.json"), JSON.stringify(summary, null, 2), "utf-8");
}

/**
 * Shared by both AI routes: a summary cached before `cap_provenance` existed (F138) carries cap
 * numbers with no statement of whether the cap was ever dispatched, so it must never be served
 * or trusted for prompt-building — recompute instead of treating it as usable.
 */
export function isCachedSummaryFresh(summary: RunAiSummary | null): summary is RunAiSummary {
  return (
    !!summary &&
    !!summary.scenario_name &&
    summary.vcns_curtailed_60s !== undefined &&
    "phase_actuals" in summary &&
    "cap_provenance" in summary
  );
}

/**
 * F138 — one sentence the model must read before any cap number, stating whether the cap was
 * actually dispatched. Empty string when there is no cap to qualify, or when the cap is
 * verified and the numbers can stand on their own.
 *
 * `cap_provenance` is absent on summaries cached before F138; those fall through to the
 * `unknown` branch rather than being silently treated as verified.
 */
function buildCapCaveat(summary: RunAiSummary): string {
  if (summary.cap_kw === null) return "";
  const prov = summary.cap_provenance as CapProvenance | undefined;
  if (prov?.verified) return "";

  const detail =
    prov?.source === "scenario_declared"
      ? "This cap is the scenario's own declared site cap. Nothing dispatches it to the CSMS, so it was never applied to the fleet."
      : prov?.injection === "failed"
        ? "The site-limit schedule FAILED to reach the dispatch service that would apply it to the CSMS. The fleet's power was not confirmed capped by it."
        : prov?.injection === "not_attempted"
          ? "No site-limit schedule was pushed for this run."
          : "It is not recorded whether this cap was ever dispatched to the CSMS.";

  return (
    `\n⚠ UNVERIFIED CAP — the cap below is the cap that was REQUESTED, not one confirmed as applied. ` +
    `${detail} Every cap-relative figure in this report (over-cap %, compliance %, per-window violations) ` +
    `is therefore measured against a requested cap. Do NOT state or imply that the fleet complied with a ` +
    `site limit. Say the cap was not confirmed applied and that compliance cannot be established from this run.\n`
  );
}

export function buildSystemPrompt(summary: RunAiSummary): string {
  const siteSched = summary.scenario_timeline?.site_limit_schedule;
  const hasDynamicCap = siteSched && siteSched.length > 0;
  const capStr = summary.cap_kw !== null ? `${summary.cap_kw} kW` : null;
  const capCaveat = buildCapCaveat(summary);
  // F138: non-empty caveat ⇒ every cap label below must read "requested", and no row may
  // render a compliance tick. Derived from the caveat so the two can never disagree.
  const capUnverified = capCaveat !== "";

  let powerStr: string;
  if (hasDynamicCap) {
    const schedStr = siteSched!
      .map(s => `+${s.offset_s}s → ${s.kw} kW`)
      .join(", ");
    powerStr = `${capCaveat}Peak fleet power: ${summary.peak_kw} kW. ${capCaveat ? "Requested" : "Dynamic"} site-limit schedule: [${schedStr}]. Fleet exceeded active cap in ${summary.over_cap_pct}% of 30s windows overall.`;
  } else if (capStr) {
    powerStr = `${capCaveat}Peak fleet power: ${summary.peak_kw} kW vs ${capCaveat ? "requested" : "grid"} cap ${capStr}. Fleet exceeded cap in ${summary.over_cap_pct}% of 30s windows.`;
  } else {
    powerStr = `Peak fleet power: ${summary.peak_kw} kW (no grid cap recorded).`;
  }

  const firstSp = summary.first_setpoint_s !== null
    ? `First setpoint issued at +${summary.first_setpoint_s}s into run.`
    : "No setpoints issued.";

  const capExceedStr = summary.fleet_exceeded_cap_s !== null && capStr
    ? ` Fleet first exceeded cap at +${summary.fleet_exceeded_cap_s}s.${summary.fleet_response_lag_s !== null ? ` CSMS responded ${summary.fleet_response_lag_s}s later.` : ""}`
    : "";

  const rolloutStr = summary.fleet_exceeded_cap_s !== null && summary.vcns_curtailed > 0
    ? `VCN curtailment rollout: ${summary.vcns_curtailed_at_cap} at cap, ${summary.vcns_curtailed_60s} within 60s, ${summary.vcns_curtailed_120s} within 120s, ${summary.vcns_curtailed_300s} within 300s (out of ${summary.vcns_total} total).`
    : "";

  const lagStr = summary.response_lag_median_s !== null
    ? `Per-VCN setpoint compliance lag — median ${summary.response_lag_median_s}s, P90 ${summary.response_lag_p90_s}s, P99 ${summary.response_lag_p99_s}s, max ${summary.response_lag_max_s}s.`
    : "";

  const topSetpoints = summary.setpoint_dist.slice(0, 5)
    .map(b => `${b.kw} kW (${b.count}×)`)
    .join(", ");

  const scenarioCtx = summary.scenario_description
    ? `\nScenario context:\n${summary.scenario_description.trim()}`
    : "";

  const tlCtx = summary.scenario_timeline
    ? (() => {
        const tl = summary.scenario_timeline;
        const parts: string[] = [];
        if (tl.enroll_window_s) parts.push(`Enroll window: ${tl.enroll_window_s[0]}–${tl.enroll_window_s[1]}s`);
        if (tl.start_window_s) parts.push(`Session start window: ${tl.start_window_s[0]}–${tl.start_window_s[1]}s`);
        if (tl.stop_window_s) parts.push(`Session stop window: ${tl.stop_window_s[0]}–${tl.stop_window_s[1]}s`);
        if (tl.peak_uncurtailed_kw) parts.push(`Peak uncurtailed demand: ${tl.peak_uncurtailed_kw} kW`);
        if (tl.oversubscription) parts.push(`Oversubscription: ${tl.oversubscription.toFixed(2)}×`);
        if (tl.meter_values_interval_s) parts.push(`MeterValues interval: ${tl.meter_values_interval_s}s`);
        return parts.length > 0 ? `\nScenario timeline: ${parts.join(", ")}.` : "";
      })()
    : "";

  const paCtx = summary.phase_actuals
    ? (() => {
        const pa = summary.phase_actuals;
        const lines: string[] = [];
        if (pa.enroll_actual_s) {
          const scheduled = pa.enroll_scheduled_s ? `${pa.enroll_scheduled_s[0]}–${pa.enroll_scheduled_s[1]}s` : "unknown";
          const slip = pa.enroll_slip_s !== null ? ` (slip: +${pa.enroll_slip_s}s)` : "";
          const rate = pa.enroll_rate_vcns_per_s !== null ? `, rate: ${pa.enroll_rate_vcns_per_s} VCNs/s` : "";
          lines.push(`Enrollment: scheduled ${scheduled}, actual ${pa.enroll_actual_s[0]}–${pa.enroll_actual_s[1]}s (${pa.enroll_count} VCNs${rate})${slip}`);
        }
        if (pa.session_start_actual_s) {
          const scheduled = pa.session_start_scheduled_s ? `${pa.session_start_scheduled_s[0]}–${pa.session_start_scheduled_s[1]}s` : "unknown";
          const slip = pa.session_start_slip_s !== null ? ` (first session slip: +${pa.session_start_slip_s}s)` : "";
          lines.push(`Session starts: scheduled ${scheduled}, actual ${pa.session_start_actual_s[0]}–${pa.session_start_actual_s[1]}s (${pa.session_start_count} sessions)${slip}`);
        }
        if (pa.session_stop_actual_s) {
          lines.push(`Session stops: actual ${pa.session_stop_actual_s[0]}–${pa.session_stop_actual_s[1]}s`);
        }
        return lines.length > 0 ? `\nPhase timing actuals (from telemetry):\n${lines.map(l => `- ${l}`).join("\n")}` : "";
      })()
    : "";

  return `You are an expert power systems analyst reviewing results from the Real-Time Flexible Load Validation Platform (VCN-BENCH), which tests whether a CSMS (Charge Management System) correctly controls EV fleet charging via OCPP 1.6J SetChargingProfile commands.${scenarioCtx}${tlCtx}${paCtx}

Run: ${summary.scenario_name} (ID: ${summary.run_id})
- Duration: ${Math.round(summary.duration_s / 60)} minutes
- Fleet size: ${summary.vcns_total} VCNs (simulated EVs)
- ${powerStr}
- ${firstSp}${capExceedStr}
- Total SetChargingProfile commands issued: ${summary.total_setpoints.toLocaleString()} across ${summary.vcns_curtailed} VCNs
- ${rolloutStr}
- ${lagStr}
- Top setpoint values by frequency: ${topSetpoints || "none"}

${summary.window_violations && summary.window_violations.length > 0 ? `Per-window violation summary (schedule steps):
${summary.window_violations.map(w =>
    `  Window ${w.label} | ${capUnverified ? "requested cap" : "cap"} ${w.cap_kw} kW | avg ${w.avg_kw} kW | peak ${w.peak_kw} kW (${w.peak_excess_pct > 0 ? `+${w.peak_excess_pct}% over cap` : capUnverified ? "within requested cap — compliance NOT established" : "compliant"}) | ${w.over_cap_buckets}/${w.total_buckets} buckets over cap (${w.over_cap_pct}%)`
  ).join("\n")}

` : ""}Fleet timeline (30s buckets, cap_kw = ${capUnverified ? "REQUESTED site limit at that time — not confirmed applied" : "active site limit at that time"}):
${summary.fleet_timeline
    .map(p => {
      const capAnnotation = p.active_cap_kw != null
        ? (p.total_kw > p.active_cap_kw
          ? ` ⚠ OVER cap ${p.active_cap_kw} kW by ${Math.round((p.total_kw - p.active_cap_kw) * 10) / 10} kW`
          : capUnverified
            ? ` ≤ requested cap ${p.active_cap_kw} kW (unverified)`
            : ` ✓ cap ${p.active_cap_kw} kW`)
        : "";
      return `  +${p.rel_s}s: ${p.total_kw} kW (${p.active_vcns} VCNs)${capAnnotation}`;
    })
    .slice(0, 40)
    .join("\n")}${summary.fleet_timeline.length > 40 ? "\n  ... (truncated)" : ""}

Instructions:
- Answer questions factually using only the numbers and context above
- Do not invent figures not present in this data
- If asked about something not in the data, say so explicitly
- Use concise technical language appropriate for power systems engineers
- Write plain, direct prose. Do not open with "Overall" or "In summary," do not pad findings
  with hedges like "it's worth noting" or "it appears that," and do not restate the question
  before answering it
- Do not force every answer into the same numbered-list shape. Use a list only when the content
  is actually a list; otherwise write sentences`;
}
