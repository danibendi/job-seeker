-- Activity → Searches says what each public web search covered (DEV-285): one
-- run per search, its role and place pairs, and what was decided about each
-- vacancy. Only hashes, reasons and counts are kept, never search words, titles
-- or links. Earlier searches get no rows and look as before. IF NOT EXISTS
-- keeps every step repeatable.
CREATE TABLE IF NOT EXISTS "web_search_pairs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"pair_index" integer NOT NULL,
	"run_order" integer NOT NULL,
	"planned" boolean NOT NULL,
	"missed" boolean DEFAULT false NOT NULL,
	"role" text NOT NULL,
	"city" text NOT NULL,
	"country_code" varchar(2) NOT NULL,
	"mode" varchar(10) NOT NULL,
	"work_modes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"radius_km" integer,
	"outcome" varchar(20),
	"query_hash" varchar(64),
	"recorded_at" timestamp with time zone,
	"state" varchar(20)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "web_search_runs" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"policy_hash" varchar(64) NOT NULL,
	"skipped" varchar(20),
	"search_limit" integer NOT NULL,
	"posting_limit" integer,
	"deadline_at" timestamp with time zone NOT NULL,
	"previous_run_at" timestamp with time zone,
	"evidence" jsonb NOT NULL,
	"stop_reason" varchar(30),
	"report" jsonb,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "web_search_vacancies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pair_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"link_hash" varchar(64) NOT NULL,
	"identity_hash" varchar(64) NOT NULL,
	"opened_hash" varchar(64),
	"known" boolean NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"job_id" uuid,
	"reason" varchar(20)
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "web_search_pairs" ADD CONSTRAINT "web_search_pairs_task_id_web_search_runs_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."web_search_runs"("task_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "web_search_runs" ADD CONSTRAINT "web_search_runs_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "web_search_vacancies" ADD CONSTRAINT "web_search_vacancies_pair_id_web_search_pairs_id_fk" FOREIGN KEY ("pair_id") REFERENCES "public"."web_search_pairs"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "web_search_vacancies" ADD CONSTRAINT "web_search_vacancies_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "web_search_pairs_task_pair_unique" ON "web_search_pairs" USING btree ("task_id","pair_index");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "web_search_pairs_task_query_unique" ON "web_search_pairs" USING btree ("task_id","query_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "web_search_runs_finished_idx" ON "web_search_runs" USING btree ("finished_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "web_search_vacancies_pair_position_unique" ON "web_search_vacancies" USING btree ("pair_id","position");
