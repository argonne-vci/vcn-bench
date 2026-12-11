// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import {
  type User,
  type InsertUser,
  type Organization,
  type Run,
  type Scenario,
  type InsertScenario,
  type OperatorMetadata,
} from "@shared/schema";
import { randomUUID } from "crypto";
import YAML from "yaml";
import { sha256 } from "../core/utils/hash.js";

/**
 * F102: the scenario's content hash, stored on the row at write time.
 *
 * Must stay byte-identical to what `GET /api/scenarios/db/find-by-hash` callers
 * send, which is `sha256(yamlContent)` from `core/utils/hash.js` — the same
 * function the audit-pack importer uses (`server/routes.ts:1142`). Do not
 * normalise, trim, or re-serialise the YAML here: the hash identifies the exact
 * stored document, not its meaning.
 */
export function computeYamlHash(yamlContent: string): string {
  return sha256(yamlContent);
}

// PRIORITY LADDER (HIGH-1 in 28-REVIEWS.md): 1: vcn_cohort.count numeric; 2: vcns numeric scalar;
// 3: vcns array (length); 4: null. Do NOT collapse into a ?? chain — the array case would silently return null.
export function extractVcnCount(yamlContent: string): number | null {
  try {
    const parsed = YAML.parse(yamlContent) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;

    // Priority 1: vcn_cohort.count as a finite number
    const cohort = obj.vcn_cohort as Record<string, unknown> | undefined;
    const cohortCount = cohort?.count;
    if (typeof cohortCount === "number" && Number.isFinite(cohortCount)) return cohortCount;

    // Priority 2: vcns as a finite number scalar
    const vcns = obj.vcns;
    if (typeof vcns === "number" && Number.isFinite(vcns)) return vcns;

    // Priority 3: vcns as an array — use its length
    if (Array.isArray(vcns)) return vcns.length;

    // Priority 4: none of the above matched
    return null;
  } catch {
    return null;
  }
}

// modify the interface with any CRUD methods
// you might need

/**
 * Phase 42 RDECL-06 (T-42-10) — the only run columns a caller may sort on.
 *
 * A fixed lookup, never string interpolation: the query string value is used
 * ONLY as a key into this object, and an unmatched value is rejected with 400
 * before any query is built. The values are `runs` column names, resolved
 * against the Drizzle table inside `listRuns`.
 */
export const RUN_SORT_COLUMNS = {
  startedAt: "startedAt",
  score: "score",
  vcnCount: "vcnCount",
  durationSeconds: "durationSeconds",
} as const;

export type RunSortColumn = keyof typeof RUN_SORT_COLUMNS;

export function isRunSortColumn(value: unknown): value is RunSortColumn {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(RUN_SORT_COLUMNS, value);
}

export type SortDir = "asc" | "desc";

export function isSortDir(value: unknown): value is SortDir {
  return value === "asc" || value === "desc";
}

export interface ListRunsParams {
  page?: number;
  limit?: number;
  status?: string;
  scenario?: string;
  /** Exact match on runs.scenario_id. */
  scenarioId?: string;
  orgId?: string;
  /** Case-insensitive substring across label, scenarioName, CSMS product+version, ticket. */
  search?: string;
  /** Every listed tag must be present on the run (AND, not OR). */
  tags?: string[];
  sortBy?: RunSortColumn;
  sortDir?: SortDir;
}

/**
 * The four fields `search` looks at (D-14). The CSMS product and version are
 * matched as one "Product Version" string, so `AcmeCSMS v1.2.3` hits.
 */
export function runSearchFields(run: {
  label: string | null;
  scenarioName: string;
  csmsProduct: string | null;
  csmsVersion: string | null;
  operatorMetadata: OperatorMetadata | null;
}): string[] {
  return [
    run.label ?? "",
    run.scenarioName,
    // Product and version are ONE field, not two, so `AcmeCSMS v1.2.3` hits.
    // Four separate strings rather than one joined blob, so a term cannot match
    // by straddling two unrelated fields — the same semantics as the Drizzle
    // OR-chain.
    `${run.csmsProduct ?? ""} ${run.csmsVersion ?? ""}`,
    run.operatorMetadata?.ticket ?? "",
  ];
}

