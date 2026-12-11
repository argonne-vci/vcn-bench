// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Unit tests for the TEMPLATES array in seed-templates.ts.
 *
 * Rewritten in v1.6 (Phase 38). The previous version asserted per-template trivia
 * for the three Plan 15-11 fleet templates — arrival windows, envelope durations,
 * exact session counts — and asserted `toHaveLength(13)`. None of that caught the
 * defect that actually mattered: eight of those thirteen templates omitted
 * `model.nominal_voltage_v`, so `server/bridge.ts` threw the moment a user clicked
 * Run and the very first thing a new user did produced a `failed` run.
 *
 * These tests are therefore invariant-shaped, not template-shaped. Every one of
 * them would have failed on the pre-v1.6 array. Adding a template means satisfying
 * the invariants, not adding a test.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import YAML from "yaml";
// @ts-expect-error - JS module without .d.ts
import { validateScenario } from "../scenario/validator.js";
import { NOMINAL_VOLTAGES } from "../shared/voltage.js";
import { MemStorage } from "./storage.js";
import { TEMPLATES, seedTemplates } from "./seed-templates.js";

/** The template targeting the in-repo mock CSMS (`npm run mock:csms`). */
const MOCK_CSMS_TEMPLATE = "Quick Start (Mock CSMS)";
const MOCK_CSMS_URL = "ws://localhost:9000";

/** No seeded template may take longer than this much wall clock. */
const MAX_TEMPLATE_RUNTIME_MS = 25 * 60 * 1000; // 25 min

interface ParsedTemplate {
  name: string;
  doc: any;
}

const parsed: ParsedTemplate[] = TEMPLATES.map((t) => ({
  name: t.name,
  doc: YAML.parse(t.yamlContent),
}));

function forEachTemplate(fn: (p: ParsedTemplate) => void) {
  for (const p of parsed) fn(p);
}

describe("TEMPLATES — set shape", () => {
  it("ships exactly the six curated templates, with no duplicate names", () => {
    const names = TEMPLATES.map((t) => t.name);
    expect(new Set(names).size, "duplicate template names").toBe(names.length);
    expect(names.sort()).toEqual(
      [
        "Aggressive Curtailment — 1000 VCN",
        "Demand Response Event",
        "Multi-Period Smart Charging",
        "Quick Start (Mock CSMS)",
        "Ramp & Physics Response",
        "Scale Test — 100 VCN",
      ].sort(),
    );
  });

  it("every template carries the 'template' tag and a description of real substance", () => {
    for (const t of TEMPLATES) {
      expect(t.tags, `${t.name} tags`).toContain("template");
      expect(t.description.length, `${t.name} description too short`).toBeGreaterThanOrEqual(40);
    }
  });
});

