// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  text,
  uuid,
  integer,
  real,
  timestamp,
  jsonb,
  boolean,
  index,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { MAX_TAGS, MAX_TAG_LENGTH, DECLARED_FIELD_MAX_LENGTH } from "./declared-metadata.js";

export const runStatusEnum = pgEnum("run_status", [
  "pending",
  "enrolling",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  settings: jsonb("settings")
    .$type<Record<string, unknown>>()
    .default(sql`'{}'::jsonb`),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const scenarios = pgTable("scenarios", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  description: text("description"),
  yamlContent: text("yaml_content").notNull(),
  tags: text("tags").array(),
  isTemplate: boolean("is_template").notNull().default(false),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  /** Per-scenario preferred run settings (csmsUrl, evModelConfig, sampleIntervalMs, seed). */
  runDefaults: jsonb("run_defaults").$type<Record<string, unknown>>(),
  /** VCN count extracted from yamlContent at write time (D-07, SCN-02). Nullable — null for un-parseable YAML or templates without vcn_count. */
  vcnCount: integer("vcn_count"),
  /**
   * sha256(yamlContent) as 64-char lowercase hex, computed at write time (F102).
   * Backs the AUDIT-08 dedup lookup, which used to re-hash up to 1,000 documents
   * per request. Nullable: rows written before this column existed have null and
   * are filled in lazily by the find-by-hash fallback scan.
   */
  yamlHash: text("yaml_hash"),
}, (table) => [
  // The find-by-hash lookup is always (org_id, yaml_hash). Declared here as well
  // as in migrations/0005 so `npm run db:push` creates it. Not unique: two
  // scenarios in one org may hold identical YAML under different names.
  index("scenarios_org_id_yaml_hash_idx").on(table.orgId, table.yamlHash),
]);

/**
 * Phase 42 RDECL-02 — the closed key set stored in `runs.operator_metadata`.
 *
 * `.strict()` is load-bearing (T-42-04): an unknown key is REJECTED, not
 * silently stored. Free-form key/value metadata is forbidden project-wide
 * because free keys break run-history filtering — there is no fixed column or
 * chip to filter an arbitrary key on.
 *
 * The per-key caps are enforced server-side, not only in the client (T-42-03),
 * so an oversized body is rejected with the `apiError` envelope before it
 * reaches storage.
 */
export const operatorMetadataSchema = z
  .object({
    algorithm: z.string().max(DECLARED_FIELD_MAX_LENGTH.algorithm).optional(),
    ticket: z.string().max(DECLARED_FIELD_MAX_LENGTH.ticket).optional(),
    operator: z.string().max(DECLARED_FIELD_MAX_LENGTH.operator).optional(),
    notes: z.string().max(DECLARED_FIELD_MAX_LENGTH.notes).optional(),
  })
  .strict();

export type OperatorMetadata = z.infer<typeof operatorMetadataSchema>;

export const runs = pgTable("runs", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  scenarioName: text("scenario_name").notNull(),
  vcnCount: integer("vcn_count").notNull(),
  status: runStatusEnum("status").notNull().default("pending"),
  score: real("score"),
  telemetryPath: text("telemetry_path"),
  totalEnergyKwh: real("total_energy_kwh"),
  peakPowerKw: real("peak_power_kw"),
  durationSeconds: real("duration_seconds"),
  avgTrackingError: real("avg_tracking_error"),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  loadType: text("load_type").default("EVSE/EV"),
  protocol: text("protocol").default("OCPP 1.6J"),
  evModelConfig: jsonb("ev_model_config").$type<Record<string, unknown>>(),
  metricsJson: jsonb("metrics_json").$type<Record<string, unknown>>(),
  scenarioId: uuid("scenario_id").references(() => scenarios.id),
  // Phase 41 RMETA-01..05 — measured run provenance. All six are nullable with
  // no default: a column stays NULL until the bridge has resolved the value it
  // actually used, never backfilled from the request body (D-02). See
  // migrations/0006_run_provenance.sql.
  csmsUrl: text("csms_url"),
  seed: integer("seed"),
  concurrency: integer("concurrency"),
  sampleIntervalMs: integer("sample_interval_ms"),
  siteCapKw: real("site_cap_kw"),
  appVersion: text("app_version"),
  // Phase 42 RDECL-01/RDECL-02 — operator-declared run metadata. The mirror
  // image of the six measured columns above: these are typed by a person and
  // are never evidence. Five real columns because they are filtered/searched/
  // sorted on; `operatorMetadata` is jsonb because its closed four-key set is
  // display-only (D-08). All nullable, no defaults. See
  // migrations/0007_operator_declared_metadata.sql.
  label: text("label"),
  csmsProduct: text("csms_product"),
  csmsVersion: text("csms_version"),
  environment: text("environment"),
  tags: text("tags").array(),
  operatorMetadata: jsonb("operator_metadata").$type<OperatorMetadata>(),
  // Phase 42 plan 42-10, D-05 — ratified by the human operator on 2026-09-28.
  // Nullable, no default: absent on every run that predates this migration
  // and on any run whose declared metadata has never been edited. Stamped
  // ONLY by the PATCH handler from the authenticated session, never from a
  // request body (T-42-43). See migrations/0008_run_metadata_edit_trail.sql.
  metadataEditedAt: timestamp("metadata_edited_at"),
  metadataEditedBy: uuid("metadata_edited_by").references(() => users.id),
});

