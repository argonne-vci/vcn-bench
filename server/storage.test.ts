// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeEach } from "vitest";
import { createRunRequestSchema } from "@shared/schema";
import { MemStorage, RUN_SORT_COLUMNS, isRunSortColumn } from "./storage.js";

// ---- createRunRequestSchema tests ----

describe("createRunRequestSchema", () => {
  it("validates { scenario: 'basic_session' } as valid", () => {
    const result = createRunRequestSchema.safeParse({ scenario: "basic_session" });
    expect(result.success).toBe(true);
  });

  it("rejects {} (missing scenario)", () => {
    const result = createRunRequestSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects { scenario: '' } (empty string)", () => {
    const result = createRunRequestSchema.safeParse({ scenario: "" });
    expect(result.success).toBe(false);
  });

  it("validates all optional fields", () => {
    const result = createRunRequestSchema.safeParse({
      scenario: "test",
      vcnCount: 5,
      csmsUrl: "ws://localhost:9000",
      seed: 42,
      sampleIntervalMs: 50,
    });
    expect(result.success).toBe(true);
  });

  it("rejects negative vcnCount", () => {
    const result = createRunRequestSchema.safeParse({ scenario: "test", vcnCount: -1 });
    expect(result.success).toBe(false);
  });

  // `clockMode`/`clockSpeed` were removed from the schema on 2026-09-10 with accelerated time
  // mode. There is deliberately no replacement test: Zod strips unknown keys by default, so a
  // stray `clockMode` in a request body is now ignored rather than rejected, and asserting
  // `success === true` on it would pass for any removed field — a test that cannot fail.
});

// ---- MemStorage run CRUD tests ----

