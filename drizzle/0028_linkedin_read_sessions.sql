-- LinkedIn is read in small sittings. One row per sitting records what it was
-- allowed, what it did and why it stopped (numbers only), so the app can keep
-- to a daily allowance, rest after trouble and start each day's reading at a
-- different time. Existing rows are untouched, and with no rows the first
-- sitting is simply allowed. IF NOT EXISTS keeps every step repeatable.
CREATE TABLE IF NOT EXISTS "linkedin_read_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid,
	"attempt" integer DEFAULT 1 NOT NULL,
	"purpose" varchar(20) DEFAULT 'planned' NOT NULL,
	"local_date" date NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"allowed_result_pages" integer NOT NULL,
	"allowed_job_pages" integer NOT NULL,
	"allowed_seconds" integer NOT NULL,
	"result_pages" integer,
	"job_pages" integer,
	"seconds" integer,
	"stop_reason" varchar(40),
	"trouble" varchar(30),
	"earlier_trouble" varchar(30),
	"left_job_pages" integer,
	"left_searches" integer,
	"connection_country" varchar(2),
	"traffic_mb" double precision,
	"cost_usd" double precision,
	"browser_closed" boolean,
	"record" jsonb
);
--> statement-breakpoint
ALTER TABLE "linkedin_read_sessions" ADD COLUMN IF NOT EXISTS "traffic_mb" double precision;--> statement-breakpoint
ALTER TABLE "linkedin_read_sessions" ADD COLUMN IF NOT EXISTS "cost_usd" double precision;--> statement-breakpoint
ALTER TABLE "linkedin_read_sessions" ADD COLUMN IF NOT EXISTS "browser_closed" boolean;--> statement-breakpoint
ALTER TABLE "linkedin_read_sessions" ADD COLUMN IF NOT EXISTS "earlier_trouble" varchar(30);--> statement-breakpoint
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "rest_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "rest_cause" varchar(20);--> statement-breakpoint
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "next_read_at" timestamp with time zone;--> statement-breakpoint
-- A connection made before readings were paced has no sign-in country. It is
-- kept as it is and not read until the owner signs in again.
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "signin_connection" varchar(8);--> statement-breakpoint
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "signin_browser_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "signin_earlier_browser_until" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "linkedin_read_sessions" ADD CONSTRAINT "linkedin_read_sessions_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "linkedin_read_sessions_day_idx" ON "linkedin_read_sessions" USING btree ("local_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "linkedin_read_sessions_started_idx" ON "linkedin_read_sessions" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "linkedin_read_sessions_task_attempt_idx" ON "linkedin_read_sessions" USING btree ("task_id","attempt");--> statement-breakpoint
ALTER TABLE "linkedin_read_sessions" ADD COLUMN IF NOT EXISTS "stage_finished" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Keep every attempt's listing and pending descriptions, including those from
-- before attempts had separate runs. Install the replacement key first.
ALTER TABLE "linkedin_search_runs" ADD COLUMN IF NOT EXISTS "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "linkedin_search_runs_task_track_attempt_unique" ON "linkedin_search_runs" USING btree ("task_id","track","attempt");--> statement-breakpoint
DROP INDEX IF EXISTS "linkedin_search_runs_task_track_unique";
