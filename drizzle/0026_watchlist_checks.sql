-- Searches check due Watchlist sites (DEV-132). Each check, and every role a
-- check saw with what a search decided about it, is kept in its own table;
-- watchlist_items is unchanged. The "watchlist" search source stays off until
-- the operator turns on "Watchlist sites". IF NOT EXISTS keeps every step repeatable.
CREATE TABLE IF NOT EXISTS "watchlist_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"watchlist_item_id" uuid NOT NULL,
	"task_id" uuid,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"method" varchar(20) NOT NULL,
	"job_system" varchar(20),
	"outcome" varchar(20) NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"open_count" integer,
	"new_count" integer,
	"error" text,
	"note_md" text
);
--> statement-breakpoint
ALTER TABLE "watchlist_checks" ADD COLUMN IF NOT EXISTS "complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "watchlist_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"watchlist_item_id" uuid NOT NULL,
	"external_id" varchar(1000) NOT NULL,
	"title" varchar(500) NOT NULL,
	"location" text,
	"url" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"first_check_id" uuid,
	"decision" varchar(20) DEFAULT 'pending' NOT NULL,
	"decision_note" text,
	"job_id" uuid,
	"decided_at" timestamp with time zone,
	"decided_by_task_id" uuid
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_checks" ADD CONSTRAINT "watchlist_checks_watchlist_item_id_watchlist_items_id_fk" FOREIGN KEY ("watchlist_item_id") REFERENCES "public"."watchlist_items"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_checks" ADD CONSTRAINT "watchlist_checks_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_roles" ADD CONSTRAINT "watchlist_roles_watchlist_item_id_watchlist_items_id_fk" FOREIGN KEY ("watchlist_item_id") REFERENCES "public"."watchlist_items"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_roles" ADD CONSTRAINT "watchlist_roles_first_check_id_watchlist_checks_id_fk" FOREIGN KEY ("first_check_id") REFERENCES "public"."watchlist_checks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_roles" ADD CONSTRAINT "watchlist_roles_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "watchlist_roles" ADD CONSTRAINT "watchlist_roles_decided_by_task_id_agent_tasks_id_fk" FOREIGN KEY ("decided_by_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watchlist_checks_item_idx" ON "watchlist_checks" USING btree ("watchlist_item_id","checked_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "watchlist_checks_task_item_unique" ON "watchlist_checks" USING btree ("task_id","watchlist_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "watchlist_roles_item_external_unique" ON "watchlist_roles" USING btree ("watchlist_item_id","external_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watchlist_roles_pending_idx" ON "watchlist_roles" USING btree ("decision","watchlist_item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watchlist_roles_first_check_idx" ON "watchlist_roles" USING btree ("first_check_id");