describe("TEMPLATES — every template can actually run", () => {
  /**
   * THE regression guard for Phase 38. `server/bridge.ts` throws
   * "Scenario is missing model.nominal_voltage_v" before a run starts when this is
   * absent or outside NOMINAL_VOLTAGES, and the check is unconditional — a
   * stub-adapter scenario is not exempt. Eight of thirteen pre-v1.6 templates
   * failed here.
   */
  it("declares model.nominal_voltage_v, within NOMINAL_VOLTAGES", () => {
    forEachTemplate(({ name, doc }) => {
      const v = doc?.model?.nominal_voltage_v;
      expect(v, `${name} is missing model.nominal_voltage_v`).toBeDefined();
      expect(
        NOMINAL_VOLTAGES,
        `${name} declares ${v} V, which bridge.ts will reject`,
      ).toContain(v);
    });
  });

  it("parses as YAML and passes scenario/validator.js with zero errors", () => {
    forEachTemplate(({ name, doc }) => {
      const { valid, errors } = validateScenario(doc);
      expect(valid, `${name} failed validation: ${JSON.stringify(errors)}`).toBe(true);
      expect(errors).toEqual([]);
    });
  });

  it("uses the ocpp16j adapter with a ws:// or wss:// endpoint", () => {
    forEachTemplate(({ name, doc }) => {
      expect(doc?.adapter?.type, `${name} adapter.type`).toBe("ocpp16j");
      const url = doc?.adapter?.options?.csms_url;
      expect(url, `${name} has no csms_url`).toBeTruthy();
      expect(url, `${name} csms_url is not a websocket URL: ${url}`).toMatch(/^wss?:\/\//);
    });
  });

  /**
   * `program.enroll` is what triggers BootNotification
   * (`adapters/ocpp16j/index.ts:480`). A template that opens a session without
   * enrolling first never boots onto the CSMS, and
   * `interoperability.protocol_conformance_pct` scores 0 because BootNotification
   * is one of its three REQUIRED_SENT_ACTIONS. Every pre-v1.6 timeline template
   * had this bug, including the fleet-mode Demand Response Event, which enrolled a
   * full hour after its first session started.
   */
  it("enrolls before opening its first session", () => {
    forEachTemplate(({ name, doc }) => {
      const timeline = doc?.timeline as Array<any> | undefined;
      if (timeline) {
        const firstEnroll = timeline
          .filter((e) => e.action === "program.enroll")
          .map((e) => e.offset_ms as number)
          .sort((a, b) => a - b)[0];
        const firstStart = timeline
          .filter((e) => e.action === "control.session.start")
          .map((e) => e.offset_ms as number)
          .sort((a, b) => a - b)[0];
        if (firstStart === undefined) return; // no sessions, nothing to order
        expect(firstEnroll, `${name} opens a session but never enrolls`).toBeDefined();
        expect(
          firstEnroll,
          `${name} enrolls at ${firstEnroll}ms but starts a session at ${firstStart}ms`,
        ).toBeLessThanOrEqual(firstStart);
        return;
      }

      // Generator-based templates: the enroll generator must precede the session one.
      const gens = (doc?.generators ?? []) as Array<any>;
      const enrollIdx = gens.findIndex((g) => String(g.type).includes("enroll"));
      const sessionIdx = gens.findIndex((g) => g.type === "staggered_control_sessions");
      if (sessionIdx === -1) return;
      expect(enrollIdx, `${name} has sessions but no enroll generator`).toBeGreaterThanOrEqual(0);
      expect(
        enrollIdx,
        `${name} lists its session generator before its enroll generator`,
      ).toBeLessThan(sessionIdx);
    });
  });

  /**
   * Three pre-v1.6 templates ran for 19 to 24 hours of real wall clock because
   * their fleet offsets were absolute times of day.
   */
  it("finishes within the wall-clock ceiling", () => {
    forEachTemplate(({ name, doc }) => {
      const offsets: number[] = [];
      for (const e of (doc?.timeline ?? []) as Array<any>) {
        const dur = Number(e?.params?.duration_ms ?? e?.duration_ms ?? 0);
        offsets.push(Number(e.offset_ms ?? 0) + (Number.isFinite(dur) ? dur : 0));
      }
      for (const g of (doc?.generators ?? []) as Array<any>) {
        for (const key of ["at_ms", "base_offset_ms", "session_duration_ms"]) {
          if (typeof g[key] === "number") offsets.push(g[key]);
        }
        for (const key of ["enroll_window_ms", "start_window_ms", "stop_window_ms"]) {
          const w = g[key];
          if (Array.isArray(w)) offsets.push(...w.map(Number));
          else if (typeof w === "number") offsets.push(w);
        }
      }
      const span = offsets.length ? Math.max(...offsets) : 0;
      expect(
        span,
        `${name} spans ${(span / 60000).toFixed(1)} min, over the ${MAX_TEMPLATE_RUNTIME_MS / 60000} min ceiling`,
      ).toBeLessThanOrEqual(MAX_TEMPLATE_RUNTIME_MS);
    });
  });
});

describe("TEMPLATES — CSMS targeting", () => {
  it("points exactly one template at the in-repo mock CSMS", () => {
    const onMock = parsed.filter((p) => p.doc?.adapter?.options?.csms_url === MOCK_CSMS_URL);
    expect(onMock.map((p) => p.name)).toEqual([MOCK_CSMS_TEMPLATE]);
  });

  it("gives every other template the configured SEED_CSMS_URL", () => {
    const expected =
      process.env.SEED_CSMS_URL ??
      `ws://${process.env.SEED_CSMS_HOST ?? "citrineos.example.invalid"}:8092`;
    for (const p of parsed) {
      if (p.name === MOCK_CSMS_TEMPLATE) continue;
      expect(p.doc.adapter.options.csms_url, `${p.name} csms_url`).toBe(expected);
    }
  });

  /**
   * SEC-07. A live third-party production CSMS hostname was hardcoded in shipped
   * scenario YAML. Templates are the highest-traffic place for that to recur.
   */
  it("leaks no live third-party CSMS hostname", () => {
    for (const t of TEMPLATES) {
      expect(t.yamlContent, `${t.name} leaks a live hostname`).not.toMatch(/evrest-anl\.com/i);
      expect(t.yamlContent + t.description).not.toMatch(/REPLACE_WITH_EC2_IP/);
    }
  });
});

describe("TEMPLATES — Demand Response Event keeps its fleet-mode shape", () => {
  const dr = parsed.find((p) => p.name === "Demand Response Event")!;

  it("is fleet-authored with 30 per-VCN session blocks carrying duration_ms", () => {
    expect(dr.doc.builder_mode).toBe("fleet");
    expect(dr.doc.vcn_cohort.count).toBe(30);
    const starts = dr.doc.timeline.filter((e: any) => e.action === "control.session.start");
    expect(starts.length).toBe(30);
    for (const s of starts) expect(s.params?.duration_ms).toBeGreaterThan(0);
  });

  it("brackets a single DR envelope between one enroll and one unenroll", () => {
    const at = (action: string) =>
      dr.doc.timeline.filter((e: any) => e.action === action).map((e: any) => e.offset_ms);
    const enroll = at("program.enroll");
    const unenroll = at("program.unenroll");
    const envelopes = dr.doc.timeline.filter((e: any) => e.action === "control.envelope");

    expect(enroll.length).toBe(1);
    expect(unenroll.length).toBe(1);
    expect(envelopes.length).toBe(1);

    const env = envelopes[0];
    expect(env.params.max_kw).toBeGreaterThan(0);
    // The envelope must sit inside the enrolled window — the pre-v1.6 version put
    // it 30 min after enroll while its prose claimed otherwise.
    expect(env.offset_ms).toBeGreaterThanOrEqual(enroll[0]);
    expect(env.offset_ms + env.params.duration_ms).toBeLessThanOrEqual(unenroll[0]);
  });
});

describe("seedTemplates retirement demotes and never deletes", () => {
  /**
   * Retirement demotes a template to `isTemplate: false` rather than deleting it.
   *
   * The delete-when-unreferenced version of this shipped briefly and was wrong
   * twice over. A scenario that has been RUN is referenced by `runs.scenario_id`,
   * so the delete raised Postgres 23503 and — because seeding happens during boot
   * — took the whole server down the first time it met a real database. MemStorage
   * has no foreign keys, so the unit tests were perfectly happy. And even where a
   * delete would have succeeded, removing a user's rows as a silent side effect of
   * upgrading is not a defensible default.
   *
   * These use a hand-rolled stub rather than MemStorage because the behaviour
   * under test is what the seeder DOES to the store, not what the store returns.
   */
  function stubStorage() {
    const deletes: string[] = [];
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const created: string[] = [];
    const storage = {
      async listScenarios() {
        return { scenarios: [{ id: "retired-1", name: "Gone In v1.6" }], total: 1 };
      },
      async updateScenario(id: string, patch: Record<string, unknown>) {
        updates.push({ id, patch });
        return { id };
      },
      async createScenario(s: { name: string }) {
        created.push(s.name);
        return { id: `new-${created.length}` };
      },
      async deleteScenario(id: string) {
        deletes.push(id);
        return true;
      },
    };
    return { storage, deletes, updates, created };
  }

  it("demotes a retired template instead of deleting it", async () => {
    const { storage, updates } = stubStorage();
    await seedTemplates(storage as any, "org", "user");
    expect(updates.find((u) => u.id === "retired-1")?.patch).toEqual({ isTemplate: false });
  });

  it("never calls deleteScenario at all — boot must not destroy rows", async () => {
    const { storage, deletes } = stubStorage();
    await seedTemplates(storage as any, "org", "user");
    expect(deletes).toEqual([]);
  });

  it("does not throw when the store refuses the demotion", async () => {
    // Seeding runs during boot. It must return rather than take the server down.
    const { storage } = stubStorage();
    storage.updateScenario = async (id: string) => {
      if (id === "retired-1") throw new Error("refused");
      return { id };
    };
    await expect(seedTemplates(storage as any, "org", "user")).resolves.toBeUndefined();
  });

  it("seeds the full TEMPLATES set regardless of what happens during retirement", async () => {
    const { storage, created } = stubStorage();
    storage.updateScenario = async (id: string) => {
      if (id === "retired-1") throw new Error("refused");
      return { id };
    };
    await seedTemplates(storage as any, "org", "user");
    expect(created.sort()).toEqual(TEMPLATES.map((t) => t.name).sort());
  });

  it("leaves templates that ARE in TEMPLATES alone", async () => {
    const keeper = TEMPLATES[0].name;
    const { storage, updates } = stubStorage();
    storage.listScenarios = async () => ({
      scenarios: [
        { id: "keep-1", name: keeper },
        { id: "retired-1", name: "Gone In v1.6" },
      ],
      total: 2,
    });
    await seedTemplates(storage as any, "org", "user");
    // The keeper is updated with content, never demoted.
    const keepPatch = updates.find((u) => u.id === "keep-1")?.patch ?? {};
    expect(keepPatch).not.toHaveProperty("isTemplate");
    expect(keepPatch).toHaveProperty("yamlContent");
  });
});

/**
 * VOLT-06 — the boot-time template upsert must never rewrite a user-owned scenario.
 *
 * Why this exists: a partner CSMS scenario is imported as a user-owned row (`isTemplate:
 * false`) carrying its own `csms_url`. `server/index.ts` runs `seedTemplates()` on
 * every boot when `ADMIN_USER` is set, and that pass OVERWRITES `yamlContent` on any
 * row it finds — replacing the endpoint with `SEED_CSMS_URL`, whose default is a
 * non-routable `.invalid` placeholder (`server/seed-templates.ts:58-59`). The only
 * thing separating a user's row from that overwrite is the
 * `listScenarios({ isTemplate: true })` scope at `server/seed-templates.ts:446-457`.
 * These tests pin that scope so a future refactor cannot quietly widen it.
 *
 * Provenance: D-14, proposed by a Chief of Staff agent and AMENDED by the human
 * operator on 2026-09-23 — this automated seeding-path test is VOLT-06's ONLY
 * completion gate. The Chief of Staff agent's original proposal additionally
 * required a one-time manual Postgres restart check as a gate; the operator
 * overruled that.
 *
 * SCOPE OF PROOF — read before citing this suite. It runs against `MemStorage`, in
 * memory, with no database. It is NOT evidence for the Postgres code path. This
 * project has a recorded incident where a boot-time change passed every `MemStorage`
 * test and then crashed the live server on Postgres `23503`, because `MemStorage`
 * models no foreign keys.
 */
describe("seedTemplates leaves user-owned scenarios alone (VOLT-06)", () => {
  const ORG = "00000000-0000-0000-0000-0000000000aa";
  const USER = "00000000-0000-0000-0000-0000000000bb";

  /**
   * A partner-CSMS-shaped scenario: the endpoint is `wss://<host>/<org_code>` and the
   * adapter resolves each VCN's charge box identity onto the end of it.
   *
   * The host is a reserved-for-documentation `.invalid` placeholder, matching the
   * convention `SEED_CSMS_HOST` already uses (`server/seed-templates.ts:58`). A real
   * vendor domain here would be committed source and would trip the SEC-08
   * disclosure guard.
   */
  const USER_YAML = [
    "name: partner-smoke",
    "model:",
    "  nominal_voltage_v: 240",
    "adapter:",
    "  type: ocpp16j",
    "  options:",
    "    csms_url: wss://ocpp.partner.example.invalid/ORGCODE",
    "    auth: basic",
    "vcn_cohort:",
    "  count: 6",
    "",
  ].join("\n");

  /** A sentinel no template and no fixture contains, so a hit is unambiguous. */
  const SENTINEL_URL = "ws://seed-sentinel.example.invalid:9999";

  let savedSeedCsmsUrl: string | undefined;

  beforeEach(() => {
    savedSeedCsmsUrl = process.env.SEED_CSMS_URL;
  });

  afterEach(() => {
    // Restore explicitly — Vitest's `pool: 'forks'` isolates files, not tests
    // within a file, so a leaked mutation would reach every sibling test here.
    if (savedSeedCsmsUrl === undefined) delete process.env.SEED_CSMS_URL;
    else process.env.SEED_CSMS_URL = savedSeedCsmsUrl;
  });

  async function createUserOwned(storage: MemStorage, name: string) {
    return storage.createScenario({
      name,
      description: "Imported partner scenario — user owned",
      yamlContent: USER_YAML,
      tags: ["partner"],
      isTemplate: false,
      orgId: ORG,
      userId: USER,
    });
  }

  it("leaves a user-owned row's yamlContent byte-identical after a seed run", async () => {
    const storage = new MemStorage();
    const row = await createUserOwned(storage, "Partner CSMS Smoke (6 VCN)");

    await seedTemplates(storage, ORG, USER);

    const after = await storage.getScenario(row.id);
    expect(after, "the user-owned row vanished").toBeDefined();
    expect(after!.yamlContent).toBe(USER_YAML);
    expect(after!.name).toBe("Partner CSMS Smoke (6 VCN)");
    expect(after!.description).toBe(row.description);
  });

  it("leaves the row isTemplate:false — the reconcile pass does not demote or re-key it", async () => {
    const storage = new MemStorage();
    const row = await createUserOwned(storage, "Partner CSMS Smoke (6 VCN)");

    await seedTemplates(storage, ORG, USER);

    const after = await storage.getScenario(row.id);
    expect(after!.isTemplate).toBe(false);
    expect(after!.id).toBe(row.id);
  });

  it("does not let a SEED_CSMS_URL sentinel reach the user-owned row", async () => {
    // NOTE — do not over-read this test. `SEED_CSMS_URL` is captured once at module
    // load (`server/seed-templates.ts:59`), so setting it here cannot change the
    // already-built TEMPLATES strings. What this pins is the property that matters
    // for VOLT-06: whatever endpoint the seed pass is configured with, none of it
    // lands in a user-owned row. It is not a test of env-var late binding.
    process.env.SEED_CSMS_URL = SENTINEL_URL;

    const storage = new MemStorage();
    const row = await createUserOwned(storage, "Partner CSMS Smoke (6 VCN)");

    await seedTemplates(storage, ORG, USER);

    const after = await storage.getScenario(row.id);
    expect(after!.yamlContent).not.toContain(SENTINEL_URL);
    expect(after!.yamlContent).toContain("ocpp.partner.example.invalid");
  });

  /**
   * Name-collision case — and the edge assumption this plan flagged as unresolved:
   * whether a `(orgId, name)` uniqueness constraint exists in Postgres that
   * `MemStorage` does not model, which would make the in-memory result below
   * misleading.
   *
   * CLOSED, with evidence read this session: NO such constraint exists. The
   * `scenarios` table is defined at `shared/schema.ts:49-80` and declares no unique
   * index and no unique column on `name` or `(org_id, name)`. Its only index is
   * `scenarios_org_id_yaml_hash_idx` on `(org_id, yaml_hash)` at
   * `shared/schema.ts:79`, explicitly commented "Not unique" at
   * `shared/schema.ts:76-78`; `migrations/0005_scenario_yaml_hash.sql:21` says the
   * same. `MemStorage.createScenario` (`server/storage.ts:254-274`) models no
   * uniqueness either — it keys on a fresh `randomUUID()` and never inspects `name`.
   * So on this axis the two implementations agree, and the flagged assumption is
   * resolved rather than carried forward.
   *
   * NON-BLOCKING, and deliberately not an acceptance criterion: the finding above
   * covers the constraint only. This whole suite still runs in memory and never
   * executes the Postgres code path, so end-to-end confirmation would need a real
   * server restart against a database. That is worth doing opportunistically from
   * the main checkout (which has an `.env`), but per D-14 as amended by the human
   * operator on 2026-09-23 it is NOT a Phase 43 completion gate and nothing may be
   * held open waiting for it.
   *
   * Do not "fix" anything here with a schema push. The project rule is a
   * hand-written `migrations/NNNN_*.sql` registered in `migrations/meta/_journal.json`
   * and applied by `runMigrations()` at boot — `npm run db:push` offers to DROP the
   * `session` table and logs every user out.
   */
  it("does not rewrite a user-owned row whose name collides with a shipped template", async () => {
    const collidingName = TEMPLATES[0].name;
    const storage = new MemStorage();
    const row = await createUserOwned(storage, collidingName);

    await seedTemplates(storage, ORG, USER);

    const after = await storage.getScenario(row.id);
    expect(after!.yamlContent).toBe(USER_YAML);
    expect(after!.isTemplate).toBe(false);

    // The shipped template exists alongside it as its own, separate row.
    const templateRows = (
      await storage.listScenarios({ orgId: ORG, isTemplate: true, limit: 100, page: 1 })
    ).scenarios.filter((s) => s.name === collidingName);
    expect(templateRows).toHaveLength(1);
    expect(templateRows[0].id).not.toBe(row.id);
    expect(templateRows[0].yamlContent).toBe(TEMPLATES[0].yamlContent);
  });

  /**
   * CONTROL — load-bearing. Without it every assertion above would still pass if
   * `seedTemplates()` were accidentally reduced to a no-op, so they would prove
   * nothing about the `isTemplate` scoping. Project memory records shipping a bug
   * behind exactly that kind of circular proof: exercise the guard, not the outcome.
   */
  it("DOES rewrite an isTemplate:true row of the same name — the tests above have teeth", async () => {
    const collidingName = TEMPLATES[0].name;
    const storage = new MemStorage();
    const row = await storage.createScenario({
      name: collidingName,
      description: "locally edited template",
      yamlContent: USER_YAML,
      tags: ["template"],
      isTemplate: true,
      orgId: ORG,
      userId: USER,
    });

    await seedTemplates(storage, ORG, USER);

    const after = await storage.getScenario(row.id);
    expect(after!.yamlContent).not.toBe(USER_YAML);
    expect(after!.yamlContent).toBe(TEMPLATES[0].yamlContent);
  });
});
