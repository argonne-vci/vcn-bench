// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Template seeding script — creates the pre-built scenario templates in the DB.
 * The set is whatever `TEMPLATES` below holds; do not restate the count here or in
 * callers, it has drifted three separate ways already (TECH_DEBT_AUDIT F058).
 *
 * UPSERT + RECONCILE: a template whose name already exists in the org has its
 * yamlContent, description, tags and runDefaults OVERWRITTEN, and any `isTemplate`
 * row whose name is NO LONGER in TEMPLATES is DEMOTED to `isTemplate: false` — never
 * deleted (see `retireTemplate`). Re-seeding therefore discards local edits to a
 * template of the same name, and a retired template leaves the picker without
 * anything being destroyed.
 * `server/index.ts` calls this on every boot (only when ADMIN_USER is set — see
 * ensureTemplatesSeeded), so any change to TEMPLATES here takes effect on the next
 * server start.
 *
 * ─── Every template MUST declare `model.nominal_voltage_v` ───────────────────
 * `server/bridge.ts` throws `Scenario is missing model.nominal_voltage_v` before a
 * run starts if it is absent or outside `shared/voltage.ts` NOMINAL_VOLTAGES. The
 * check is unconditional — it applies to stub-adapter scenarios too. Eight of the
 * thirteen templates that shipped before v1.6 omitted it, so the first thing a new
 * user did (install, open "Basic Session", click Run) produced a `failed` run.
 * `seed-templates.test.ts` now asserts this for every entry; do not add a template
 * without it.
 *
 * ─── PASS is not the bar; `completed` is ─────────────────────────────────────
 * VCN Bench grades the CSMS under test. A template aimed at a CSMS that under-
 * delivers SHOULD score FAIL — that is the product working. Only "Quick Start
 * (Mock CSMS)" scores green — verified 3/3 real CLI runs against the mock CSMS
 * on 2026-09-28 (after F154 removed control_signal_resolution_kw, the metric
 * that previously produced a false FAIL here) — because it is the only one
 * calibrated against a CSMS whose behaviour this repo controls.
 */

import { stringify as yamlStringify } from "yaml";
import type { IStorage } from "./storage.js";
import { mulberry32 } from "../shared/random.js";

export interface TemplateSpec {
  name: string;
  description: string;
  yamlContent: string;
  tags: string[];
  runDefaults?: Record<string, unknown>;
}

// ─── Local PRNG for deterministic template generation ─────────────────────────
// mulberry32 — tiny 5-line PRNG; identical seed → identical output across runs.

// ─── CSMS endpoint for seeded templates (SEC-03) ──────────────────────────────
// These templates previously hardcoded a live EC2 CitrineOS address into shipped
// source. That both leaked an internal address and aimed every seeded scenario at
// one mutable instance — a 1000-VCN run could later hit whatever occupies that IP.
// Set SEED_CSMS_URL (or SEED_CSMS_HOST) to point templates at your own stack; the
// default is an intentionally non-routable .invalid placeholder so an unconfigured
// deployment fails loudly instead of dialling a stranger.
const SEED_CSMS_HOST = process.env.SEED_CSMS_HOST ?? "citrineos.example.invalid";
const SEED_CSMS_URL = process.env.SEED_CSMS_URL ?? `ws://${SEED_CSMS_HOST}:8092`;

// ─── The in-repo mock CSMS ────────────────────────────────────────────────────
// `npm run mock:csms` → tools/mock_csms_ocpp16j.js on port 9000. This is a
// first-party CSMS that ships with the repo, NOT a stale localhost address: it
// completes the OCPP 1.6J handshake and replies to StartTransaction with a real
// SetChargingProfile. Exactly one template targets it, so a fresh clone has
// something that works before the user has any CSMS of their own.
const MOCK_CSMS_URL = "ws://localhost:9000";

// The mock's default TxProfile is a single period at 16 A, 1 phase
// (tools/mock_csms_ocpp16j.js `buildTxProfile`). At the 240 V NA split-phase
// default that is 16 × 240 / 1000 = 3.84 kW. The Quick Start template asks for
// exactly this, so its bid_fulfillment and sustained_delivery scores reflect the
// platform working rather than a setpoint the mock was never going to honour.
const MOCK_CSMS_SETPOINT_KW = 3.84;

