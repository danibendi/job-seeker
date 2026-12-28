import postgres from "postgres";

async function seed() {
  const databaseUrl = process.env.DATABASE_URL;
  const database = new URL(databaseUrl ?? "postgresql://invalid");
  if (process.env.JOB_SEEKER_DISPOSABLE_DATABASE !== "true"
    || !["postgres:", "postgresql:"].includes(database.protocol)
    || database.hostname !== "127.0.0.1"
    || (process.env.DATABASE_URL_UNPOOLED && process.env.DATABASE_URL_UNPOOLED !== databaseUrl)) {
    throw new Error("An opted-in, disposable loopback database is required.");
  }

  const sql = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
  try {
    await sql.begin(async (tx) => {
      const [demo] = await tx`select 1 from activity_log where type = 'demo_seeded' and payload @> '{"synthetic":true}'`;
      if (!demo) throw new Error("The fictional demo must be loaded first.");

      const [parent] = await tx`select id, created_at from agent_tasks where kind = 'search' and payload @> '{"demo":true}'`;
      // Older tasks render below the parent search, so a jump to it can scroll it to the top
      // of the screen instead of stopping at the end of the page (DEV-179).
      for (let hour = 1; hour <= 5; hour++) {
        await tx`insert into agent_tasks (kind, executor, status, dedupe_key, attempt_count, completed_at, created_at, updated_at, result)
          values ('question', 'api', 'succeeded', ${`browser-navigation:older-${hour}`}, 1,
            ${parent.created_at}::timestamptz - make_interval(hours => ${hour}), ${parent.created_at}::timestamptz - make_interval(hours => ${hour}),
            ${parent.created_at}::timestamptz - make_interval(hours => ${hour}), ${sql.json({ summary: "Synthetic older task for the browser check." })})`;
      }
      await tx`insert into agent_tasks (kind, executor, status, dedupe_key, attempt_count, last_error, completed_at, created_at, updated_at)
        values ('search', 'api', 'failed', 'browser-navigation:failed-search', 1, 'Synthetic search failure for the browser check.',
          ${parent.created_at}::timestamptz - interval '1 day', ${parent.created_at}::timestamptz - interval '1 day', ${parent.created_at}::timestamptz - interval '1 day')`;
      const [held] = await tx`insert into agent_tasks (kind, executor, status, dedupe_key, parent_task_id)
        values ('linkedin_evaluate', 'codex', 'queued', 'browser-navigation:held', ${parent.id}) returning id`;
      await tx`insert into agent_worker_pauses (worker_id, executor, reason, task_id)
        values ('fictional-browser-worker', 'codex', 'usage_limit', ${held.id})`;

      // The two viewports retry different requests. Neither needs a real worker.
      await tx`insert into requests (text, status, purpose, error_md)
        values ('Review the fictional phone CV', 'failed', 'question', 'Synthetic failure for the browser check.')`;
    });
  } finally {
    await sql.end();
  }
  console.log("Loaded fictional browser navigation fixtures.");
}

seed().catch(() => {
  console.error("Browser fixtures failed. Use a freshly migrated, disposable loopback database with the fictional demo loaded.");
  process.exitCode = 1;
});
