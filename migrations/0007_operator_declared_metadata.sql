-- Phase 42 RDECL-01/RDECL-02: operator-declared run metadata.
--
-- Applied by `runMigrations()` at server boot, NOT by `npm run db:push`. Push
-- wants to DROP the `session` table (connect-pg-simple owns it, so it is not in
-- shared/schema.ts) and that logs every user out. This file is registered in
-- meta/_journal.json as idx 6 — the idx sequence is contiguous and does not
-- line up with the file numbers, because 0004 was applied by an earlier
-- `db:push` and was never journalled.
--
-- Six columns record what a PERSON typed about a run, as opposed to Phase 41's
-- six columns which record what the bridge MEASURED. These values are never
-- evidence: nothing downstream may treat a declared value as a confirmed one.
-- Five are real columns because they are filtered, searched or sorted on;
-- `operator_metadata` is jsonb because its four keys (algorithm, ticket,
-- operator, notes) are display-only and a closed zod key set is cheaper to
-- change than a migration (D-08).
--
-- All six are nullable with no default — a run that declares nothing behaves
-- exactly as it did before Phase 42. No index: the runs table is small and an
-- unrequested GIN index is the kind of one-way change this milestone exists to
-- avoid (42-RESEARCH.md Open Question 2). The two edit-trail columns (D-05)
-- are deliberately absent: that change is unratified and isolated behind a
-- human decision in plan 42-10. See 42-02-PLAN.md for their names.
ALTER TABLE "runs" ADD COLUMN "label" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "csms_product" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "csms_version" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "environment" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "tags" text[];
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "operator_metadata" jsonb;