export const TEMPLATES: TemplateSpec[] = [
  // ─── 1. Quick Start — the only template calibrated to a known CSMS ──────────
  {
    name: "Quick Start (Mock CSMS)",
    description:
      `Start here. One VCN against the mock CSMS that ships with this repo. No external CSMS needed. Run "npm run mock:csms" in a second terminal first, then click Run. The scenario asks for ${MOCK_CSMS_SETPOINT_KW} kW because that is the 16 A TxProfile the mock actually dispatches at 240 V, so a healthy install scores green. This is the ONLY template tuned to a specific CSMS; every other one states realistic intent and will report a shortfall if your CSMS under-delivers, which is the point of the tool.`,
    tags: ["template", "quick-start", "mock-csms", "basic"],
    yamlContent: `name: quick_start_mock_csms
version: "1.0.0"
description: >
  Quick Start: 1 VCN against the in-repo mock CSMS.

  Prerequisite (one command, no external stack):
    npm run mock:csms

  The mock replies to StartTransaction with a TxProfile of 16 A / 1 phase.
  At 240 V that is ${MOCK_CSMS_SETPOINT_KW} kW, which is what this scenario requests, so the
  delivered power matches the requested power and the scorecard is green.
  Change the setpoint and the scorecard will correctly report the gap.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "${MOCK_CSMS_URL}"
    meter_values_interval_s: 2
    voltage_v: 240
    phases: 1
    charge_point_vendor: "VCN-BENCH"
    charge_point_model: "VCN-Sim"

vcn_cohort:
  count: 1

model:
  nominal_voltage_v: 240

timeline:
  # program.enroll is what triggers BootNotification — without it the VCN never
  # boots onto the CSMS and interoperability.protocol_conformance_pct scores 0,
  # because BootNotification is one of its three REQUIRED_SENT_ACTIONS.
  - offset_ms: 0
    action: program.enroll
    target: all

  - offset_ms: 5000
    action: control.session.start
    target: all

  - offset_ms: 10000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: ${MOCK_CSMS_SETPOINT_KW}

  - offset_ms: 120000
    action: control.session.stop
    target: all

  - offset_ms: 125000
    action: program.unenroll
    target: all
`,
  },

  // ─── 2. Ramp & physics response ─────────────────────────────────────────────
  {
    name: "Ramp & Physics Response",
    description:
      "One VCN stepping 5 → 10 → 15 → 20 kW at 20-second intervals. Exercises the EV physics model: ramp rate, response latency and dead band are all visible in the run-detail physics chart. Use it to check how quickly your CSMS's dispatched limit is actually reached. Points at SEED_CSMS_URL; set that to your own CSMS. ~2 min.",
    tags: ["template", "ramp", "physics", "compliance"],
    yamlContent: `name: ramp_physics_response
version: "1.0.0"
description: >
  Single VCN stepping through four setpoints, 20 s apart, to expose the EV
  physics response: ramp rate, response latency and dead band.
  Compare the commanded step against the metered curve in the run-detail
  physics chart. The gap between them is the EV's response, not a CSMS fault.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "${SEED_CSMS_URL}"
    meter_values_interval_s: 2
    voltage_v: 240
    phases: 1
    charge_point_vendor: "VCN-BENCH"
    charge_point_model: "VCN-Sim"

vcn_cohort:
  count: 1

model:
  nominal_voltage_v: 240
  physics_sample_interval_ms: 50

timeline:
  # program.enroll triggers BootNotification — required for protocol conformance.
  - offset_ms: 0
    action: program.enroll
    target: all

  - offset_ms: 5000
    action: control.session.start
    target: all

  - offset_ms: 10000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 5

  - offset_ms: 30000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 10

  - offset_ms: 50000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 15

  - offset_ms: 70000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 20

  - offset_ms: 115000
    action: control.session.stop
    target: all

  - offset_ms: 120000
    action: program.unenroll
    target: all
`,
  },

  // ─── 3. Multi-period smart charging ─────────────────────────────────────────
  {
    name: "Multi-Period Smart Charging",
    description:
      "One VCN across three charging periods (11 kW → 8 kW → 15 kW, 60 s each). Checks that a multi-period SetChargingProfile is honoured for its whole schedule, not just its first period, a common CSMS defect. Points at SEED_CSMS_URL. ~3 min.",
    tags: ["template", "multi-period", "profile", "smart-charging"],
    yamlContent: `name: multi_period_smart_charging
version: "1.0.0"
description: >
  Single VCN with three consecutive charging periods of 60 s each.
  A CSMS that applies only the first period of a multi-period
  SetChargingProfile will track period 1 and then diverge. The
  scorecard's bid_fulfillment and sustained_delivery will show it.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "${SEED_CSMS_URL}"
    meter_values_interval_s: 2
    voltage_v: 240
    phases: 1
    charge_point_vendor: "VCN-BENCH"
    charge_point_model: "VCN-Sim"

vcn_cohort:
  count: 1

model:
  nominal_voltage_v: 240

timeline:
  # program.enroll triggers BootNotification — required for protocol conformance.
  - offset_ms: 0
    action: program.enroll
    target: all

  - offset_ms: 5000
    action: control.session.start
    target: all

  - offset_ms: 10000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 11

  - offset_ms: 70000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 8

  - offset_ms: 130000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 15

  - offset_ms: 190000
    action: control.session.stop
    target: all

  - offset_ms: 195000
    action: program.unenroll
    target: all
`,
  },

  // ─── 4. Demand response event (fleet mode) ──────────────────────────────────
  // Built by buildDemandResponseTemplate() below so it carries `builder_mode: fleet`
  // and the per-VCN session blocks the fleet builder expects.

  // ─── 5. Scale test ──────────────────────────────────────────────────────────
  {
    name: "Scale Test — 100 VCN",
    description:
      "100 VCNs enrolling over 30 seconds, each running a 3-minute session at 11 kW. Exercises enrollment throughput and the scheduler under a fleet, without needing the EC2 stack. Points at SEED_CSMS_URL. ~5 min.",
    tags: ["template", "scale", "throughput"],
    runDefaults: { concurrency: 4 },
    yamlContent: `name: scale_test_100vcn
version: "1.0.0"
description: >
  100 VCNs, staggered enrollment over 30 s, 3-minute sessions at 11 kW.

  enroll_window_ms is [0, 30000] — a real stagger. Set it to 0 and raise
  --concurrency if you want to measure the handshake ceiling instead:
  concurrency only helps when enrollment is NOT staggered, because a stagger
  dispatches VCNs sequentially and the semaphore never sees more than one
  in-flight.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "${SEED_CSMS_URL}"
    call_timeout_ms: 30000
    idTag: "VCN-BENCH_TAG_001"
    perVcnIdTag: true
    meter_values_interval_s: 5
    voltage_v: 240
    phases: 1
    charge_point_vendor: "VCN-BENCH"
    charge_point_model: "VCN-Sim"

vcn_cohort:
  count: 100

model:
  nominal_voltage_v: 240

generators:
  - type: staggered_enroll_all
    enroll_window_ms: [0, 30000]

  - type: staggered_control_sessions
    target: all
    start_window_ms: [35000, 65000]
    stop_window_ms: [245000, 275000]
    session_id_prefix: "scale_"

  - type: setpoint_sequence
    target: all
    setpoints:
      - at_ms: 70000
        setpoint_kw: 11

  - type: program_unenroll_all
    at_ms: 290000
`,
  },

  // ─── 6. Aggressive curtailment, 1000 VCN ────────────────────────────────────
  {
    name: "Aggressive Curtailment — 1000 VCN",
    description:
      "The scale demo of record: 1,000 VCNs against CitrineOS + Opti-VGI with a 2,520 kW site limit (3.05× oversubscription), so the site limit must bind and Opti-VGI must curtail. Needs an external CitrineOS + Opti-VGI stack with the VCNs pre-registered. Set SEED_CSMS_URL, or override the endpoint at launch. ~22 min.",
    tags: ["template", "demo", "curtailment", "scale", "opti-vgi"],
    runDefaults: { concurrency: 4, csmsUrl: SEED_CSMS_URL },
    yamlContent: `name: aggressive_curtailment_1000vcn
version: "1.1.0"
description: >
  Aggressive curtailment: 1000 VCNs, 2520 kW site cap (3.05x oversubscription).
  Requires a CitrineOS + Opti-VGI stack with these VCNs pre-registered; Opti-VGI
  only manages stations it already knows about, so unregistered VCNs run
  uncurtailed and the run will look compliant when it is not.
  Total run time: ~22 min. CitrineOS processes ~100 StartTransactions/min, so
  sessions are spread over 10 min to stay under that ceiling without AMQP
  backpressure.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "${SEED_CSMS_URL}"
    call_timeout_ms: 30000
    idTag: "VCN-BENCH_TAG_001"
    perVcnIdTag: true
    skipScpWait: true
    voltage_v: 240
    phases: 1
    charge_point_vendor: "VCN-BENCH"
    charge_point_model: "VCN_ScaleDemo"

vcn_cohort:
  count: 1000

model:
  nominal_voltage_v: 240

generators:
  # Phase 1: Stations boot and join the OCPP network staggered over 30s.
  - type: staggered_enroll_all
    enroll_window_ms: [0, 30000]

  # Phase 2: Sessions spread over 10 min — matches CitrineOS ~100 StartTx/min ceiling.
  # Last session starts t=660s, runs 10 min, stops t=1260s.
  - type: staggered_control_sessions
    target: all
    start_window_ms: [60000, 660000]
    stop_window_ms: [660000, 1260000]
    session_id_prefix: "demo_"

  - type: ev_charge_profile
    target: all
    ev_model: "Volkswagen_ID4_2023"
    evse_type: "L2-240-32"
    initial_soc: 0.20
    target_soc: 0.80
    sample_interval_ms: 10000
    session_duration_ms: 600000
    base_offset_ms: 60000

  - type: program_unenroll_all
    at_ms: 1320000

assertions:
  timing_fidelity:
    p95_threshold_ms: 5000
    max_threshold_ms: 15000
`,
  },

  // Fleet-mode template (Plan 15-11 shape, retained through the v1.6 cull).
  buildDemandResponseTemplate(),
];

