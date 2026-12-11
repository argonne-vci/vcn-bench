-- Phase 41 RMETA-01..05: measured run provenance.
--
-- Applied by `runMigrations()` at server boot, NOT by `npm run db:push`. Push
-- wants to DROP the `session` table (connect-pg-simple owns it, so it is not in
-- shared/schema.ts) and that logs every user out. This file is registered in
-- meta/_journal.json as idx 5 — the gap between idx 3 (tag 0003) and idx 4
-- (tag 0005) is not a mistake: 0004 was applied by an earlier `db:push` and was
-- never journalled, so the file-number sequence and the idx sequence do not
-- line up. idx 5 is simply the next free journal slot.
--
-- Six columns record what a run was actually pointed at, even when the run
-- fails before completion — the CSMS URL, the resolved seed, the resolved
-- concurrency, the meter sample interval, the effective site cap, and the
-- server's app version at run time. All six are nullable with no default: a
-- column stays NULL until the bridge has resolved the value it actually used.
-- A column populated from the request body's copy of a value, rather than the
-- value the bridge measured, would be exactly the false-evidence failure this
-- milestone exists to prevent.
ALTER TABLE "runs" ADD COLUMN "csms_url" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "seed" integer;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "concurrency" integer;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "sample_interval_ms" integer;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "site_cap_kw" real;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "app_version" text;