export interface ListScenariosParams {
  orgId?: string;
  tags?: string[];
  isTemplate?: boolean;
  page?: number;
  limit?: number;
  search?: string;
  sortBy?: "updatedAt" | "name" | "vcn_count";
  sortDir?: "asc" | "desc";
}

/**
 * Phase 42 RDECL-04 — the declared half of one run, as read back for prefill.
 *
 * `label` is carried here but deliberately stripped by the route: a label is
 * run-specific, and a stale one copied forward would lie in the run list.
 */
export interface DeclaredMetadataSnapshot {
  label: string | null;
  csmsProduct: string | null;
  csmsVersion: string | null;
  environment: string | null;
  tags: string[] | null;
  operatorMetadata: OperatorMetadata | null;
}

export interface IStorage {
  // Users
  getUser(id: string): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  createUser(user: InsertUser & { orgId: string }): Promise<User>;

  // Organizations
  createOrganization(org: { name: string }): Promise<Organization>;
  getOrganization(id: string): Promise<Organization | undefined>;

  // Runs
  /**
   * F006: `id` is OPTIONAL and caller-supplied. The run route must acquire the
   * single-run guard SYNCHRONOUSLY, before its first `await`, and the guard is
   * keyed by run id — so the id has to exist before the row does. Omit it and
   * both implementations generate one, exactly as before.
   */
  createRun(run: { id?: string; scenarioName: string; vcnCount: number; userId: string; orgId: string; scenarioId?: string | null; csmsUrl?: string | null; seed?: number | null; concurrency?: number | null; sampleIntervalMs?: number | null; siteCapKw?: number | null; appVersion?: string | null; label?: string | null; csmsProduct?: string | null; csmsVersion?: string | null; environment?: string | null; tags?: string[] | null; operatorMetadata?: OperatorMetadata | null }): Promise<Run>;
  getRun(id: string): Promise<Run | undefined>;
  listRuns(params: ListRunsParams): Promise<{ runs: Run[]; total: number }>;
  updateRun(id: string, updates: Partial<Run>): Promise<Run | undefined>;
  deleteRun(id: string): Promise<boolean>;
  /**
   * Phase 42 RDECL-04: the declared fields of this USER's most recent run.
   *
   * Scoped by `userId`, never by `orgId` (42-RESEARCH.md A4) — the org scope
   * would silently prefill a teammate's metadata as yours. Null when the user
   * has no runs at all, which is a normal first-time state, not an error.
   */
  getLastDeclaredMetadataForUser(userId: string): Promise<DeclaredMetadataSnapshot | null>;
  /**
   * Phase 42 RDECL-06: the distinct tags in use across one org, sorted.
   *
   * Tags are normalised on write (shared/declared-metadata.ts), so this is a
   * plain distinct read with no case folding.
   */
  listOrgTags(orgId: string): Promise<string[]>;

  // Scenarios
  createScenario(scenario: InsertScenario & { orgId: string; userId: string }): Promise<Scenario>;
  getScenario(id: string): Promise<Scenario | undefined>;
  /**
   * F102: indexed dedup lookup by content hash, scoped to one org.
   *
   * Returns undefined both when nothing matches AND when the matching row
   * predates the `yaml_hash` column (its hash is null). Callers must therefore
   * treat undefined as "not found on the fast path", not as "does not exist",
   * and fall back to the scan — see `GET /api/scenarios/db/find-by-hash`.
   */
  findScenarioByYamlHash(orgId: string, yamlHash: string): Promise<Scenario | undefined>;
  /**
   * F102: write only `yaml_hash`, leaving `updatedAt` alone.
   *
   * Deliberately NOT `updateScenario`: that bumps `updatedAt`, and the scenario
   * list sorts on it, so back-filling a hash would silently reorder the user's
   * list. No-op if the row is gone.
   */
  setScenarioYamlHash(id: string, yamlHash: string): Promise<void>;
  listScenarios(params: ListScenariosParams): Promise<{ scenarios: Scenario[]; total: number }>;
  updateScenario(id: string, updates: Partial<Pick<Scenario, 'name' | 'description' | 'yamlContent' | 'tags' | 'isTemplate' | 'runDefaults'>>): Promise<Scenario | undefined>;
  deleteScenario(id: string): Promise<boolean>;
}