/**
 * Seed the pre-built scenario templates in TEMPLATES into storage.
 *
 * Matched by name. Existing template -> updateScenario (description, yamlContent, tags,
 * and runDefaults when present are overwritten). New template -> createScenario.
 * Finally, any isTemplate row whose name is no longer in TEMPLATES is deleted.
 *
 * This is an upsert plus a reconcile. It is safe to re-run, but it is NOT
 * non-destructive: local edits to a template sharing a TEMPLATES name are lost on
 * the next seed, and a template retired from TEMPLATES is removed from the org.
 * Both behaviours are deliberate — before v1.6 there was no delete pass, so every
 * retired template lingered in every org that had ever been seeded.
 *
 * @param storage - IStorage instance
 * @param orgId - Organization ID to associate templates with
 * @param userId - User ID to associate templates with
 */
export async function seedTemplates(
  storage: IStorage,
  orgId: string,
  userId: string,
): Promise<void> {
  // Page through existing templates. The old code passed a flat `limit: 100`; an
  // org holding more than that would hide rows from the map, so seeding would
  // re-create them as duplicates AND the reconcile pass below would never see them.
  // `limit` is clamped to 100 by listScenarios, and `page` is 1-based.
  const existingByName = new Map<string, { id: string; name: string }>();
  const PAGE_SIZE = 100;
  for (let page = 1; ; page++) {
    const res = await storage.listScenarios({
      orgId,
      isTemplate: true,
      limit: PAGE_SIZE,
      page,
    });
    for (const s of res.scenarios) existingByName.set(s.name, s);
    if (res.scenarios.length < PAGE_SIZE || existingByName.size >= res.total) break;
  }

  const wanted = new Set(TEMPLATES.map((t) => t.name));

  for (const template of TEMPLATES) {
    const existing = existingByName.get(template.name);
    if (existing) {
      await storage.updateScenario(existing.id, {
        description: template.description,
        yamlContent: template.yamlContent,
        tags: template.tags,
        ...(template.runDefaults !== undefined ? { runDefaults: template.runDefaults } : {}),
      });
    } else {
      await storage.createScenario({
        name: template.name,
        description: template.description,
        yamlContent: template.yamlContent,
        tags: template.tags,
        isTemplate: true,
        orgId,
        userId,
        ...(template.runDefaults !== undefined ? { runDefaults: template.runDefaults } : {}),
      });
    }
  }

  // Reconcile: retire template rows this build no longer ships. Scoped to
  // isTemplate rows in this org — a user's own saved scenarios are isTemplate:false
  // and are never listed here, so they cannot be caught by this.
  for (const [name, row] of existingByName) {
    if (wanted.has(name)) continue;
    await retireTemplate(storage, row.id, name);
  }
}

