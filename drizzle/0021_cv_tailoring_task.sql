-- CV tailoring becomes its own background task. A proposal keeps a copy of the CV
-- it was written against, so accepted wording lands in a CV for that role while
-- the CV variant stays unchanged. IF NOT EXISTS keeps every step repeatable.
ALTER TYPE "public"."agent_task_kind" ADD VALUE IF NOT EXISTS 'cv_tailor';--> statement-breakpoint
ALTER TABLE "cv_tailorings" ADD COLUMN IF NOT EXISTS "request_id" uuid;--> statement-breakpoint
ALTER TABLE "cv_tailorings" ADD COLUMN IF NOT EXISTS "base_content_md" text;--> statement-breakpoint
ALTER TABLE "cv_tailorings" ADD COLUMN IF NOT EXISTS "source_version" integer;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cv_tailorings" ADD CONSTRAINT "cv_tailorings_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cv_tailorings_request_idx" ON "cv_tailorings" USING btree ("request_id");--> statement-breakpoint
-- Earlier "Tailor my CV" buttons queued an ordinary question. Those requests now
-- belong to CV tailoring. Any still waiting or running would only produce a text
-- answer, so they stop here and the owner can retry or dismiss them.
-- Only text the old button wrote for that exact role; anything else stays a question.
UPDATE "requests" SET "purpose" = 'cv_tailoring'
  FROM "jobs" JOIN "companies" ON "companies"."id" = "jobs"."company_id"
  WHERE "requests"."purpose" = 'question' AND "requests"."job_id" = "jobs"."id"
    AND "requests"."text" = 'Tailor my CV for ' || "jobs"."title" || ' at ' || "companies"."name";--> statement-breakpoint
UPDATE "agent_tasks" SET
    "status" = 'cancelled',
    "claimed_by" = NULL,
    "claim_token_hash" = NULL,
    "lease_expires_at" = NULL,
    "last_error" = 'CV tailoring now prepares a proposal to review; retry the request to start it.',
    "completed_at" = now(),
    "updated_at" = now()
  WHERE "kind" = 'question'
    AND "status" IN ('queued', 'running', 'waiting_for_user')
    AND "request_id" IN (SELECT "id" FROM "requests" WHERE "purpose" = 'cv_tailoring');--> statement-breakpoint
-- Mark every question task of those requests as replaced, so Activity offers no Retry
-- that would run the old question again (the request's own Retry starts tailoring).
UPDATE "agent_tasks" SET "checkpoint" = "checkpoint" || '{"supersededBy":"cv_tailor"}'::jsonb
  WHERE "kind" = 'question'
    AND "request_id" IN (SELECT "id" FROM "requests" WHERE "purpose" = 'cv_tailoring');--> statement-breakpoint
-- A new enum label cannot be used in the transaction that adds it. That covers
-- 'cv_tailor' above (hence the text comparison). On some PostgreSQL versions (16,
-- not 18) it also covers 'failed' when an empty database runs 0002 and this file
-- in one transaction, as Drizzle applies all pending migrations together.
-- PL/pgSQL analyses the UPDATE only when it runs, and an empty database has no
-- matching requests, so the guard keeps a fresh install from reading 'failed'.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "requests"
      WHERE "purpose" = 'cv_tailoring' AND "status" IN ('open', 'in_progress')
        AND NOT EXISTS (SELECT 1 FROM "agent_tasks" WHERE "agent_tasks"."request_id" = "requests"."id" AND "agent_tasks"."kind"::text = 'cv_tailor')
  ) THEN
    UPDATE "requests" SET
        "status" = 'failed',
        "error_md" = 'CV tailoring now prepares a proposal to review; retry to start it.',
        "updated_at" = now()
      WHERE "purpose" = 'cv_tailoring' AND "status" IN ('open', 'in_progress')
        AND NOT EXISTS (SELECT 1 FROM "agent_tasks" WHERE "agent_tasks"."request_id" = "requests"."id" AND "agent_tasks"."kind"::text = 'cv_tailor');
  END IF;
END $$;
