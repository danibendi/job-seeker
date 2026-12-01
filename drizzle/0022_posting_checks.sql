-- DEV-129: daily posting re-checks. Additive and repeatable: existing roles keep their
-- status, and a null "seen open" date means the role counts as seen open when found.
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_check_result" varchar(20);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_check_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_seen_open_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_moved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_moved_reason" varchar(20);--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "posting_brought_back_at" timestamp with time zone;