/**
 * Retire a template that this build no longer ships.
 *
 * DEMOTE, never delete. The row is flipped to `isTemplate: false`, which achieves
 * the actual goal — it leaves the template picker — while destroying nothing. It
 * reappears among the user's own scenarios, where deleting it is their decision
 * rather than a silent consequence of upgrading.
 *
 * Two reasons it works this way:
 *
 *  1. Deleting outright is not safe. A scenario that has been RUN is referenced by
 *     `runs.scenario_id`, so the delete raises Postgres 23503 — and because this
 *     runs from `ensureTemplatesSeeded` during boot, the first encounter with a
 *     real database took the whole server down. MemStorage has no foreign keys, so
 *     the unit tests were perfectly happy.
 *  2. Even when a delete WOULD succeed, a boot-time delete against a live database
 *     is the wrong default. Upgrading should not be able to remove a user's rows.
 *
 * Nothing here may throw: template seeding is not important enough to stop a
 * server from starting.
 */
async function retireTemplate(storage: IStorage, id: string, name: string): Promise<void> {
  try {
    await storage.updateScenario(id, { isTemplate: false });
    console.log(
      `[seed-templates] retired template "${name}" — moved out of the template list. ` +
        `It is now an ordinary scenario and was not deleted.`,
    );
  } catch (err) {
    console.warn(`[seed-templates] could not retire template "${name}":`, err);
  }
}


