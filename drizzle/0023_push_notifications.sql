CREATE TABLE IF NOT EXISTS "push_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" varchar(200) NOT NULL,
	"auth" varchar(64) NOT NULL,
	"scope" varchar(20) DEFAULT 'all' NOT NULL,
	"last_delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_key" varchar(240) NOT NULL,
	"category" varchar(40) NOT NULL,
	"request_id" uuid,
	"title" varchar(200),
	"body" text,
	"url" varchar(500),
	"ready_by" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"delivered_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"retry_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"delivered" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "push_devices_endpoint_unique" ON "push_devices" USING btree ("endpoint");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "push_messages_key_unique" ON "push_messages" USING btree ("message_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_messages_pending_idx" ON "push_messages" USING btree ("sent_at","created_at");