export class MemStorage implements IStorage {
  private users: Map<string, User>;
  private organizations: Map<string, Organization>;
  private runs: Map<string, Run>;
  private scenarios: Map<string, Scenario>;

  constructor() {
    this.users = new Map();
    this.organizations = new Map();
    this.runs = new Map();
    this.scenarios = new Map();
  }

  async getUser(id: string): Promise<User | undefined> {
    return this.users.get(id);
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    return Array.from(this.users.values()).find(
      (user) => user.username === username,
    );
  }

  async createUser(insertUser: InsertUser & { orgId: string }): Promise<User> {
    const id = randomUUID();
    const user: User = {
      ...insertUser,
      id,
      createdAt: new Date(),
    };
    this.users.set(id, user);
    return user;
  }

  async createOrganization(org: { name: string }): Promise<Organization> {
    const id = randomUUID();
    const organization: Organization = {
      id,
      name: org.name,
      settings: {},
      createdAt: new Date(),
    };
    this.organizations.set(id, organization);
    return organization;
  }

  async getOrganization(id: string): Promise<Organization | undefined> {
    return this.organizations.get(id);
  }

  async createRun(run: { id?: string; scenarioName: string; vcnCount: number; userId: string; orgId: string; scenarioId?: string | null; csmsUrl?: string | null; seed?: number | null; concurrency?: number | null; sampleIntervalMs?: number | null; siteCapKw?: number | null; appVersion?: string | null; label?: string | null; csmsProduct?: string | null; csmsVersion?: string | null; environment?: string | null; tags?: string[] | null; operatorMetadata?: OperatorMetadata | null }): Promise<Run> {
    const id = run.id ?? randomUUID();
    // Plan 15-02: assertion_results column dropped from schema; plain typed
    // literal is sufficient (no cast needed).
    const newRun: Run = {
      id,
      scenarioName: run.scenarioName,
      vcnCount: run.vcnCount,
      userId: run.userId,
      orgId: run.orgId,
      status: "pending",
      score: null,
      telemetryPath: null,
      totalEnergyKwh: null,
      peakPowerKw: null,
      durationSeconds: null,
      avgTrackingError: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date(),
      loadType: null,
      protocol: null,
      evModelConfig: null,
      metricsJson: null,
      scenarioId: run.scenarioId ?? null,
      // Phase 41 RMETA-05: this literal is the real whitelist — a key omitted
      // here comes back `undefined` from every dev-mode run (D-15).
      csmsUrl: run.csmsUrl ?? null,
      seed: run.seed ?? null,
      concurrency: run.concurrency ?? null,
      sampleIntervalMs: run.sampleIntervalMs ?? null,
      siteCapKw: run.siteCapKw ?? null,
      appVersion: run.appVersion ?? null,
      // Phase 42 RDECL-01: same whitelist rule as the provenance keys above.
      label: run.label ?? null,
      csmsProduct: run.csmsProduct ?? null,
      csmsVersion: run.csmsVersion ?? null,
      environment: run.environment ?? null,
      tags: run.tags ?? null,
      operatorMetadata: run.operatorMetadata ?? null,
      // Phase 42 plan 42-10 (D-05): never set at creation, only by the PATCH
      // handler stamping a real edit.
      metadataEditedAt: null,
      metadataEditedBy: null,
    };
    this.runs.set(id, newRun);
    return newRun;
  }

