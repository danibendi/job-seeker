ALTER TYPE "public"."agent_task_kind" ADD VALUE IF NOT EXISTS 'search_review';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "search_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" varchar(30) DEFAULT 'questions_pending' NOT NULL,
	"note_md" text,
	"questions" jsonb,
	"answers" jsonb,
	"changes" jsonb,
	"based_on_hash" varchar(64),
	"previous_settings" jsonb,
	"applied_hash" varchar(64),
	"applied_change_ids" jsonb,
	"applied_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "search_reviews_status_idx" ON "search_reviews" USING btree ("status","created_at");