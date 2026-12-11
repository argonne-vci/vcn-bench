-- F102: add yaml_hash for the AUDIT-08 dedup lookup.
--
-- Applied by `runMigrations()` at server boot, NOT by `npm run db:push`. Push
-- wants to DROP the `session` table (connect-pg-simple owns it, so it is not in
-- shared/schema.ts) and that logs every user out. This file is registered in
-- meta/_journal.json as idx 4 — the gap is not a mistake: 0004 was applied by an
-- earlier `db:push` and was never journalled, so 4 is the next free index.
--
-- GET /api/scenarios/db/find-by-hash used to page through up to 1,000 org
-- scenarios and compute sha256 over every one of them on every request. The
-- hash is now written on the row at create and update time.
--
-- The column is nullable on purpose. Existing rows are left NULL here rather
-- than back-filled in SQL: a digest() backfill needs pgcrypto, which is not
-- guaranteed on every deployment, and a migration that fails halfway is worse
-- than a slow first request. The route back-fills NULL rows as it scans them,
-- so correctness never depends on this file doing more than adding the column.
ALTER TABLE "scenarios" ADD COLUMN "yaml_hash" text;
--> statement-breakpoint

-- The lookup is always (org_id, yaml_hash). Not unique: two scenarios in one
-- org may legitimately hold identical YAML under different names, and the route
-- returns the first match, exactly as the old scan did.
CREATE INDEX IF NOT EXISTS "scenarios_org_id_yaml_hash_idx"
  ON "scenarios" ("org_id", "yaml_hash");
