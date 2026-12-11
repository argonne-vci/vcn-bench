-- Phase 42 plan 42-10, D-05: the operator-declared metadata edit trail.
--
-- Applied by `runMigrations()` at server boot, NOT by `npm run db:push` — see
-- migrations/0007_operator_declared_metadata.sql for why. Registered in
-- meta/_journal.json as idx 7.
--
-- These two columns were proposed by a Chief of Staff agent AGAINST the
-- tool's own recommendation ("no trail") and sat unratified through plans
-- 42-02/42-03/42-07 (which deliberately shipped without them). The plain
-- yes/no checkpoint in plan 42-10 put the question to the human operator
-- directly, who ratified YES on 2026-09-28. Shipped as their OWN migration,
-- separate from 0007, so an unratified "no" would have cost nothing.
--
-- `metadata_edited_by` is a nullable uuid FK to users.id, following the same
-- idiom as runs.user_id / runs.org_id. It is stamped ONLY from the
-- authenticated session in the PATCH handler, never from the request body
-- (T-42-43) — a client cannot claim to be a different editor.
ALTER TABLE "runs" ADD COLUMN "metadata_edited_at" timestamp;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "metadata_edited_by" uuid REFERENCES "users"("id");
