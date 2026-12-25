-- The owner connects LinkedIn from Settings. A worker opens a hosted sign-in
-- browser as its own task kind, and one row records the connection. A missing
-- row means "not connected", so a fresh database searches without LinkedIn.
-- IF NOT EXISTS keeps every step repeatable.
ALTER TYPE "public"."agent_task_kind" ADD VALUE IF NOT EXISTS 'linkedin_signin';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "linkedin_connection" (
	"id" varchar(40) PRIMARY KEY DEFAULT 'owner' NOT NULL,
	"status" varchar(20) DEFAULT 'not_connected' NOT NULL,
	"account_name" varchar(200),
	"connected_at" timestamp with time zone,
	"signed_out_at" timestamp with time zone,
	"signin_task_id" uuid,
	"signin_live_url" text,
	"signin_ready_at" timestamp with time zone,
	"signin_expires_at" timestamp with time zone,
	"signin_outcome" varchar(20),
	"signin_ended_at" timestamp with time zone,
	"signin_cleanup_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Pre-release builds of this migration created the table without this column.
ALTER TABLE "linkedin_connection" ADD COLUMN IF NOT EXISTS "signin_cleanup_until" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "linkedin_connection" ADD CONSTRAINT "linkedin_connection_signin_task_id_agent_tasks_id_fk" FOREIGN KEY ("signin_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