  async getRun(id: string): Promise<Run | undefined> {
    return this.runs.get(id);
  }

  async listRuns(params: ListRunsParams): Promise<{ runs: Run[]; total: number }> {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));

    let allRuns = Array.from(this.runs.values());

    // Filter by status if provided
    if (params.status) {
      allRuns = allRuns.filter((r) => r.status === params.status);
    }

    // Filter by scenario if provided
    if (params.scenario) {
      allRuns = allRuns.filter((r) => r.scenarioName === params.scenario);
    }

    // Filter by exact scenarioId if provided (Phase 50, Scenario Detail's
    // "Runs of this scenario" table) — exact match only, no substring.
    if (params.scenarioId) {
      allRuns = allRuns.filter((r) => r.scenarioId === params.scenarioId);
    }

    // Filter by org if provided
    if (params.orgId) {
      allRuns = allRuns.filter((r) => r.orgId === params.orgId);
    }

    // Phase 42 RDECL-06: case-insensitive substring across the four searched
    // fields (D-14). Same field set and same OR semantics as the Drizzle branch.
    if (params.search) {
      const needle = params.search.toLowerCase();
      allRuns = allRuns.filter((r) =>
        runSearchFields(r).some((field) => field.toLowerCase().includes(needle)),
      );
    }

    // ALL requested tags must be present, not any — the same as Postgres `@>`.
    if (params.tags && params.tags.length > 0) {
      const wanted = params.tags;
      allRuns = allRuns.filter((r) => {
        const have = new Set(r.tags ?? []);
        return wanted.every((t) => have.has(t));
      });
    }

    if (params.sortBy) {
      // Resolved through the RUN_SORT_COLUMNS allow-list by the caller; the key
      // is never a raw caller string by the time it reaches here.
      const key = RUN_SORT_COLUMNS[params.sortBy];
      const dir = params.sortDir === "asc" ? 1 : -1;
      allRuns.sort((a, b) => {
        const av = a[key];
        const bv = b[key];
        // Postgres default null ordering: NULLS LAST for asc, NULLS FIRST for
        // desc. Matched here so both backends agree.
        if (av == null && bv == null) return 0;
        if (av == null) return dir;
        if (bv == null) return -dir;
        const an = av instanceof Date ? av.getTime() : Number(av);
        const bn = bv instanceof Date ? bv.getTime() : Number(bv);
        return an === bn ? 0 : (an < bn ? -dir : dir);
      });
    } else {
      // Unchanged default: createdAt descending (newest first).
      allRuns.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }

    // Total reflects the FILTERED set — filters run before pagination, so page
    // 2 of a filtered query holds filtered rows.
    const total = allRuns.length;
    const offset = (page - 1) * limit;
    const runs = allRuns.slice(offset, offset + limit);

    return { runs, total };
  }

  async updateRun(id: string, updates: Partial<Run>): Promise<Run | undefined> {
    const existing = this.runs.get(id);
    if (!existing) return undefined;
    const updated: Run = { ...existing, ...updates };
    this.runs.set(id, updated);
    return updated;
  }

  async deleteRun(id: string): Promise<boolean> {
    return this.runs.delete(id);
  }

  async getLastDeclaredMetadataForUser(userId: string): Promise<DeclaredMetadataSnapshot | null> {
    const mine = Array.from(this.runs.values()).filter((r) => r.userId === userId);
    if (mine.length === 0) return null;
    // Same creation order listRuns uses.
    mine.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const r = mine[0];
    return {
      label: r.label,
      csmsProduct: r.csmsProduct,
      csmsVersion: r.csmsVersion,
      environment: r.environment,
      tags: r.tags,
      operatorMetadata: r.operatorMetadata,
    };
  }

  async listOrgTags(orgId: string): Promise<string[]> {
    const seen = new Set<string>();
    for (const run of this.runs.values()) {
      if (run.orgId !== orgId || !run.tags) continue;
      for (const tag of run.tags) seen.add(tag);
    }
    return Array.from(seen).sort();
  }

  async createScenario(scenario: InsertScenario & { orgId: string; userId: string }): Promise<Scenario> {
    const id = randomUUID();
    const now = new Date();
    const newScenario: Scenario = {
      id,
      name: scenario.name,
      description: scenario.description ?? null,
      yamlContent: scenario.yamlContent,
      tags: scenario.tags ?? null,
      isTemplate: scenario.isTemplate ?? false,
      orgId: scenario.orgId,
      userId: scenario.userId,
      createdAt: now,
      updatedAt: now,
      runDefaults: scenario.runDefaults ?? null,
      vcnCount: extractVcnCount(scenario.yamlContent),
      yamlHash: computeYamlHash(scenario.yamlContent),
    };
    this.scenarios.set(id, newScenario);
    return newScenario;
  }

  async getScenario(id: string): Promise<Scenario | undefined> {
    return this.scenarios.get(id);
  }

  async findScenarioByYamlHash(orgId: string, yamlHash: string): Promise<Scenario | undefined> {
    for (const s of this.scenarios.values()) {
      if (s.orgId === orgId && s.yamlHash === yamlHash) return s;
    }
    return undefined;
  }

  async setScenarioYamlHash(id: string, yamlHash: string): Promise<void> {
    const existing = this.scenarios.get(id);
    if (!existing) return;
    this.scenarios.set(id, { ...existing, yamlHash });
  }

  async listScenarios(params: ListScenariosParams): Promise<{ scenarios: Scenario[]; total: number }> {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));

    let allScenarios = Array.from(this.scenarios.values());

    if (params.orgId !== undefined) {
      allScenarios = allScenarios.filter((s) => s.orgId === params.orgId);
    }

    if (params.isTemplate !== undefined) {
      allScenarios = allScenarios.filter((s) => s.isTemplate === params.isTemplate);
    }

    if (params.tags && params.tags.length > 0) {
      allScenarios = allScenarios.filter((s) => {
        if (!s.tags) return false;
        return params.tags!.some((tag) => s.tags!.includes(tag));
      });
    }

    // SCN-01: case-insensitive name substring search
    if (params.search && params.search.trim()) {
      const needle = params.search.trim().toLowerCase();
      allScenarios = allScenarios.filter((s) => s.name.toLowerCase().includes(needle));
    }

    // SCN-02: dynamic sort by (sortBy, sortDir)
    const sortBy = params.sortBy ?? "updatedAt";
    const sortDir = params.sortDir ?? "desc";
    const dirMult = sortDir === "asc" ? 1 : -1;

    allScenarios.sort((a, b) => {
      if (sortBy === "name") {
        return dirMult * a.name.localeCompare(b.name);
      }
      if (sortBy === "vcn_count") {
        // NOTE (MEDIUM-3 in 28-REVIEWS.md): MemStorage null-as-negative-Infinity matches Drizzle NULLS LAST for DESC sort.
        // For ASC sort they diverge (-Infinity first vs NULLS LAST). The UI currently only exposes DESC on vcn_count
        // (largest-fleet-first). If a sort-direction toggle is added in a future phase, align the two impls or
        // document the intentional divergence.
        const aVal = a.vcnCount ?? -Infinity;
        const bVal = b.vcnCount ?? -Infinity;
        return dirMult * (aVal - bVal);
      }
      // Default: updatedAt descending (newest first)
      return dirMult * (a.updatedAt.getTime() - b.updatedAt.getTime());
    });

    const total = allScenarios.length;
    const offset = (page - 1) * limit;
    const scenarios = allScenarios.slice(offset, offset + limit);

    return { scenarios, total };
  }

  async updateScenario(id: string, updates: Partial<Pick<Scenario, 'name' | 'description' | 'yamlContent' | 'tags' | 'isTemplate' | 'runDefaults'>>): Promise<Scenario | undefined> {
    const existing = this.scenarios.get(id);
    if (!existing) return undefined;
    const updated: Scenario = {
      ...existing,
      ...updates,
      updatedAt: new Date(),
      ...(updates.yamlContent !== undefined
        ? {
            vcnCount: extractVcnCount(updates.yamlContent),
            yamlHash: computeYamlHash(updates.yamlContent),
          }
        : {}),
    };
    this.scenarios.set(id, updated);
    return updated;
  }

  async deleteScenario(id: string): Promise<boolean> {
    const referencingRun = Array.from(this.runs.values()).find((r) => r.scenarioId === id);
    if (referencingRun) {
      const err = new Error(`Scenario is referenced by ${Array.from(this.runs.values()).filter((r) => r.scenarioId === id).length} run(s)`);
      (err as NodeJS.ErrnoException).code = "SCENARIO_HAS_RUNS";
      throw err;
    }
    return this.scenarios.delete(id);
  }
}