describe("MemStorage run CRUD", () => {
  let storage: MemStorage;

  beforeEach(() => {
    storage = new MemStorage();
  });

  it("createRun stores run and returns it with UUID id and pending status", async () => {
    const run = await storage.createRun({
      scenarioName: "basic_session",
      vcnCount: 3,
      userId: "user-123",
      orgId: "org-123",
    });
    expect(run.id).toBeDefined();
    expect(run.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(run.status).toBe("pending");
    expect(run.scenarioName).toBe("basic_session");
    expect(run.vcnCount).toBe(3);
    expect(run.createdAt).toBeInstanceOf(Date);
  });

  it("getRun retrieves existing run by ID", async () => {
    const created = await storage.createRun({
      scenarioName: "basic_session",
      vcnCount: 3,
      userId: "user-123",
      orgId: "org-123",
    });
    const retrieved = await storage.getRun(created.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(created.id);
  });

  it("getRun returns undefined for missing ID", async () => {
    const result = await storage.getRun("non-existent-id");
    expect(result).toBeUndefined();
  });

  it("listRuns returns all runs with total count", async () => {
    await storage.createRun({ scenarioName: "s1", vcnCount: 1, userId: "u1", orgId: "o1" });
    await storage.createRun({ scenarioName: "s2", vcnCount: 2, userId: "u1", orgId: "o1" });
    const { runs, total } = await storage.listRuns({});
    expect(runs).toHaveLength(2);
    expect(total).toBe(2);
  });

  it("listRuns sorts by createdAt descending", async () => {
    const r1 = await storage.createRun({ scenarioName: "old", vcnCount: 1, userId: "u1", orgId: "o1" });
    // Small delay to ensure different timestamps
    await new Promise((resolve) => setTimeout(resolve, 5));
    const r2 = await storage.createRun({ scenarioName: "new", vcnCount: 1, userId: "u1", orgId: "o1" });
    const { runs } = await storage.listRuns({});
    expect(runs[0].id).toBe(r2.id);
    expect(runs[1].id).toBe(r1.id);
  });

  it("listRuns filters by status", async () => {
    await storage.createRun({ scenarioName: "s1", vcnCount: 1, userId: "u1", orgId: "o1" });
    const run2 = await storage.createRun({ scenarioName: "s2", vcnCount: 1, userId: "u1", orgId: "o1" });
    await storage.updateRun(run2.id, { status: "completed" });
    const { runs, total } = await storage.listRuns({ status: "completed" });
    expect(runs).toHaveLength(1);
    expect(total).toBe(1);
    expect(runs[0].status).toBe("completed");
  });

  it("listRuns filters by scenario name", async () => {
    await storage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    await storage.createRun({ scenarioName: "other_scenario", vcnCount: 1, userId: "u1", orgId: "o1" });
    const { runs, total } = await storage.listRuns({ scenario: "basic_session" });
    expect(runs).toHaveLength(1);
    expect(total).toBe(1);
    expect(runs[0].scenarioName).toBe("basic_session");
  });

  it("listRuns applies pagination with page and limit", async () => {
    for (let i = 0; i < 5; i++) {
      await storage.createRun({ scenarioName: `s${i}`, vcnCount: 1, userId: "u1", orgId: "o1" });
    }
    const page1 = await storage.listRuns({ page: 1, limit: 2 });
    expect(page1.runs).toHaveLength(2);
    expect(page1.total).toBe(5);

    const page2 = await storage.listRuns({ page: 2, limit: 2 });
    expect(page2.runs).toHaveLength(2);

    const page3 = await storage.listRuns({ page: 3, limit: 2 });
    expect(page3.runs).toHaveLength(1);
  });

  it("updateRun merges partial updates into existing run", async () => {
    const run = await storage.createRun({ scenarioName: "basic_session", vcnCount: 3, userId: "u1", orgId: "o1" });
    const updated = await storage.updateRun(run.id, { status: "completed", score: 0.95 });
    expect(updated).toBeDefined();
    expect(updated!.status).toBe("completed");
    expect(updated!.score).toBe(0.95);
    expect(updated!.scenarioName).toBe("basic_session");
  });

  it("updateRun returns undefined for nonexistent run ID", async () => {
    const result = await storage.updateRun("non-existent-id", { status: "failed" });
    expect(result).toBeUndefined();
  });

  it("createRun still works with new schema — backward compat", async () => {
    const run = await storage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId: "u1",
      orgId: "o1",
    });
    expect(run.id).toBeDefined();
    expect(run.loadType).toBeNull();
    expect(run.protocol).toBeNull();
    expect(run.evModelConfig).toBeNull();
    expect(run.metricsJson).toBeNull();
    expect(run.scenarioId).toBeNull();
  });

  // Phase 41 RMETA-05: the six provenance keys must be present with value
  // `null`, never `undefined` — `"key" in run` distinguishes the two, a
  // truthiness check on `run.key` would not.
  it("createRun returns all six provenance keys present with value null", async () => {
    const run = await storage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    for (const key of ["csmsUrl", "seed", "concurrency", "sampleIntervalMs", "siteCapKw", "appVersion"] as const) {
      expect(key in run, `expected "${key}" in run`).toBe(true);
      expect(run[key]).toBeNull();
    }
  });

  // Phase 42 RDECL-01 tracer: the declared `label` must survive createRun.
  // Same `"key" in run` discipline as the Phase 41 provenance case above — a
  // key omitted from the MemStorage literal reads back `undefined`, not null,
  // and every dev-mode run silently loses it (server/storage.ts:202-203).
  it("createRun round-trips the declared label", async () => {
    const run = await storage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId: "u1",
      orgId: "o1",
      label: "500 VCN after B1 patch",
    });
    expect(run.label).toBe("500 VCN after B1 patch");
    const fetched = await storage.getRun(run.id);
    expect(fetched!.label).toBe("500 VCN after B1 patch");
  });

  it("createRun returns label present with value null when omitted", async () => {
    const run = await storage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    expect("label" in run, 'expected "label" in run').toBe(true);
    expect(run.label).toBeNull();
  });

  // Phase 42 RDECL-01/RDECL-02. The DrizzleStorage half of this round trip is
  // NOT covered here — MemStorage has no foreign keys and no real column set,
  // so a pass here proves nothing about Postgres. The Postgres half is proven
  // by a real dev-server round trip, recorded in 42-02-SUMMARY.md.
  it("createRun round-trips all nine declared fields", async () => {
    const run = await storage.createRun({
      scenarioName: "basic_session",
      vcnCount: 1,
      userId: "u1",
      orgId: "o1",
      label: "500 VCN after B1 patch",
      csmsProduct: "CitrineOS",
      csmsVersion: "v1.8.3",
      environment: "EC2 m6i.2xlarge",
      tags: ["scale", "regression"],
      operatorMetadata: {
        algorithm: "opti-vgi",
        ticket: "VCN-BENCH-42",
        operator: "demo_operator",
        notes: "ramp looked clean",
      },
    });
    expect(run.label).toBe("500 VCN after B1 patch");
    expect(run.csmsProduct).toBe("CitrineOS");
    expect(run.csmsVersion).toBe("v1.8.3");
    expect(run.environment).toBe("EC2 m6i.2xlarge");
    expect(run.tags).toEqual(["scale", "regression"]);
    expect(run.operatorMetadata).toEqual({
      algorithm: "opti-vgi",
      ticket: "VCN-BENCH-42",
      operator: "demo_operator",
      notes: "ramp looked clean",
    });

    const fetched = await storage.getRun(run.id);
    expect(fetched).toEqual(run);
  });

  // The precise dev-mode failure server/storage.ts:202-203 records: a key
  // omitted from the MemStorage literal reads back `undefined`, and every
  // truthiness check downstream treats that the same as a declared null.
  it("createRun returns every declared key present with value null when all are omitted", async () => {
    const run = await storage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    for (const key of [
      "label",
      "csmsProduct",
      "csmsVersion",
      "environment",
      "tags",
      "operatorMetadata",
    ] as const) {
      expect(key in run, `expected "${key}" in run`).toBe(true);
      expect(run[key], `expected run.${key} to be null, not undefined`).toBeNull();
      expect(run[key]).not.toBeUndefined();
    }
  });

  it("updateRun writes seed and leaves the other five provenance keys null", async () => {
    const run = await storage.createRun({ scenarioName: "basic_session", vcnCount: 1, userId: "u1", orgId: "o1" });
    const updated = await storage.updateRun(run.id, { seed: 4242 });
    expect(updated).toBeDefined();
    expect(updated!.seed).toBe(4242);
    for (const key of ["csmsUrl", "concurrency", "sampleIntervalMs", "siteCapKw", "appVersion"] as const) {
      expect(key in updated!, `expected "${key}" in updated run`).toBe(true);
      expect(updated![key]).toBeNull();
    }
  });
});

