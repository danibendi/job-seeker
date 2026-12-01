-- Records when the owner last opened a role's original posting, so Home can ask
-- "Did you apply?". Additive and repeatable: IF NOT EXISTS makes a re-run a no-op.
CREATE TABLE IF NOT EXISTS "job_posting_opens" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	CONSTRAINT "job_posting_opens_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action
);