export class DrizzleStorage implements IStorage {
  async getUser(id: string): Promise<User | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { users } = await import("@shared/schema");
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { users } = await import("@shared/schema");
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.username, username));
    return user;
  }

  async createUser(insertUser: InsertUser & { orgId: string }): Promise<User> {
    const { db } = await import("./db.js");
    const { users } = await import("@shared/schema");
    const [user] = await db.insert(users).values(insertUser).returning();
    return user;
  }

  async createOrganization(org: { name: string }): Promise<Organization> {
    const { db } = await import("./db.js");
    const { organizations } = await import("@shared/schema");
    const [created] = await db
      .insert(organizations)
      .values(org)
      .returning();
    return created;
  }

  async getOrganization(id: string): Promise<Organization | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { organizations } = await import("@shared/schema");
    const [org] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, id));
    return org;
  }

  async createRun(run: { id?: string; scenarioName: string; vcnCount: number; userId: string; orgId: string; scenarioId?: string | null; csmsUrl?: string | null; seed?: number | null; concurrency?: number | null; sampleIntervalMs?: number | null; siteCapKw?: number | null; appVersion?: string | null; label?: string | null; csmsProduct?: string | null; csmsVersion?: string | null; environment?: string | null; tags?: string[] | null; operatorMetadata?: OperatorMetadata | null }): Promise<Run> {
    const { db } = await import("./db.js");
    const { runs } = await import("@shared/schema");
    // `id: undefined` would override the column default, so drop the key when
    // the caller did not supply one (schema.ts:66 gen_random_uuid()).
    const { id, ...rest } = run;
    const values = id === undefined ? rest : { ...rest, id };
    const [created] = await db
      .insert(runs)
      .values({ ...values, status: "pending" })
      .returning();
    return created;
  }

  async getRun(id: string): Promise<Run | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");
    const [run] = await db.select().from(runs).where(eq(runs.id, id));
    return run;
  }

  async listRuns(params: ListRunsParams): Promise<{ runs: Run[]; total: number }> {
    const { db } = await import("./db.js");
    const { eq, desc, asc, sql, and, or, ilike, arrayContains } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");

    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const offset = (page - 1) * limit;

    // Build conditions
    const conditions = [];
    if (params.status) {
      conditions.push(eq(runs.status, params.status as Run["status"]));
    }
    if (params.scenario) {
      conditions.push(eq(runs.scenarioName, params.scenario));
    }
    // Exact match on runs.scenario_id (Phase 50, Scenario Detail's
    // "Runs of this scenario" table) — not a substring filter.
    if (params.scenarioId) {
      conditions.push(eq(runs.scenarioId, params.scenarioId));
    }
    if (params.orgId) {
      conditions.push(eq(runs.orgId, params.orgId));
    }
    // Phase 42 RDECL-06 (D-14): a plain case-insensitive OR-chain over four
    // fields on one already-org-scoped table. No join, no search engine.
    // Every fragment is a bound parameter, never interpolated text.
    if (params.search) {
      const pattern = `%${params.search}%`;
      conditions.push(
        or(
          ilike(runs.label, pattern),
          ilike(runs.scenarioName, pattern),
          sql`coalesce(${runs.csmsProduct}, '') || ' ' || coalesce(${runs.csmsVersion}, '') ilike ${pattern}`,
          sql`coalesce(${runs.operatorMetadata} ->> 'ticket', '') ilike ${pattern}`,
        )!,
      );
    }
    // `@>` — every requested tag must be present (AND, not OR).
    if (params.tags && params.tags.length > 0) {
      conditions.push(arrayContains(runs.tags, params.tags));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // The sort column comes out of the fixed RUN_SORT_COLUMNS lookup — a
    // caller-supplied string is only ever used as a key into it (T-42-10).
    const orderBy = params.sortBy
      ? (params.sortDir === "asc" ? asc : desc)(runs[RUN_SORT_COLUMNS[params.sortBy]])
      : desc(runs.createdAt);

    const [rows, countResult] = await Promise.all([
      db
        .select()
        .from(runs)
        .where(where)
        .orderBy(orderBy)
        .limit(limit)
        .offset(offset),
      db
        .select({ count: sql<number>`cast(count(*) as int)` })
        .from(runs)
        .where(where),
    ]);

    const total = countResult[0]?.count ?? 0;
    return { runs: rows, total };
  }

  async updateRun(id: string, updates: Partial<Run>): Promise<Run | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");
    const [updated] = await db
      .update(runs)
      .set(updates)
      .where(eq(runs.id, id))
      .returning();
    return updated;
  }

  async deleteRun(id: string): Promise<boolean> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");
    const result = await db.delete(runs).where(eq(runs.id, id)).returning({ id: runs.id });
    return result.length > 0;
  }

  async getLastDeclaredMetadataForUser(userId: string): Promise<DeclaredMetadataSnapshot | null> {
    const { db } = await import("./db.js");
    const { eq, desc } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");
    const [row] = await db
      .select({
        label: runs.label,
        csmsProduct: runs.csmsProduct,
        csmsVersion: runs.csmsVersion,
        environment: runs.environment,
        tags: runs.tags,
        operatorMetadata: runs.operatorMetadata,
      })
      .from(runs)
      .where(eq(runs.userId, userId))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    return row ?? null;
  }

  async listOrgTags(orgId: string): Promise<string[]> {
    const { db } = await import("./db.js");
    const { eq, isNotNull, and } = await import("drizzle-orm");
    const { runs } = await import("@shared/schema");
    // Flattened in JS rather than with `unnest`: the runs table is small (the
    // same reason 42-RESEARCH.md Open Question 2 defers the GIN index), and a
    // plain column select keeps this driver-portable.
    const rows = await db
      .select({ tags: runs.tags })
      .from(runs)
      .where(and(eq(runs.orgId, orgId), isNotNull(runs.tags)));
    const seen = new Set<string>();
    for (const row of rows) {
      for (const tag of row.tags ?? []) seen.add(tag);
    }
    return Array.from(seen).sort();
  }

  async createScenario(scenario: InsertScenario & { orgId: string; userId: string }): Promise<Scenario> {
    const { db } = await import("./db.js");
    const { scenarios } = await import("@shared/schema");
    const [created] = await db
      .insert(scenarios)
      .values({
        ...scenario,
        vcnCount: extractVcnCount(scenario.yamlContent),
        yamlHash: computeYamlHash(scenario.yamlContent),
      })
      .returning();
    return created;
  }

  async getScenario(id: string): Promise<Scenario | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");
    const [scenario] = await db.select().from(scenarios).where(eq(scenarios.id, id));
    return scenario;
  }

  async findScenarioByYamlHash(orgId: string, yamlHash: string): Promise<Scenario | undefined> {
    const { db } = await import("./db.js");
    const { eq, and } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");
    const [scenario] = await db
      .select()
      .from(scenarios)
      .where(and(eq(scenarios.orgId, orgId), eq(scenarios.yamlHash, yamlHash)))
      .limit(1);
    return scenario;
  }

  async setScenarioYamlHash(id: string, yamlHash: string): Promise<void> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");
    // No `updatedAt` here — see the IStorage doc comment.
    await db.update(scenarios).set({ yamlHash }).where(eq(scenarios.id, id));
  }

  async listScenarios(params: ListScenariosParams): Promise<{ scenarios: Scenario[]; total: number }> {
    const { db } = await import("./db.js");
    const { eq, desc, asc, sql, and, arrayOverlaps, ilike } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");

    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const offset = (page - 1) * limit;

    const conditions = [];
    if (params.orgId !== undefined) {
      conditions.push(eq(scenarios.orgId, params.orgId));
    }
    if (params.isTemplate !== undefined) {
      conditions.push(eq(scenarios.isTemplate, params.isTemplate));
    }
    if (params.tags && params.tags.length > 0) {
      conditions.push(arrayOverlaps(scenarios.tags, params.tags));
    }
    // SCN-01: case-insensitive name substring search via Drizzle ilike (T-28-03-01: parameterized, no raw SQL concat)
    if (params.search && params.search.trim()) {
      conditions.push(ilike(scenarios.name, `%${params.search.trim()}%`));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // SCN-02: dynamic sort
    const sortBy = params.sortBy ?? "updatedAt";
    const sortDir = params.sortDir ?? "desc";
    let orderExpr;
    if (sortBy === "vcn_count") {
      orderExpr = sortDir === "asc"
        ? sql`${scenarios.vcnCount} ASC NULLS FIRST`
        : sql`${scenarios.vcnCount} DESC NULLS LAST`;
    } else if (sortBy === "name") {
      orderExpr = sortDir === "asc" ? asc(scenarios.name) : desc(scenarios.name);
    } else {
      // Default: updatedAt
      orderExpr = sortDir === "asc" ? asc(scenarios.updatedAt) : desc(scenarios.updatedAt);
    }

    const [rows, countResult] = await Promise.all([
      db
        .select()
        .from(scenarios)
        .where(where)
        .orderBy(orderExpr)
        .limit(limit)
        .offset(offset),
      db
        .select({ count: sql<number>`cast(count(*) as int)` })
        .from(scenarios)
        .where(where),
    ]);

    const total = countResult[0]?.count ?? 0;
    return { scenarios: rows, total };
  }

  async updateScenario(id: string, updates: Partial<Pick<Scenario, 'name' | 'description' | 'yamlContent' | 'tags' | 'isTemplate' | 'runDefaults'>>): Promise<Scenario | undefined> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");
    const [updated] = await db
      .update(scenarios)
      .set({
        ...updates,
        updatedAt: new Date(),
        ...(updates.yamlContent !== undefined
          ? {
              vcnCount: extractVcnCount(updates.yamlContent),
              yamlHash: computeYamlHash(updates.yamlContent),
            }
          : {}),
      })
      .where(eq(scenarios.id, id))
      .returning();
    return updated;
  }

  async deleteScenario(id: string): Promise<boolean> {
    const { db } = await import("./db.js");
    const { eq } = await import("drizzle-orm");
    const { scenarios } = await import("@shared/schema");
    const result = await db
      .delete(scenarios)
      .where(eq(scenarios.id, id))
      .returning({ id: scenarios.id });
    return result.length > 0;
  }
}

export const storage: IStorage = process.env.DATABASE_URL
  ? new DrizzleStorage()
  : new MemStorage();