// ─── Fleet-mode template construction (Plan 15-11) ───────────────────────────

interface SessionBlock {
  offset_ms: number;
  duration_ms: number;
  target: string;
}

interface ProgramBlock {
  offset_ms: number;
  action: "program.enroll" | "program.unenroll";
}

interface EnvelopeBlock {
  offset_ms: number;
  duration_ms: number;
  max_kw: number;
}

/**
 * Build a fleet-mode scenario YAML matching what builderStateToYaml emits
 * for fleet-authored scenarios (see client/src/lib/scenarioBuilder.ts).
 *
 * The shape carries the Plan 15-07 `builder_mode: fleet` top-level key
 * so detectBuilderMode resolves to 'fleet' on load, and each session.start
 * block carries an explicit `duration_ms` arg so computeSmartSpans tags
 * the block with `blockKind: 'duration'` (FLEET-03 round-trip safety).
 *
 * v1.6: this used to emit no `model` block at all, so every fleet template it
 * produced threw in bridge.ts on Run. It now emits `nominal_voltage_v` and takes
 * the CSMS URL from the caller instead of hardcoding one.
 */
function buildFleetTemplateYaml(spec: {
  name: string;
  description: string;
  count: number;
  csmsUrl: string;
  nominalVoltageV: number;
  sessions: SessionBlock[];
  programBlocks?: ProgramBlock[];
  envelopeBlocks?: EnvelopeBlock[];
}): string {
  const timeline: Array<Record<string, unknown>> = [];

  // Envelope blocks first by offset, then programs, then sessions — but we sort
  // the whole list by offset_ms below for stable, builder-compatible output.
  for (const e of spec.envelopeBlocks ?? []) {
    timeline.push({
      offset_ms: e.offset_ms,
      duration_ms: e.duration_ms,
      action: "control.envelope",
      target: "all",
      params: { max_kw: e.max_kw, min_kw: 0, duration_ms: e.duration_ms },
    });
  }

  for (const p of spec.programBlocks ?? []) {
    timeline.push({
      offset_ms: p.offset_ms,
      duration_ms: 0,
      action: p.action,
      target: "all",
    });
  }

  for (const s of spec.sessions) {
    timeline.push({
      offset_ms: s.offset_ms,
      duration_ms: s.duration_ms,
      action: "control.session.start",
      target: s.target,
      params: { duration_ms: s.duration_ms },
    });
  }

  // Sort by offset_ms ascending for canonical ordering
  timeline.sort((a, b) => (a.offset_ms as number) - (b.offset_ms as number));

  const doc: Record<string, unknown> = {
    name: spec.name,
    builder_mode: "fleet",
    version: "1.0",
    description: spec.description,
    adapter: {
      type: "ocpp16j",
      options: {
        cbid_prefix: "VCN-BENCH",
        csms_url: spec.csmsUrl,
        meter_values_interval_s: 2,
      },
    },
    vcn_cohort: {
      count: spec.count,
      config: {},
    },
    model: {
      nominal_voltage_v: spec.nominalVoltageV,
    },
    timeline,
  };

  return yamlStringify(doc);
}