export const insertUserSchema = createInsertSchema(users).pick({
  username: true,
  password: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

export type Organization = typeof organizations.$inferSelect;
export type InsertOrganization = typeof organizations.$inferInsert;

export type Scenario = typeof scenarios.$inferSelect;
export type InsertScenario = typeof scenarios.$inferInsert;

export const insertScenarioSchema = createInsertSchema(scenarios).pick({
  name: true,
  description: true,
  yamlContent: true,
  tags: true,
  isTemplate: true,
  runDefaults: true,
});

export type Run = typeof runs.$inferSelect;
export type InsertRun = typeof runs.$inferInsert;

// ---------------------------------------------------------------------------
// Site limit schedule types (Phase 31 — OPTIVGI-01)
// kw uses .nonnegative() (accepts 0) per REVIEWS HIGH #2 in Plan 01, matching
// the sidecar validation contract for full-curtailment (0 kW) DR scenarios.
// ---------------------------------------------------------------------------

export const siteLimitStepSchema = z.object({
  offset_s: z.number().nonnegative(),
  kw: z.number().nonnegative(),
});

export type SiteLimitStep = z.infer<typeof siteLimitStepSchema>;
export const siteLimitScheduleSchema = z.array(siteLimitStepSchema);
export type SiteLimitSchedule = z.infer<typeof siteLimitScheduleSchema>;

// ---------------------------------------------------------------------------
// Scenario content type (REVIEWS MED #8 — avoid `as any` in score.ts)
// The DB Scenario type (typeof scenarios.$inferSelect) carries YAML as text.
// ScenarioContent is the PARSED YAML shape that scoring/bridge code operates on.
// It includes site_limit_schedule so callers can access it without `(x as any)`.
// ---------------------------------------------------------------------------

export interface ScenarioContent {
  site_limit_schedule?: SiteLimitSchedule;
  /** Static fleet cap, written by the builder at scenarioBuilder.ts:279. */
  model?: { site_cap_kw?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export const evModelConfigSchema = z.object({
  default: z.string().min(1),
  overrides: z.record(z.string(), z.string()).default({}),
  seed: z.number().int().nullable().default(null),
  pool: z.array(z.string()).nullable().default(null),
});

export type EvModelConfig = z.infer<typeof evModelConfigSchema>;

/**
 * Preferred run settings stored alongside a scenario. All fields optional —
 * any field left undefined falls back to the modal/global defaults at run
 * time.
 */
export const runDefaultsSchema = z.object({
  csmsUrl: z.string().url().optional(),
  evModelConfig: evModelConfigSchema.optional(),
  sampleIntervalMs: z.number().int().positive().optional(),
  seed: z.number().int().optional(),
  concurrency: z.number().int().positive().optional(),
  siteCapKw: z.number().positive().optional(),
});

export type RunDefaults = z.infer<typeof runDefaultsSchema>;

/**
 * Phase 42 RDECL-01/RDECL-02 — the nine operator-declared fields, shared by the
 * create body and the PATCH body so the two can never drift apart. Every field
 * is optional: a run that declares nothing behaves exactly as it did before
 * Phase 42.
 *
 * These values are typed by a person. Nothing downstream may treat one as
 * measured evidence (T-42-06).
 */
const declaredMetadataFields = {
  label: z.string().max(DECLARED_FIELD_MAX_LENGTH.label).optional(),
  csmsProduct: z.string().max(DECLARED_FIELD_MAX_LENGTH.csmsProduct).optional(),
  csmsVersion: z.string().max(DECLARED_FIELD_MAX_LENGTH.csmsVersion).optional(),
  environment: z.string().max(DECLARED_FIELD_MAX_LENGTH.environment).optional(),
  tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS).optional(),
  operatorMetadata: operatorMetadataSchema.optional(),
} as const;

export const createRunRequestSchema = z
  .object({
    /** Filename in scenario/examples/ (without .yaml). Mutually exclusive with scenarioId. */
    scenario: z.string().min(1).optional(),
    /** DB scenario UUID — server loads yamlContent from storage. Mutually exclusive with scenario. */
    scenarioId: z.string().uuid().optional(),
    vcnCount: z.number().int().positive().max(2000, 'VCN count cannot exceed 2000').optional(),
    csmsUrl: z.string().url().optional(),
    seed: z.number().int().optional(),
    sampleIntervalMs: z.number().int().positive().optional(),
    evModelConfig: evModelConfigSchema.optional(),
    concurrency: z.number().int().positive().max(100).optional(),
    siteCapKw: z.number().positive().optional(),
    ...declaredMetadataFields,
  })
  .refine((d) => Boolean(d.scenario) !== Boolean(d.scenarioId), {
    message: "Provide exactly one of `scenario` (filename) or `scenarioId` (DB id)",
    path: ["scenario"],
  });

export type CreateRunRequest = z.infer<typeof createRunRequestSchema>;

/**
 * Phase 42 RDECL-03 — the body of `PATCH /api/runs/:id/metadata` (plan 42-03).
 *
 * The same nine declared fields, all optional, with no `.refine()`: a PATCH
 * names an existing run in its path, so the scenario/scenarioId mutual
 * exclusion that `createRunRequestSchema` enforces does not apply here.
 */
export const updateRunMetadataSchema = z.object(declaredMetadataFields);

export type UpdateRunMetadata = z.infer<typeof updateRunMetadataSchema>;