// ---- MemStorage scenario CRUD tests ----

describe("MemStorage scenario CRUD", () => {
  let storage: MemStorage;

  const makeScenario = (overrides = {}) => ({
    name: "test-scenario",
    yamlContent: "steps:\n  - action: start_session",
    orgId: "org-abc",
    userId: "user-abc",
    ...overrides,
  });

  beforeEach(() => {
    storage = new MemStorage();
  });

  it("createScenario returns scenario with id, name, yamlContent, timestamps", async () => {
    const scenario = await storage.createScenario(makeScenario());
    expect(scenario.id).toBeDefined();
    expect(scenario.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(scenario.name).toBe("test-scenario");
    expect(scenario.yamlContent).toBe("steps:\n  - action: start_session");
    expect(scenario.orgId).toBe("org-abc");
    expect(scenario.userId).toBe("user-abc");
    expect(scenario.createdAt).toBeInstanceOf(Date);
    expect(scenario.updatedAt).toBeInstanceOf(Date);
    expect(scenario.isTemplate).toBe(false);
    expect(scenario.description).toBeNull();
    expect(scenario.tags).toBeNull();
  });

  it("getScenario returns undefined for non-existent id", async () => {
    const result = await storage.getScenario("non-existent-id");
    expect(result).toBeUndefined();
  });

  it("getScenario retrieves existing scenario", async () => {
    const created = await storage.createScenario(makeScenario());
    const retrieved = await storage.getScenario(created.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(created.id);
  });

  it("listScenarios returns empty list initially", async () => {
    const { scenarios, total } = await storage.listScenarios({});
    expect(scenarios).toHaveLength(0);
    expect(total).toBe(0);
  });

  it("listScenarios returns all scenarios after creates", async () => {
    await storage.createScenario(makeScenario({ name: "s1", orgId: "org-1" }));
    await storage.createScenario(makeScenario({ name: "s2", orgId: "org-1" }));
    const { scenarios, total } = await storage.listScenarios({ orgId: "org-1" });
    expect(scenarios).toHaveLength(2);
    expect(total).toBe(2);
  });

  it("listScenarios filters by isTemplate", async () => {
    await storage.createScenario(makeScenario({ name: "regular", isTemplate: false }));
    await storage.createScenario(makeScenario({ name: "template", isTemplate: true }));
    const { scenarios, total } = await storage.listScenarios({ isTemplate: true });
    expect(scenarios).toHaveLength(1);
    expect(total).toBe(1);
    expect(scenarios[0].name).toBe("template");
  });

  it("listScenarios filters by tags (any-match)", async () => {
    await storage.createScenario(makeScenario({ name: "s1", tags: ["ev", "fast-charge"] }));
    await storage.createScenario(makeScenario({ name: "s2", tags: ["slow-charge"] }));
    await storage.createScenario(makeScenario({ name: "s3", tags: null }));
    const { scenarios, total } = await storage.listScenarios({ tags: ["ev"] });
    expect(scenarios).toHaveLength(1);
    expect(total).toBe(1);
    expect(scenarios[0].name).toBe("s1");
  });

  it("updateScenario merges partial updates and updates updatedAt", async () => {
    const created = await storage.createScenario(makeScenario());
    await new Promise((resolve) => setTimeout(resolve, 5));
    const updated = await storage.updateScenario(created.id, {
      name: "updated-name",
      description: "new description",
    });
    expect(updated).toBeDefined();
    expect(updated!.name).toBe("updated-name");
    expect(updated!.description).toBe("new description");
    expect(updated!.yamlContent).toBe("steps:\n  - action: start_session");
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  it("updateScenario returns undefined for non-existent id", async () => {
    const result = await storage.updateScenario("non-existent-id", { name: "x" });
    expect(result).toBeUndefined();
  });

  it("deleteScenario returns true for existing scenario", async () => {
    const scenario = await storage.createScenario(makeScenario());
    const result = await storage.deleteScenario(scenario.id);
    expect(result).toBe(true);
    const retrieved = await storage.getScenario(scenario.id);
    expect(retrieved).toBeUndefined();
  });

  it("deleteScenario returns false for non-existent id", async () => {
    const result = await storage.deleteScenario("non-existent-id");
    expect(result).toBe(false);
  });
});

// ---- Phase 28 — ListScenariosParams search + sort + vcnCount extraction ----
//
// Requirements: SCN-01 (server-side search), SCN-02 (sort + vcnCount)
// All tests in this block are RED against current HEAD:
//   - MemStorage.listScenarios does not support params.search yet
//   - MemStorage.listScenarios does not support params.sortBy yet
//   - extractVcnCount does not exist yet (Plan 03 will add it)
//   - Scenario does not have a vcnCount field yet (Plan 03 will add it)
//
// Plan 03 implementation will make all tests GREEN.

describe("Phase 28 — ListScenariosParams search + sort + vcnCount extraction", () => {
  let storage: MemStorage;

  // shared test orgId and userId
  const orgId = "org-28-test";
  const userId = "user-28-test";

  const makeScenario = (overrides: Record<string, unknown> = {}) => ({
    name: "scenario-default",
    yamlContent: "vcn_cohort:\n  count: 1\n",
    orgId,
    userId,
    isTemplate: false as boolean,
    ...overrides,
  });

  beforeEach(() => {
    storage = new MemStorage();
  });

  // ---- Test 1 (SCN-01, RED) -------------------------------------------------
  it("MemStorage.listScenarios filters by params.search case-insensitively on name", async () => {
    // Seed 3 scenarios. Plan 03 will add `search` support to listScenarios.
    // RED: current MemStorage.listScenarios ignores params.search.
    await storage.createScenario(makeScenario({ name: "Alpha Fleet" }));
    await storage.createScenario(makeScenario({ name: "beta bench" }));
    await storage.createScenario(makeScenario({ name: "Charlie" }));

    // SCN-01: searching "BETA" must return only "beta bench"
    const { scenarios, total } = await storage.listScenarios({
      orgId,
      search: "BETA",
    } as Parameters<typeof storage.listScenarios>[0]);

    expect(total).toBe(1);
    expect(scenarios).toHaveLength(1);
    expect(scenarios[0].name).toBe("beta bench");
  });

  // ---- Test 2 (SCN-02, RED) -------------------------------------------------
  it("MemStorage.listScenarios sorts by params.sortBy='name' ascending, 'vcn_count' descending (nulls last), 'updatedAt' descending", async () => {
    // Seed 3 scenarios with distinct names. Plan 03 will add sortBy + vcnCount field.
    // RED: current MemStorage.listScenarios only sorts by createdAt desc.

    await storage.createScenario(makeScenario({
      name: "Zebra",
      yamlContent: "vcn_cohort:\n  count: 10\n",
    }));
    // Ensure distinct timestamps
    await new Promise((res) => setTimeout(res, 5));
    await storage.createScenario(makeScenario({
      name: "Alpha",
      yamlContent: "vcn_cohort:\n  count: 200\n",
    }));
    await new Promise((res) => setTimeout(res, 5));
    await storage.createScenario(makeScenario({
      name: "Mango",
      yamlContent: "# no vcn_cohort\n",
    }));

    // sortBy=name ascending
    const byName = await storage.listScenarios({
      orgId,
      sortBy: "name",
      sortDir: "asc",
    } as Parameters<typeof storage.listScenarios>[0]);
    expect(byName.scenarios.map((s) => s.name)).toEqual(["Alpha", "Mango", "Zebra"]);

    // sortBy=vcn_count descending (nulls last — Mango has no vcn_cohort.count)
    const byVcn = await storage.listScenarios({
      orgId,
      sortBy: "vcn_count",
      sortDir: "desc",
    } as Parameters<typeof storage.listScenarios>[0]);
    // Alpha (200) → Zebra (10) → Mango (null, nulls last)
    expect(byVcn.scenarios.map((s) => s.name)).toEqual(["Alpha", "Zebra", "Mango"]);

    // sortBy=updatedAt descending
    const byDate = await storage.listScenarios({
      orgId,
      sortBy: "updatedAt",
      sortDir: "desc",
    } as Parameters<typeof storage.listScenarios>[0]);
    // Most recently created first
    expect(byDate.scenarios[0].name).toBe("Mango");
    expect(byDate.scenarios[2].name).toBe("Zebra");
  });

  // ---- Test 3 (SCN-02, RED) -------------------------------------------------
  it("extractVcnCount() parses vcn_cohort.count and top-level vcns (scalar or array) from YAML content, returns null on parse failure", async () => {
    // Plan 03 will export `extractVcnCount` from `./storage`.
    // RED: extractVcnCount does not exist yet.
    //
    // HIGH-1 (28-REVIEWS.md): extractVcnCount priority ladder —
    //   1: vcn_cohort.count, 2: vcns as number, 3: vcns as Array (length), 4: null.
    // Do NOT let the array case silently return null.

    // Dynamic import so a missing export only fails this test, not the whole suite
    const storageModule = await import("./storage.js");
    const extractVcnCount = (storageModule as Record<string, unknown>).extractVcnCount as
      ((yaml: string) => number | null) | undefined;

    // If Plan 03 hasn't shipped, extractVcnCount is undefined → all assertions fail.
    expect(typeof extractVcnCount).toBe("function");

    if (typeof extractVcnCount !== "function") return; // early exit in RED phase

    // Priority 1: vcn_cohort.count numeric
    expect(extractVcnCount("vcn_cohort:\n  count: 42\n")).toBe(42);

    // Priority 2: vcns as scalar number
    expect(extractVcnCount("vcns: 7\n")).toBe(7);

    // HIGH-1 (28-REVIEWS.md): vcns as array — length case (new case)
    // Priority 3: vcns as array → length
    expect(extractVcnCount("vcns:\n  - VCN-001\n  - VCN-002\n")).toBe(2);
    expect(extractVcnCount("vcns:\n  - VCN-001\n  - VCN-002\n  - VCN-003\n  - VCN-004\n  - VCN-005\n")).toBe(5);

    // Priority 1 wins even when priority 3 also present
    expect(extractVcnCount("vcn_cohort:\n  count: 100\nvcns:\n  - a\n  - b\n")).toBe(100);

    // None of the priorities match → null
    expect(extractVcnCount("name: no count here\n")).toBeNull();

    // Parse failure → null
    expect(extractVcnCount("not valid: {[[[")).toBeNull();

    // Non-numeric vcn_cohort.count → null
    expect(extractVcnCount('vcn_cohort:\n  count: "not a number"\n')).toBeNull();
  });

  // ---- Test 4 (SCN-02, RED) -------------------------------------------------
  it("createScenario populates vcnCount from yamlContent at write time", async () => {
    // Plan 03 will add vcnCount field to the Scenario type and populate it on create.
    // RED: current Scenario type has no vcnCount column.
    const created = await storage.createScenario(makeScenario({
      name: "VCN Count Write Test",
      yamlContent: "vcn_cohort:\n  count: 12\n",
    }));

    const fetched = await storage.getScenario(created.id);
    expect(fetched).toBeDefined();

    // SCN-02: vcnCount must be populated from yamlContent at write time
    expect(fetched!.vcnCount).toBe(12);
  });

  // ---- Test 5 (SCN-02, RED) -------------------------------------------------
  it("updateScenario recomputes vcnCount when yamlContent changes", async () => {
    // Plan 03 will recompute vcnCount on updateScenario when yamlContent changes.
    // RED: vcnCount does not exist on Scenario yet.
    const created = await storage.createScenario(makeScenario({
      name: "VCN Count Update Test",
      yamlContent: "vcn_cohort:\n  count: 5\n",
    }));

    await storage.updateScenario(created.id, {
      yamlContent: "vcn_cohort:\n  count: 15\n",
    });

    const fetched = await storage.getScenario(created.id);
    expect(fetched).toBeDefined();

    // SCN-02: after update, vcnCount must reflect the new yamlContent
    expect(fetched!.vcnCount).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// Phase 42 plan 03 — ListRunsParams search / tags / sortBy / sortDir
//
// MemStorage only, for the same reason recorded in plan 42-02's summary:
// DrizzleStorage needs a live Postgres, which CI (node:22-bookworm-slim, no
// database service) does not have. The Drizzle half of these same filters is
// proven by a real dev-server round trip recorded in 42-03-SUMMARY.md.
// ---------------------------------------------------------------------------

describe("Phase 42 — listRuns search, tag filter and sort", () => {
  let storage: MemStorage;
  const orgId = "org-42";
  const otherOrgId = "org-other";
  const userId = "user-42";

  async function seed(
    n: number,
    fields: Parameters<MemStorage["createRun"]>[0],
    createdAtOffsetMs = 0,
  ) {
    const run = await storage.createRun(fields);
    await storage.updateRun(run.id, { createdAt: new Date(1_700_000_000_000 + createdAtOffsetMs) });
    void n;
    return run;
  }

  beforeEach(async () => {
    storage = new MemStorage();

    await seed(1, {
      scenarioName: "citrine_ramp", vcnCount: 500, userId, orgId,
      label: "500 VCN after B1 patch", csmsProduct: "CitrineOS", csmsVersion: "v1.8.3",
      tags: ["scale", "regression"],
      operatorMetadata: { ticket: "VCN-BENCH-42" },
    }, 1000);

    await seed(2, {
      scenarioName: "basic_session", vcnCount: 6, userId, orgId,
      label: "smoke", csmsProduct: "PartnerCsms", csmsVersion: "2026.3",
      tags: ["scale"],
      operatorMetadata: { ticket: "OPS-7" },
    }, 2000);

    await seed(3, {
      scenarioName: "mock_soak", vcnCount: 50, userId, orgId,
      tags: ["regression"],
    }, 3000);

    await seed(4, {
      scenarioName: "citrine_other_org", vcnCount: 9, userId, orgId: otherOrgId,
      label: "citrine but elsewhere", tags: ["scale", "regression"],
    }, 4000);
  });

  it("search matches the label", async () => {
    const { runs, total } = await storage.listRuns({ orgId, search: "B1 patch" });
    expect(runs.map((r) => r.scenarioName)).toEqual(["citrine_ramp"]);
    expect(total).toBe(1);
  });

  it("search matches the scenario name, case-insensitively", async () => {
    const { runs } = await storage.listRuns({ orgId, search: "CITRINE" });
    expect(runs.map((r) => r.scenarioName)).toEqual(["citrine_ramp"]);
  });

  it("search matches the CSMS product and version as a pair", async () => {
    const { runs } = await storage.listRuns({ orgId, search: "CitrineOS v1.8.3" });
    expect(runs.map((r) => r.scenarioName)).toEqual(["citrine_ramp"]);
  });

  it("search matches the ticket inside operatorMetadata", async () => {
    const { runs } = await storage.listRuns({ orgId, search: "ops-7" });
    expect(runs.map((r) => r.scenarioName)).toEqual(["basic_session"]);
  });

  it("search excludes runs matching none of the four fields", async () => {
    const { runs, total } = await storage.listRuns({ orgId, search: "nothing-matches-this" });
    expect(runs).toEqual([]);
    expect(total).toBe(0);
  });

  it("tags filter requires ALL requested tags", async () => {
    const both = await storage.listRuns({ orgId, tags: ["scale", "regression"] });
    expect(both.runs.map((r) => r.scenarioName)).toEqual(["citrine_ramp"]);
    const one = await storage.listRuns({ orgId, tags: ["scale"] });
    expect(one.runs.map((r) => r.scenarioName).sort()).toEqual(["basic_session", "citrine_ramp"]);
  });

  it("reports a filtered total, not the unfiltered count", async () => {
    const unfiltered = await storage.listRuns({ orgId });
    expect(unfiltered.total).toBe(3);
    const filtered = await storage.listRuns({ orgId, tags: ["regression"] });
    expect(filtered.total).toBe(2);
  });

  it("filters before paginating, so page 2 of a filtered query holds filtered rows", async () => {
    const page1 = await storage.listRuns({ orgId, tags: ["regression"], limit: 1, page: 1 });
    const page2 = await storage.listRuns({ orgId, tags: ["regression"], limit: 1, page: 2 });
    expect(page1.total).toBe(2);
    expect(page2.total).toBe(2);
    expect(page1.runs).toHaveLength(1);
    expect(page2.runs).toHaveLength(1);
    expect(page1.runs[0].id).not.toBe(page2.runs[0].id);
    for (const r of [...page1.runs, ...page2.runs]) {
      expect(r.tags).toContain("regression");
    }
  });

  it("never returns another org's run through any filter", async () => {
    for (const params of [
      { orgId, search: "citrine" },
      { orgId, tags: ["scale", "regression"] },
      { orgId, sortBy: "vcnCount" as const, sortDir: "asc" as const },
      { orgId },
    ]) {
      const { runs } = await storage.listRuns(params);
      expect(runs.every((r) => r.orgId === orgId)).toBe(true);
    }
  });

  it("sorts ascending by vcnCount when asked", async () => {
    const { runs } = await storage.listRuns({ orgId, sortBy: "vcnCount", sortDir: "asc" });
    expect(runs.map((r) => r.vcnCount)).toEqual([6, 50, 500]);
  });

  it("sorts descending by vcnCount by default direction", async () => {
    const { runs } = await storage.listRuns({ orgId, sortBy: "vcnCount" });
    expect(runs.map((r) => r.vcnCount)).toEqual([500, 50, 6]);
  });

  it("sorts ascending by score with nulls last, matching Postgres default", async () => {
    const all = await storage.listRuns({ orgId });
    await storage.updateRun(all.runs.find((r) => r.scenarioName === "citrine_ramp")!.id, { score: 91 });
    await storage.updateRun(all.runs.find((r) => r.scenarioName === "basic_session")!.id, { score: 42 });

    const { runs } = await storage.listRuns({ orgId, sortBy: "score", sortDir: "asc" });
    expect(runs.map((r) => r.score)).toEqual([42, 91, null]);
  });

  it("keeps the existing createdAt-descending order when no sort is requested", async () => {
    const { runs } = await storage.listRuns({ orgId });
    expect(runs.map((r) => r.scenarioName)).toEqual(["mock_soak", "basic_session", "citrine_ramp"]);
  });

  it("RUN_SORT_COLUMNS has exactly the four allowed keys", () => {
    expect(Object.keys(RUN_SORT_COLUMNS).sort()).toEqual([
      "durationSeconds", "score", "startedAt", "vcnCount",
    ]);
    expect(isRunSortColumn("score")).toBe(true);
    expect(isRunSortColumn("label")).toBe(false);
    expect(isRunSortColumn("createdAt; drop table runs")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 50 — listRuns scenarioId filter
//
// MemStorage only, same reason as the Phase 42 block above: DrizzleStorage
// needs a live Postgres, unavailable in CI. The Drizzle branch mirrors the
// `scenario` (name) sibling condition exactly (eq(), not ilike), the same
// code-review-only proof Phase 42 used for its own Drizzle half.
// ---------------------------------------------------------------------------

describe("Phase 50 — listRuns scenarioId filter", () => {
  let storage: MemStorage;
  const orgId = "org-50";
  const otherOrgId = "org-50-other";
  const userId = "user-50";
  const scenarioIdA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const scenarioIdB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  beforeEach(async () => {
    storage = new MemStorage();

    await storage.createRun({
      scenarioName: "scenario_a_run_1", vcnCount: 1, userId, orgId, scenarioId: scenarioIdA,
      tags: ["scale"],
    });

    await storage.createRun({
      scenarioName: "scenario_a_run_2", vcnCount: 2, userId, orgId, scenarioId: scenarioIdA,
      tags: ["scale"],
    });

    await storage.createRun({
      scenarioName: "scenario_b_run_1", vcnCount: 3, userId, orgId, scenarioId: scenarioIdB,
    });

    // Same scenarioId as A, but a different org — must never come back.
    await storage.createRun({
      scenarioName: "scenario_a_other_org", vcnCount: 4, userId, orgId: otherOrgId, scenarioId: scenarioIdA,
    });
  });

  it("returns only the given org's runs with an exact scenarioId match", async () => {
    const { runs, total } = await storage.listRuns({ orgId, scenarioId: scenarioIdA });
    expect(total).toBe(2);
    expect(runs.map((r) => r.scenarioName).sort()).toEqual(["scenario_a_run_1", "scenario_a_run_2"]);
    for (const r of runs) {
      expect(r.orgId).toBe(orgId);
      expect(r.scenarioId).toBe(scenarioIdA);
    }
  });

  it("excludes another org's run even when its scenarioId matches", async () => {
    const { runs } = await storage.listRuns({ orgId, scenarioId: scenarioIdA });
    expect(runs.some((r) => r.orgId === otherOrgId)).toBe(false);
  });

  it("combines with status and sortBy — every filter still applies", async () => {
    const all = await storage.listRuns({ orgId, scenarioId: scenarioIdA });
    const completedId = all.runs.find((r) => r.scenarioName === "scenario_a_run_1")!.id;
    await storage.updateRun(completedId, { status: "completed" });

    const { runs } = await storage.listRuns({
      orgId, scenarioId: scenarioIdA, status: "completed", sortBy: "vcnCount", sortDir: "asc",
    });
    expect(runs.map((r) => r.scenarioName)).toEqual(["scenario_a_run_1"]);
  });

  it("does not substring-match a different scenarioId", async () => {
    const { runs } = await storage.listRuns({ orgId, scenarioId: scenarioIdB });
    expect(runs.map((r) => r.scenarioName)).toEqual(["scenario_b_run_1"]);
  });
});