/**
 * Demand Response Event — 30 VCNs, one DR window, ~10 minutes of wall clock.
 *
 * Three things were wrong with this scenario before v1.6:
 *
 *  1. It used absolute time-of-day offsets — arrivals between 12:00 and 14:00,
 *     enroll at 13:00 — which made it a 19-hour wall-clock run.
 *  2. Its envelope block sat at 13:30 while the description said the DR window
 *     opened at 13:00.
 *  3. `program.enroll` fired at 13:00, an hour AFTER the first session started.
 *     In this codebase `program.enroll` is what triggers BootNotification
 *     (`adapters/ocpp16j/index.ts:480`), so the fleet was opening transactions
 *     before it had booted onto the CSMS.
 *
 * All three are fixed: offsets are relative to run start, enroll comes first, and
 * the envelope sits inside the enrolled window.
 */
function buildDemandResponseTemplate(): TemplateSpec {
  const rng = mulberry32(0xDDDD);
  const FLEET_COUNT = 30;
  const ENROLL_AT_MS = 0; // fleet boots onto the CSMS before anything else
  const ARRIVAL_START_MS = 10_000; // first EV plugs in at t+10 s
  const ARRIVAL_WINDOW_MS = 90_000; // all 30 are plugged in by t+100 s
  const SESSION_MS = 480_000; // 8-minute sessions -> last one ends ~t+580 s
  const DR_START_MS = 180_000; // DR window opens at t+3 min, fleet fully charging
  const DR_DURATION_MS = 180_000; // and holds for 3 min
  const UNENROLL_AT_MS = 600_000; // t+10 min, after every session has stopped

  const sessions: SessionBlock[] = [];
  for (let i = 0; i < FLEET_COUNT; i++) {
    sessions.push({
      offset_ms: ARRIVAL_START_MS + Math.floor(rng() * ARRIVAL_WINDOW_MS),
      duration_ms: SESSION_MS,
      target: `vcn_${i}`,
    });
  }

  // Cut the fleet to 50% of nominal demand for the DR window. ~11 kW per VCN.
  const fleetNominalKw = FLEET_COUNT * 11;
  const drEnvelopeKw = Math.floor(fleetNominalKw / 2);

  return {
    name: "Demand Response Event",
    description:
      `${FLEET_COUNT} EVs plug in over 90 seconds, then a demand-response window cuts the fleet envelope to ${drEnvelopeKw} kW (50% of the ~${fleetNominalKw} kW it would otherwise draw) for 3 minutes before releasing it. Tests whether your CSMS compresses the fleet into a DR envelope and lets it recover afterwards. Fleet-mode scenario; opens in the fleet builder. Points at SEED_CSMS_URL. ~10 min.`,
    tags: ["template", "fleet", "demand-response", "curtailment"],
    yamlContent: buildFleetTemplateYaml({
      name: "Demand Response Event",
      description:
        `${FLEET_COUNT}-VCN fleet with a 3-minute, ${drEnvelopeKw} kW DR envelope (50% of nominal). Enroll at t+0, EVs arrive t+10 s to t+100 s, DR window t+3 min to t+6 min, sessions end by t+9.7 min, unenroll at t+10 min.`,
      count: FLEET_COUNT,
      csmsUrl: SEED_CSMS_URL,
      nominalVoltageV: 240,
      sessions,
      programBlocks: [
        { offset_ms: ENROLL_AT_MS, action: "program.enroll" },
        { offset_ms: UNENROLL_AT_MS, action: "program.unenroll" },
      ],
      envelopeBlocks: [
        {
          offset_ms: DR_START_MS,
          duration_ms: DR_DURATION_MS,
          max_kw: drEnvelopeKw,
        },
      ],
    }),
  };
}
