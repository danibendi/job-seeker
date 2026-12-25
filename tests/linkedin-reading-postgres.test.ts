/**
 * How much LinkedIn is read, when, and what stops it, against a real
 * PostgreSQL database: the planner, the claim gate, the record of each reading,
 * the rests after trouble and the scan state a reading works from. Time and
 * the planner's randomness are injected. Runs only with an explicitly
 * disposable, migrated database, and on its own (it rewrites the owner's
 * search, schedule and LinkedIn connection rows):
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/linkedin-reading-postgres.test.ts
 *
 * Everything in it is synthetic. Nothing here opens a browser or LinkedIn.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Tasks = typeof import("../src/lib/agent-tasks");
type Scan = typeof import("../src/lib/linkedin-scan");
type Connection = typeof import("../src/lib/linkedin-connection-store");
type LinkedinStore = typeof import("../src/lib/linkedin-store");
type Labels = typeof import("../src/lib/linkedin-search-labels");
type Db = typeof import("../src/db");
type Schema = typeof import("../src/db/schema");
type Claim = NonNullable<Awaited<ReturnType<Tasks["claimAgentTask"]>>>;

// A Monday. The owner's timezone is UTC here, so local time is the time written.
const DAY = "2031-03-10";
const day = (offset: number) => new Date(Date.parse(`${DAY}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const at = (time: string, offset = 0) => new Date(`${day(offset)}T${time}:00Z`);
const worker = { workerId: "synthetic-worker", executor: "codex" as const };
const FULL = { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1800 };
const PACING_ENV = Object.keys(process.env).filter((name) => name.startsWith("COMPASS_LINKEDIN_"));

/** A worker's own record of one reading. */
function pace(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, resultPages: 4, jobPages: 12, seconds: 900, stopReason: "finished", trouble: null,
    left: { jobPages: 0, searches: 0 }, connection: { mode: "managed", country: "zz", addressStable: true },
    ...over,
  };
}

describe.skipIf(!enabled)("LinkedIn reading on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let tasks: Tasks;
  let scan: Scan;
  let connectionStore: Connection;
  let linkedinStore: LinkedinStore;
  let labels: Labels;
  let db: Db;
  let schema: Schema;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    // The defaults are what is tested; a setting from the shell would change them.
    for (const name of PACING_ENV) { saved[name] = process.env[name]; delete process.env[name]; }
    sql = postgres(url!, { max: 2 });
    db = await import("../src/db");
    schema = await import("../src/db/schema");
    tasks = await import("../src/lib/agent-tasks");
    scan = await import("../src/lib/linkedin-scan");
    connectionStore = await import("../src/lib/linkedin-connection-store");
    linkedinStore = await import("../src/lib/linkedin-store");
    labels = await import("../src/lib/linkedin-search-labels");
  });

  afterAll(async () => {
    for (const name of PACING_ENV) if (saved[name] !== undefined) process.env[name] = saved[name];
    await sql?.end();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: at("05:00") });
    await sql`delete from linkedin_read_sessions`;
    await sql`delete from linkedin_search_runs`;
    await sql`delete from linkedin_ingest_receipts`;
    await sql`delete from agent_schedule_occurrences`;
    await sql`update linkedin_connection set signin_task_id = null`;
    await sql`delete from agent_tasks where kind in ('search', 'linkedin_signin', 'linkedin_evaluate')`;
    await sql`delete from linkedin_snapshots`;
    await sql`delete from requests where purpose in ('search_now', 'scheduled_search')`;
    await sql`insert into agent_execution_settings (id, search_executor, evaluation_executor, search_sources) values ('owner', 'codex', 'codex', ${["linkedin", "public"]})
      on conflict (id) do update set search_executor = 'codex', evaluation_executor = 'codex', search_sources = excluded.search_sources`;
    await sql`insert into search_settings (id) values ('owner') on conflict do nothing`;
    await sql`update search_settings set target_roles = ${["Design Program Manager"]}, schedule = ${sql.json({ enabled: true, frequency: "daily", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    await sql`insert into notification_preferences (id, time_zone) values ('owner', 'UTC') on conflict (id) do update set time_zone = 'UTC'`;
    await sql`insert into linkedin_connection (id, status, account_name, connected_at) values ('owner', 'connected', 'Synthetic Account', '2030-01-01T00:00:00Z')
      on conflict (id) do update set status = 'connected', account_name = 'Synthetic Account', connected_at = '2030-01-01T00:00:00Z', signed_out_at = null,
        signin_task_id = null, signin_live_url = null, signin_ready_at = null, signin_expires_at = null, signin_outcome = null, signin_ended_at = null,
        signin_cleanup_until = null, rest_until = null, rest_cause = null, next_read_at = null`;
  });

  afterEach(() => { vi.useRealTimers(); });

  const connection = async () => (await sql`select * from linkedin_connection where id = 'owner'`)[0];
  const sessions = () => sql`select *, local_date::text as local_day from linkedin_read_sessions order by started_at`;
  const searches = () => sql`select * from agent_tasks where kind = 'search' order by created_at`;
  const taskRow = async (id: string) => (await db.getDb().select().from(schema.agentTasks).where((await import("drizzle-orm")).eq(schema.agentTasks.id, id)))[0];
  const grant = (claim: Claim) => ({ workerId: claim.task.claimedBy ?? worker.workerId, claimToken: claim.claimToken });

  /** A worker asks for work. Its lease is long, as a working worker keeps renewing it. */
  async function claimAt(now: Date, workerId = worker.workerId, leaseSeconds = 7_200) {
    vi.setSystemTime(now);
    return tasks.claimAgentTask({ ...worker, workerId, now, leaseSeconds });
  }

  /** A planned reading whose drawn start is `time`, claimed at that minute. */
  async function plannedReading(time: Date, leaseSeconds?: number) {
    await sql`update linkedin_connection set next_read_at = ${time} where id = 'owner'`;
    const before = new Date(time.getTime() - 5 * 60_000);
    vi.setSystemTime(before);
    expect(await tasks.runLinkedinReadTick(before, () => 0)).toEqual({ state: "queued", created: true });
    return claimAt(time, worker.workerId, leaseSeconds);
  }

  /**
   * A planned reading as the planner queues it, for a start the planner itself
   * would no longer queue: what a worker finds when the day changed after queueing.
   */
  async function queuedReading(slot: Date, queuedAt = new Date(slot.getTime() - 5 * 60_000)) {
    vi.setSystemTime(queuedAt);
    const scope = `synthetic-scope-${slot.toISOString()}`;
    const queued = await tasks.enqueueSearchTask({
      purpose: "scheduled_search", text: "Read new LinkedIn roles", scheduledFor: slot, availableAt: slot,
      dedupeKey: `owner:linkedin-reading:${slot.toISOString()}`, sources: ["linkedin"],
      scopeKey: `${scope}:linkedin`, payload: { linkedinSitting: true, linkedinScopeKey: scope },
    });
    expect(queued.created).toBe(true);
    return queued.task;
  }

  const plannedTasks = async () => (await searches()).filter((task) => task.payload.linkedinSitting === true);

  /** The owner asks to sign in again: a sign-in waits for a worker, as Settings queues it. */
  async function queueSignin(now: Date) {
    vi.setSystemTime(now);
    const { task } = await tasks.enqueueAgentTask({ kind: "linkedin_signin", executor: "codex", dedupeKey: `synthetic-signin:${randomUUID()}`, maxAttempts: 1, payload: { windowSeconds: 1_800, mode: "switch" } });
    await sql`update linkedin_connection set signin_task_id = ${task.id}, signin_outcome = null, signin_ended_at = null, signin_ready_at = null, signin_live_url = null,
      signin_cleanup_until = null, signin_expires_at = ${new Date(now.getTime() + 1_800_000)} where id = 'owner'`;
    return task;
  }

  /** A worker that can open sign-ins asks for one. */
  async function signinWorker(now: Date, workerId = "signin-worker") {
    vi.setSystemTime(now);
    return tasks.claimAgentTask({ ...worker, workerId, kinds: ["linkedin_signin"], now, leaseSeconds: 2_400 });
  }

  /** A finished reading from an earlier day, with what its browser cost (null when the cost never arrived). */
  async function earlier(dayText: string, costUsd: number | null) {
    await sql`insert into linkedin_read_sessions (local_date, started_at, ended_at, purpose, allowed_result_pages, allowed_job_pages, allowed_seconds, result_pages, job_pages, seconds, stop_reason, cost_usd, traffic_mb, record)
      values (${dayText}, ${`${dayText}T10:00:00Z`}, ${`${dayText}T10:20:00Z`}, 'planned', 10, 20, 1800, 5, 10, 1200, 'finished', ${costUsd}, ${costUsd === null ? null : 40}, ${sql.json({ schemaVersion: 1 })})`;
  }

  /** The owner presses Search now; the search is claimed a little later. */
  async function searchNow(time: Date, workerId = worker.workerId) {
    vi.setSystemTime(time);
    const queued = await tasks.enqueueSearchTask({ purpose: "search_now" });
    expect(queued.created).toBe(true);
    const claim = await claimAt(new Date(time.getTime() + 2 * 60_000), workerId);
    expect(claim?.task.id).toBe(queued.task.id);
    return claim as Claim;
  }

  async function finish(claim: Claim, now: Date, record: Record<string, unknown> | null) {
    vi.setSystemTime(now);
    const mixed = (claim.task.payload.sources as string[]).length > 1;
    const linkedin = { status: "partial", ...(record ? { pace: record } : {}) };
    return tasks.completeAgentTask(claim.task.id, grant(claim), mixed ? { status: "partial", linkedin_collection: linkedin } : linkedin, now);
  }

  /** The owner signs in again: the worker reports one signed-in account. */
  async function signInAgain(now: Date) {
    vi.setSystemTime(now);
    const [task] = await db.getDb().insert(schema.agentTasks).values({
      kind: "linkedin_signin", executor: "codex", status: "running", dedupeKey: `synthetic-signin:${randomUUID()}`,
      attemptCount: 1, claimedBy: worker.workerId, leaseExpiresAt: new Date("2099-01-01T00:00:00Z"), startedAt: now,
    }).returning();
    await sql`update linkedin_connection set signin_task_id = ${task.id}, signin_outcome = null, signin_ready_at = ${now}, signin_expires_at = '2099-01-01T00:00:00Z' where id = 'owner'`;
    const result = await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(task, { outcome: "connected", account_name: "Synthetic Account" }, tx));
    expect(result).toEqual({ status: "connected" });
    await sql`update agent_tasks set status = 'succeeded', lease_expires_at = null where id = ${task.id}`;
  }

  /** The worker says, while it is still reading, that LinkedIn stopped it, and how. */
  async function stop(claim: Claim, now: Date, reason: "authentication_required" | "source_backoff", trouble?: "challenge" | "different_account" | "signed_out" | "refused" | "slow" | "errors") {
    vi.setSystemTime(now);
    const row = await taskRow(claim.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const state = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      await scan.recordLinkedinScanStop(row, { track: "backfill", plan_hash: state.plan_hash, pending_detail_job_ids: [], reason, ...(trouble ? { trouble } : {}) }, tx);
    });
  }

  /** LinkedIn asks for a check during a reading: the worker records the stop and hands the task to the owner. */
  async function meetCheck(claim: Claim, now: Date) {
    await stop(claim, now, "authentication_required");
    await tasks.waitAgentTaskForUser(claim.task.id, grant(claim), {
      message: "LinkedIn asked for a check.",
      linkedin_collection_result: { pace: pace({ resultPages: 2, jobPages: 3, seconds: 240, stopReason: "authentication_required", trouble: "challenge" }) },
    }, now);
  }

  function plan(policyHash: string, track: "backfill" | "fresh" = "backfill") {
    return {
      schema_version: 2 as const, collector_revision: 2 as const, track, policy_hash: policyHash,
      lanes: [{ lane_key: "lane-a", query: "Design Program Manager", search_url: "https://www.linkedin.com/jobs/search/?keywords=Design%20Program%20Manager" }],
    };
  }

  async function observe(candidateId: string, jobIds: string[]) {
    for (const jobId of jobIds) {
      await sql`insert into linkedin_snapshots (candidate_id, linkedin_job_id, canonical_url, title, collector_run_key, first_observed_at)
        values (${candidateId}, ${jobId}, ${`https://www.linkedin.com/jobs/view/${jobId}/`}, 'Synthetic role', 'synthetic', now()) on conflict do nothing`;
    }
  }

  it("plans each day's reading at a drawn time inside waking hours, keeps it, and queues it once", async () => {
    expect(await tasks.runLinkedinReadTick(at("05:00"), () => 0.5)).toEqual({ state: "planned", created: false });
    const slot = (await connection()).next_read_at as Date;
    // Starts are drawn between 08:00 and 19:30, so a 30-minute reading ends by 20:00.
    expect(slot.toISOString()).toBe(`${DAY}T13:45:00.000Z`);
    expect(await searches()).toHaveLength(0);

    // The drawn time is kept, whatever a later tick would have drawn.
    expect(await tasks.runLinkedinReadTick(at("09:00"), () => 0.9)).toEqual({ state: "planned", created: false });
    expect((await connection()).next_read_at).toEqual(slot);

    vi.setSystemTime(at("13:30"));
    expect(await tasks.runLinkedinReadTick(at("13:30"), () => 0.9)).toEqual({ state: "queued", created: true });
    const [task] = await searches();
    expect(task.payload).toMatchObject({ purpose: "scheduled_search", sources: ["linkedin"], linkedinSitting: true });
    expect(task.payload.scopeKey).toBe(`${task.payload.linkedinScopeKey}:linkedin`);
    expect(task.available_at).toEqual(slot);
    expect((await connection()).next_read_at).toBeNull();
    expect((await sql`select text from requests where id = ${task.request_id}`)[0].text).toBe("Read new LinkedIn roles");

    // One reading at a time is ever queued.
    expect(await tasks.runLinkedinReadTick(at("13:31"), () => 0.1)).toEqual({ state: "queued", created: false });
    expect(await searches()).toHaveLength(1);

    // The reading starts at the drawn minute, not at the scheduler's.
    expect(await claimAt(at("13:44"))).toBeNull();
    const claim = await claimAt(at("13:45"));
    expect(claim?.task.id).toBe(task.id);
    expect(claim?.task.payload.linkedinPace).toEqual(FULL);
  });

  it("draws a different start from one day to the next", async () => {
    const starts: string[] = [];
    const draws = [0.07, 0.83, 0.41, 0.62, 0.19];
    for (const [offset, draw] of draws.entries()) {
      await sql`delete from linkedin_read_sessions`;
      await sql`update linkedin_connection set next_read_at = null where id = 'owner'`;
      await tasks.runLinkedinReadTick(at("05:00", offset), () => draw);
      const slot = (await connection()).next_read_at as Date;
      expect(slot.toISOString().slice(0, 10)).toBe(day(offset));
      expect(slot.getTime()).toBeGreaterThanOrEqual(at("08:00", offset).getTime());
      expect(slot.getTime()).toBeLessThanOrEqual(at("19:30", offset).getTime());
      starts.push(slot.toISOString().slice(11, 16));
    }
    expect(new Set(starts).size).toBe(draws.length);
  });

  it("plans nothing when the schedule is off, LinkedIn is not a source, or the owner is signed out", async () => {
    await sql`update search_settings set schedule = ${sql.json({ enabled: false, frequency: "daily", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("05:00"), () => 0.5)).toEqual({ state: "off", created: false });
    await sql`update search_settings set schedule = ${sql.json({ enabled: true, frequency: "daily", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    await sql`update agent_execution_settings set search_sources = ${["public"]} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("05:00"), () => 0.5)).toEqual({ state: "off", created: false });
    await sql`update agent_execution_settings set search_sources = ${["linkedin", "public"]} where id = 'owner'`;
    await sql`update linkedin_connection set status = 'signed_out', next_read_at = ${at("11:00")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("05:00"), () => 0.5)).toEqual({ state: "not_connected", created: false });
    expect((await connection()).next_read_at).toBeNull();
    expect(await searches()).toHaveLength(0);
  });

  it("reads LinkedIn only on the days the search schedule runs", async () => {
    await sql`update search_settings set schedule = ${sql.json({ enabled: true, frequency: "weekdays", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    // Day 5 is a Saturday; the next reading is planned for Monday.
    expect(await tasks.runLinkedinReadTick(at("05:00", 5), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(7)}T08:00:00.000Z`);
  });

  it("leaves LinkedIn out of the scheduled search, and queues none when LinkedIn is the only source", async () => {
    vi.setSystemTime(at("09:01"));
    const tick = await tasks.runScheduledSearchTick(at("09:01"));
    expect(tick).toMatchObject({ due: true, created: true });
    const [task] = await searches();
    expect(task.payload.sources).toEqual(["public"]);
    const claim = await claimAt(at("09:03"));
    expect(claim?.task.payload.sources).toEqual(["public"]);
    expect(claim?.task.payload.linkedinPace).toBeUndefined();
    expect(await sessions()).toHaveLength(0);

    await sql`update agent_execution_settings set search_sources = ${["linkedin"]} where id = 'owner'`;
    vi.setSystemTime(at("09:01", 1));
    expect(await tasks.runScheduledSearchTick(at("09:01", 1))).toMatchObject({ due: true, created: false });
    expect(await searches()).toHaveLength(1);
    expect(await sql`select 1 from agent_schedule_occurrences where local_date = ${day(1)}`).toHaveLength(0);
  });

  it("records each reading, reads again the same day only for what was left, and stops at the day's allowance", async () => {
    const first = await plannedReading(at("10:00")) as Claim;
    expect(first.task.payload.sources).toEqual(["linkedin"]);
    expect(first.task.payload.linkedinPace).toEqual(FULL);
    let rows = await sessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: "planned", local_day: DAY, allowed_result_pages: 10, allowed_job_pages: 20, allowed_seconds: 1800, ended_at: null, attempt: 1 });

    await finish(first, at("10:20"), pace({
      resultPages: 6, jobPages: 20, seconds: 1150, stopReason: "job_allowance", left: { jobPages: 31, searches: 2 },
      // Whatever else a worker sends, only the numbers are kept.
      accountName: "Synthetic Account", pageText: "<html>synthetic</html>", connection: { mode: "managed", country: "ZZ", address: "203.0.113.7", addressStable: true },
    }));
    rows = await sessions();
    expect(rows[0]).toMatchObject({ result_pages: 6, job_pages: 20, seconds: 1150, stop_reason: "job_allowance", trouble: null, left_job_pages: 31, left_searches: 2, connection_country: "zz" });
    expect(rows[0].ended_at).toEqual(at("10:20"));
    expect(JSON.stringify(rows[0].record)).not.toMatch(/Synthetic Account|synthetic<|203\.0\.113\.7|pageText|accountName/);
    const [finished] = await searches();
    expect(finished.result.linkedin_continuation).toBeUndefined();
    expect(await sql`select 1 from agent_tasks where parent_task_id = ${finished.id}`).toHaveLength(0);

    // Work was left, so a second reading is planned: after the 3-hour gap, within the hour and a half that follows.
    expect(await tasks.runLinkedinReadTick(at("10:21"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${DAY}T13:20:00.000Z`);
    vi.setSystemTime(at("13:05"));
    expect(await tasks.runLinkedinReadTick(at("13:05"), () => 0)).toEqual({ state: "queued", created: true });
    expect(await claimAt(at("13:19"))).toBeNull();
    const second = await claimAt(at("13:20")) as Claim;
    expect(second.task.payload.linkedinPace).toEqual(FULL);
    await finish(second, at("13:45"), pace({ resultPages: 3, jobPages: 20, seconds: 1400, stopReason: "job_allowance", left: { jobPages: 11, searches: 0 } }));

    // Two readings a day: the next one is tomorrow, whatever is still unread.
    expect(await tasks.runLinkedinReadTick(at("13:46"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);

    // A Search now the same evening runs its other sources and opens no browser for LinkedIn.
    const evening = await searchNow(at("17:00"));
    expect(evening.task.payload).toMatchObject({ sources: ["public"], requestedSources: ["linkedin", "public"], linkedinSkipped: "daily_done" });
    expect(evening.task.payload.linkedinPace).toBeUndefined();
    expect(labels.linkedinSkippedLabel(evening.task.payload.linkedinSkipped, evening.task.payload.linkedinSkippedDetail, "UTC")).toBe("LinkedIn skipped: today's reading is done.");
    expect(await sessions()).toHaveLength(2);
  });

  it("plans no second reading when the first left nothing, and gives a later Search now only the rest of the day", async () => {
    const first = await plannedReading(at("09:00")) as Claim;
    await finish(first, at("09:25"), pace({ resultPages: 7, jobPages: 15, seconds: 1500, left: { jobPages: 0, searches: 0 } }));
    expect(await tasks.runLinkedinReadTick(at("09:26"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);

    // The owner's own Search now may still read LinkedIn once the gap has passed, from what is left of the day.
    const later = await searchNow(at("13:00"));
    expect(later.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(later.task.payload.linkedinPace).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 1800 });
    const rows = await sessions();
    expect(rows[1]).toMatchObject({ purpose: "search_now", ended_at: null });
  });

  it("never runs two readings at once, and holds the gap between readings", async () => {
    // A planned reading is already queued for 09:10 when the owner presses Search now.
    await sql`update linkedin_connection set next_read_at = ${at("09:10")} where id = 'owner'`;
    vi.setSystemTime(at("08:55"));
    expect(await tasks.runLinkedinReadTick(at("08:55"), () => 0)).toEqual({ state: "queued", created: true });
    const running = await searchNow(at("09:00"));
    expect(running.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(running.task.payload.linkedinPace).toEqual(FULL);
    expect(await sessions()).toHaveLength(1);

    // The planned reading comes up while that one is running: it is closed quietly and asks nothing of the owner.
    expect(await claimAt(at("09:10"))).toBeNull();
    let [planned] = await plannedTasks();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: a LinkedIn reading is already running." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "busy", requestedSources: ["linkedin"] });
    expect(planned.payload.linkedinPace).toBeUndefined();
    expect((await sql`select status from requests where id = ${planned.request_id}`)[0].status).toBe("dismissed");
    expect(await sessions()).toHaveLength(1);

    // While a reading runs the planner queues nothing; it looks at the same start again at its next tick.
    await sql`update linkedin_connection set next_read_at = ${at("09:20")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("09:15"), () => 0)).toEqual({ state: "planned", created: false });
    expect((await connection()).next_read_at).toEqual(at("09:20"));
    expect(await plannedTasks()).toHaveLength(1);

    // The LinkedIn part of a search with other sources ends when the worker reports it, before the search does.
    vi.setSystemTime(at("09:22"));
    await tasks.updateAgentTaskProgress(running.task.id, grant(running), { linkedin_collection_result: { pace: pace({ resultPages: 5, jobPages: 9, seconds: 1100, left: { jobPages: 4, searches: 1 } }) } }, at("09:22"));
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ result_pages: 5, job_pages: 9, seconds: 1100, left_job_pages: 4 });
    expect(rows[0].ended_at).toEqual(at("09:22"));
    await finish(running, at("09:40"), pace({ resultPages: 5, jobPages: 9, seconds: 1100, left: { jobPages: 4, searches: 1 } }));
    rows = await sessions();
    expect(rows[0].ended_at).toEqual(at("09:22"));

    // Less than three hours later nothing reads LinkedIn, planned or not. The
    // planner queues no start inside the gap: it draws one after it.
    expect(await tasks.runLinkedinReadTick(at("09:41"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${DAY}T12:22:00.000Z`);
    expect(await plannedTasks()).toHaveLength(1);
    // A reading queued before that gap began is refused when a worker takes it.
    await queuedReading(at("11:00"));
    expect(await claimAt(at("11:00"))).toBeNull();
    [, planned] = await plannedTasks();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: it was read less than 3 hours ago." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "read_recently", linkedinSkippedDetail: { hours: 3 } });
    const again = await searchNow(at("11:30"));
    expect(again.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "read_recently", linkedinSkippedDetail: { hours: 3 } });
    expect(await sessions()).toHaveLength(1);
  });

  it("keeps a planned reading inside waking hours", async () => {
    // The planner queues no start that could not end inside waking hours: it plans the next morning.
    await sql`update linkedin_connection set next_read_at = ${at("19:58")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("19:53"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);
    expect(await searches()).toHaveLength(0);
    // A reading queued in time that reaches a worker in the late evening is refused.
    await queuedReading(at("19:30"));
    expect(await claimAt(at("19:58"))).toBeNull();
    const [planned] = await searches();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: outside its reading hours." });
    await sql`delete from agent_tasks where id = ${planned.id}`;

    // Near the end of the window a reading is given only the time that is left.
    const evening = await plannedReading(at("19:40")) as Claim;
    expect(evening.task.payload.linkedinPace).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 1200 });
  });

  it("stops at a check, reads nothing until the owner signs in again, then rests and comes back slowly", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    await meetCheck(reading, at("10:04"));
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", result_pages: 2, job_pages: 3 });
    expect(rows[0].ended_at).toEqual(at("10:04"));
    expect((await connection()).status).toBe("signed_out");
    const [stopped] = await searches();
    // Never retried: the task waits for the owner.
    expect(stopped).toMatchObject({ status: "waiting_for_user", attempt_count: 1 });

    // Signed out: nothing is planned and a Search now leaves LinkedIn out.
    expect(await tasks.runLinkedinReadTick(at("12:00"), () => 0.5)).toEqual({ state: "not_connected", created: false });
    const signedOut = await searchNow(at("12:10"));
    expect(signedOut.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(signedOut, at("12:20"), null);

    // She signs in the next day: three days of rest after a check. Signing in is
    // the answer the stopped reading was waiting for, so it is closed, not run again.
    await signInAgain(at("12:00", 1));
    const [answered] = await searches();
    expect(answered).toMatchObject({ id: stopped.id, status: "cancelled", attempt_count: 1 });
    expect((await sql`select status from requests where id = ${stopped.request_id}`)[0].status).toBe("dismissed");
    let row = await connection();
    expect(row).toMatchObject({ status: "connected", rest_cause: "check" });
    expect(row.rest_until).toEqual(at("12:00", 4));
    expect(await tasks.runLinkedinReadTick(at("12:05", 1), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(4)}T12:00:00.000Z`);

    const resting = await searchNow(at("15:00", 2));
    expect(resting.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "resting", linkedinSkippedDetail: { until: at("12:00", 4).toISOString(), cause: "check" } });
    expect(labels.linkedinSkippedLabel("resting", resting.task.payload.linkedinSkippedDetail, "UTC")).toBe("LinkedIn skipped: resting until 14 Mar after LinkedIn asked for a check.");
    await finish(resting, at("15:10", 2), null);
    expect(await sessions()).toHaveLength(1);

    // After the rest: one half-size reading a day for three days.
    const back = await plannedReading(at("12:00", 4)) as Claim;
    expect(back.task.payload.linkedinPace).toEqual({ maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 });
    await finish(back, at("12:14", 4), pace({ resultPages: 5, jobPages: 10, seconds: 800, stopReason: "job_allowance", left: { jobPages: 40, searches: 3 } }));
    expect(await tasks.runLinkedinReadTick(at("12:15", 4), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString().slice(0, 10)).toBe(day(5));
    const sameDay = await searchNow(at("17:00", 4));
    expect(sameDay.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    await finish(sameDay, at("17:05", 4), null);

    // A second check inside 30 days: the rest after the next sign-in is seven days.
    const second = await plannedReading(at("11:00", 5)) as Claim;
    await meetCheck(second, at("11:03", 5));
    await signInAgain(at("09:00", 6));
    row = await connection();
    expect(row.rest_cause).toBe("check");
    expect(row.rest_until).toEqual(at("09:00", 13));
    rows = await sessions();
    expect(rows.map((session) => session.trouble)).toEqual(["challenge", null, "challenge"]);
  });

  it("rests two days when LinkedIn refuses a page, without asking the owner for anything", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    await finish(reading, at("10:03"), pace({ resultPages: 1, jobPages: 0, seconds: 150, stopReason: "source_backoff", trouble: "refused", left: { jobPages: 12, searches: 4 } }));
    const row = await connection();
    expect(row).toMatchObject({ status: "connected", rest_cause: "refused" });
    expect(row.rest_until).toEqual(at("10:03", 2));

    const next = await searchNow(at("16:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "resting", linkedinSkippedDetail: { cause: "refused" } });
    expect(labels.linkedinSkippedLabel("resting", next.task.payload.linkedinSkippedDetail, "UTC")).toMatch(/^LinkedIn skipped: resting until .+ after LinkedIn refused a page\.$/);
    expect(await sessions()).toHaveLength(1);
  });

  it("reads nothing more on a day LinkedIn answered slowly, and starts no rest for it", async () => {
    const reading = await plannedReading(at("09:00")) as Claim;
    await finish(reading, at("09:06"), pace({ resultPages: 2, jobPages: 1, seconds: 330, stopReason: "source_backoff", trouble: "slow", left: { jobPages: 8, searches: 3 } }));
    expect((await connection()).rest_until).toBeNull();
    const later = await searchNow(at("15:00"));
    expect(later.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    expect(await tasks.runLinkedinReadTick(at("15:30"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString().slice(0, 10)).toBe(day(1));
  });

  it("does not start a broken LinkedIn reading again, and counts it as the whole reading", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    vi.setSystemTime(at("10:07"));
    const failed = await tasks.failAgentTask(reading.task.id, grant(reading), "The hosted browser stopped.", { retryable: true, now: at("10:07") });
    expect(failed).toMatchObject({ status: "failed", attemptCount: 1 });
    const rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "not_reported", result_pages: null, job_pages: null, seconds: null });
    expect(rows[0].ended_at).toEqual(at("10:07"));
    expect(await claimAt(at("10:08"))).toBeNull();

    // With no word from the worker, what the reading met is not known: it counts
    // as everything it was allowed, and nothing more is read that day.
    const later = await searchNow(at("14:00"));
    expect(later.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    expect(later.task.payload.linkedinPace).toBeUndefined();
    await finish(later, at("14:05"), null);
    expect(await tasks.runLinkedinReadTick(at("14:10"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);
    expect(await sessions()).toHaveLength(1);
    // The next day starts afresh.
    const tomorrow = await searchNow(at("09:00", 1));
    expect(tomorrow.task.payload.linkedinPace).toEqual(FULL);
  });

  it("tries a search with other sources again, without reading LinkedIn a second time", async () => {
    const mixed = await searchNow(at("10:00"));
    expect(await sessions()).toHaveLength(1);
    vi.setSystemTime(at("10:15"));
    const failed = await tasks.failAgentTask(mixed.task.id, grant(mixed), "The model stopped.", {
      retryable: true, now: at("10:15"),
      checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 3, jobPages: 8, seconds: 700, left: { jobPages: 2, searches: 0 } }) } },
    });
    expect(failed.status).toBe("queued");
    const retried = await claimAt(at("10:16")) as Claim;
    expect(retried.task.id).toBe(mixed.task.id);
    expect(retried.task.payload).toMatchObject({ sources: ["public"], requestedSources: ["linkedin", "public"], linkedinSkipped: "read_recently" });
    const rows = await sessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result_pages: 3, job_pages: 8, seconds: 700, attempt: 1 });
  });

  it("closes the reading of a worker that stopped answering", async () => {
    const reading = await plannedReading(at("10:00"), 300) as Claim;
    expect((await sessions())[0].ended_at).toBeNull();
    // Another claim, after the five-minute lease ran out, finds it.
    expect(await claimAt(at("10:06"), "second-worker")).toBeNull();
    const [task] = await searches();
    expect(task).toMatchObject({ status: "failed", last_error: "Worker lease expired", attempt_count: 1 });
    const rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "lease_expired", job_pages: null });
    expect(rows[0].ended_at).toEqual(at("10:06"));
    expect(reading.task.id).toBe(task.id);
  });

  it("closes a reading the owner cancels, and one whose task ended some other way", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    vi.setSystemTime(at("10:05"));
    await tasks.cancelAgentTask(reading.task.id, "Cancelled", at("10:05"));
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "cancelled" });
    expect(rows[0].ended_at).toEqual(at("10:05"));

    // A reading left open by a task that is no longer running is closed at the next look, at the end of its allowance at the latest.
    await sql`delete from linkedin_read_sessions`;
    const second = await searchNow(at("09:00", 1));
    await sql`update agent_tasks set status = 'failed', claimed_by = null, claim_token_hash = null, lease_expires_at = null where id = ${second.task.id}`;
    expect(await tasks.runLinkedinReadTick(at("12:00", 1), () => 0)).toEqual({ state: "planned", created: false });
    rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "not_reported" });
    expect(rows[0].ended_at).toEqual(at("09:32", 1));
  });

  it("takes an early look for new roles while the first pass is unfinished, and hands out unread roles newest first", async () => {
    const first = await searchNow(at("09:00"));
    const candidateId = first.task.payload.candidateId as string;
    const row = await taskRow(first.task.id);
    const ids = ["100000001", "99999999", "1000000002", "100000003"];
    await observe(candidateId, ids);
    const planHash = await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      // New roles cannot be looked for before a first pass exists.
      await expect(scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx)).rejects.toThrow("Start the compatible first LinkedIn pass");
      const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      expect(backfill).toMatchObject({ mode: "bootstrap_30d", lookback_seconds_at_start: 30 * 86_400, settled: false });
      const page = await scan.recordLinkedinScanPage(row, { track: "backfill", plan_hash: backfill.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, next_cursor: "25", job_ids: ids, pending_detail_job_ids: ids, exhausted: false }, tx);
      // LinkedIn's job numbers grow over time: the longest, then the highest, is the newest.
      expect(page.state.pending_detail_job_ids).toEqual(["1000000002", "100000003", "100000001", "99999999"]);
      // The first pass is unfinished, so this is an early look and the task stays in the first pass.
      const fresh = await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx);
      expect(fresh).toMatchObject({ mode: "early_look", lookback_seconds_at_start: 86_400 });
      expect(fresh.backlog_pending_detail_job_ids).toEqual(["1000000002", "100000003", "100000001", "99999999"]);
      await scan.recordLinkedinScanPage(row, { track: "fresh", plan_hash: fresh.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, job_ids: [], pending_detail_job_ids: [], exhausted: true }, tx);
      expect(await scan.linkedinCoverageForTaskCompletion(row, tx)).toMatchObject({ phase: "bootstrap_30d", phase_settled: false, complete: false });
      return backfill.plan_hash;
    });
    await finish(first, at("09:25"), pace({ resultPages: 2, jobPages: 0, seconds: 600, left: { jobPages: 4, searches: 1 } }));
    const [done] = await searches();
    expect(done.result.linkedin_coverage).toMatchObject({ phase: "bootstrap_30d" });
    // What was left waits for the next reading: no follow-up task, and Activity says it continues.
    expect(done.result.linkedin_continuation).toMatchObject({ resume: false });
    expect(await sql`select 1 from agent_tasks where parent_task_id = ${done.id}`).toHaveLength(0);

    // Two days later: the first pass resumes where it stopped, and the early look lists what was posted since the last one.
    const next = await searchNow(at("10:00", 2));
    const nextRow = await taskRow(next.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const backfill = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash), tx);
      expect(backfill.plan_hash).toBe(planHash);
      expect(backfill.lanes[0]).toMatchObject({ next_page: 2, next_cursor: "25", exhausted: false, lookback_seconds_at_start: 30 * 86_400 });
      expect(backfill.pending_detail_job_ids).toEqual(["1000000002", "100000003", "100000001", "99999999"]);
      const fresh = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash, "fresh"), tx);
      expect(fresh.mode).toBe("early_look");
      // A finished listing is not resumed: a new one starts, looking back to the start of the last.
      expect(fresh.lanes[0]).toMatchObject({ next_page: 1, exhausted: false });
      expect(fresh.lanes[0].lookback_seconds_at_start).toBe(2 * 86_400 + 3_600);
    });
  });

  it("keeps the first-pass length an installation setting, and the length a first pass began with", async () => {
    process.env.COMPASS_LINKEDIN_FIRST_PASS_DAYS = "14";
    try {
      const first = await searchNow(at("09:00"));
      const row = await taskRow(first.task.id);
      await db.getDb().transaction(async (tx) => {
        const { policyHash } = await linkedinStore.linkedinPolicy(tx);
        const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
        expect(backfill).toMatchObject({ mode: "bootstrap_30d", lookback_seconds_at_start: 14 * 86_400 });
        expect(backfill.lanes[0].lookback_seconds_at_start).toBe(14 * 86_400);
      });
      await finish(first, at("09:20"), pace({ left: { jobPages: 0, searches: 1 } }));
      delete process.env.COMPASS_LINKEDIN_FIRST_PASS_DAYS;
      const next = await searchNow(at("14:00"));
      const nextRow = await taskRow(next.task.id);
      await db.getDb().transaction(async (tx) => {
        const { policyHash } = await linkedinStore.linkedinPolicy(tx);
        const backfill = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash), tx);
        expect(backfill.lanes[0].lookback_seconds_at_start).toBe(14 * 86_400);
        expect(backfill.lookback_seconds_at_start).toBe(14 * 86_400);
      });
    } finally {
      delete process.env.COMPASS_LINKEDIN_FIRST_PASS_DAYS;
    }
  });

  it("keeps the trouble a worker reported the moment it saw it, whatever it reports afterwards", async () => {
    // LinkedIn asks for a check. The worker says so at once; then its browser
    // does not confirm it stopped, and that failure is all its last report says.
    const reading = await plannedReading(at("10:00")) as Claim;
    await stop(reading, at("10:04"), "authentication_required", "challenge");
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", ended_at: null });
    expect((await connection()).status).toBe("signed_out");
    vi.setSystemTime(at("10:06"));
    await tasks.failAgentTask(reading.task.id, grant(reading), "The hosted browser did not confirm it stopped.", {
      retryable: true, now: at("10:06"),
      checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 2, jobPages: 3, seconds: 300, stopReason: "browser_unavailable", trouble: null }) } },
    });
    rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", result_pages: 2, job_pages: 3 });
    expect(rows[0].ended_at).toEqual(at("10:06"));
    // Never tried again, and the rest after her next sign-in is the one for a check.
    expect((await searches())[0]).toMatchObject({ status: "failed", attempt_count: 1 });
    await signInAgain(at("12:00", 1));
    const row = await connection();
    expect(row.rest_cause).toBe("check");
    expect(row.rest_until).toEqual(at("12:00", 4));
  });

  it("starts the rest the moment a refusal is reported, even if nothing else ever arrives", async () => {
    const reading = await plannedReading(at("10:00"), 300) as Claim;
    await stop(reading, at("10:02"), "source_backoff", "refused");
    let row = await connection();
    expect(row).toMatchObject({ status: "connected", rest_cause: "refused" });
    expect(row.rest_until).toEqual(at("10:02", 2));
    expect(row.next_read_at).toBeNull();
    expect((await sessions())[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", ended_at: null });
    // The worker is never heard from again: its lease runs out.
    expect(await claimAt(at("10:08"), "second-worker")).toBeNull();
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", result_pages: null });
    expect(rows[0].ended_at).toEqual(at("10:08"));
    row = await connection();
    // The rest runs from the refusal, and is started once.
    expect(row.rest_until).toEqual(at("10:02", 2));
    const resting = await searchNow(at("16:00", 1));
    expect(resting.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "resting", linkedinSkippedDetail: { cause: "refused" } });
    await finish(resting, at("16:05", 1), null);

    // A back-off the worker did not name counts as a refusal; a slow answer it named does not.
    await sql`delete from linkedin_read_sessions`;
    await sql`update linkedin_connection set rest_until = null, rest_cause = null where id = 'owner'`;
    const unnamed = await searchNow(at("09:00", 3));
    await stop(unnamed, at("09:05", 3), "source_backoff");
    expect((await connection()).rest_until).toEqual(at("09:05", 5));
    await finish(unnamed, at("09:06", 3), pace({ resultPages: 1, jobPages: 0, seconds: 120, stopReason: "browser_unavailable" }));
    rows = await sessions();
    expect(rows[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused" });
    await sql`delete from linkedin_read_sessions`;
    await sql`update linkedin_connection set rest_until = null, rest_cause = null where id = 'owner'`;
    const slow = await searchNow(at("09:00", 6));
    await stop(slow, at("09:05", 6), "source_backoff", "slow");
    expect((await connection()).rest_until).toBeNull();
    expect((await sessions())[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "slow" });
  });

  it("counts a retry that never reports as its whole allowance, not as what the attempt before it read", async () => {
    // First attempt of a search with other sources: its LinkedIn part reports one page and 42 seconds, then the model fails.
    const mixed = await searchNow(at("08:00"));
    vi.setSystemTime(at("08:05"));
    const failed = await tasks.failAgentTask(mixed.task.id, grant(mixed), "The model stopped.", {
      retryable: true, now: at("08:05"),
      checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 1, jobPages: 0, seconds: 42, left: { jobPages: 3, searches: 1 } }) } },
    });
    expect(failed.status).toBe("queued");
    // The retry is taken after the gap, so it may read LinkedIn again.
    const retried = await claimAt(at("11:10"), worker.workerId, 300) as Claim;
    expect(retried.task).toMatchObject({ id: mixed.task.id, attemptCount: 2 });
    expect(retried.task.payload.sources).toEqual(["linkedin", "public"]);
    // It reports progress, but never a record of its reading; then its lease runs out.
    vi.setSystemTime(at("11:12"));
    await tasks.updateAgentTaskProgress(retried.task.id, grant(retried), { message: "Synthetic progress" }, at("11:12"));
    expect((await sessions())[1]).toMatchObject({ attempt: 2, ended_at: null });
    const third = await claimAt(at("11:20"), "second-worker") as Claim;
    expect(third.task).toMatchObject({ id: mixed.task.id, attemptCount: 3 });
    // The second attempt's browser may still be closing, so the third leaves LinkedIn out.
    expect(third.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    const rows = await sessions();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ attempt: 1, result_pages: 1, job_pages: 0, seconds: 42 });
    expect(rows[1]).toMatchObject({ attempt: 2, stop_reason: "lease_expired", result_pages: null, job_pages: null, seconds: null });
    // The first attempt's record is still on the task, marked as that attempt's.
    const [task] = await searches();
    expect(task.checkpoint.linkedin_collection_result.pace).toMatchObject({ attempt: 1, resultPages: 1, seconds: 42 });
  });

  it("keeps only the reduced record on the task, wherever a worker sends it", async () => {
    const leaky = (over: Record<string, unknown> = {}) => pace({
      accountName: "Synthetic Account", pageText: "<html>synthetic page</html>", url: "https://www.linkedin.com/jobs/view/100000001/",
      connection: { mode: "managed", country: "ZZ", address: "203.0.113.7", addressStable: true },
      browser: { timeZone: "Etc/UTC", languages: ["en-GB", "Synthetic Account"], userAgent: "synthetic agent" }, ...over,
    });
    const leaked = /Synthetic Account|synthetic page|203\.0\.113\.7|jobs\/view|synthetic agent|pageText|accountName|userAgent/;
    const usage = { id: "00000000-0000-4000-8000-000000000001", status: "stopped", browserCost: "0.0140", proxyCost: "0.0491", proxyUsedMb: "9.8123" };

    // Progress, then completion, of a search with other sources.
    const mixed = await searchNow(at("08:00"));
    vi.setSystemTime(at("08:20"));
    await tasks.updateAgentTaskProgress(mixed.task.id, grant(mixed), { linkedin_collection_result: { pace: leaky(), browser_usage: usage } }, at("08:20"));
    let [task] = await searches();
    expect(JSON.stringify(task.checkpoint)).not.toMatch(leaked);
    expect(task.checkpoint.linkedin_collection_result.pace).toMatchObject({ attempt: 1, resultPages: 4, jobPages: 12, trafficMb: 9.812, costUsd: 0.0631 });
    expect(task.checkpoint.linkedin_collection_result.browser_usage).toEqual(usage);
    const result = { status: "partial", linkedin_collection: { status: "partial", pace: leaky(), browser_usage: usage } };
    vi.setSystemTime(at("08:30"));
    expect((await tasks.completeAgentTask(mixed.task.id, grant(mixed), result, at("08:30"))).replayed).toBe(false);
    [task] = await searches();
    expect(JSON.stringify(task.result)).not.toMatch(leaked);
    expect(task.result.linkedin_collection.pace).toMatchObject({ attempt: 1, resultPages: 4 });
    // The worker repeating its completion still matches what was stored; a different result does not.
    expect((await tasks.completeAgentTask(mixed.task.id, grant(mixed), result, at("08:31"))).replayed).toBe(true);
    await expect(tasks.completeAgentTask(mixed.task.id, grant(mixed), { ...result, status: "succeeded" }, at("08:31"))).rejects.toThrow("already completed with a different result");
    const [session] = await sessions();
    expect(session).toMatchObject({ result_pages: 4, job_pages: 12, traffic_mb: 9.812, cost_usd: 0.0631, connection_country: "zz" });
    expect(session.ended_at).toEqual(at("08:20"));
    expect(JSON.stringify(session.record)).not.toMatch(leaked);
    // The operator's line for this reading, from the task alone.
    expect(labels.linkedinReadingLine({ result: task.result, checkpoint: task.checkpoint, attemptCount: task.attempt_count }))
      .toBe("LinkedIn reading: 4 result pages, 12 job pages, 15 min, 9.8 MB, $0.06.");

    // A failure's checkpoint, and a wait for the owner.
    const failing = await searchNow(at("08:00", 1));
    vi.setSystemTime(at("08:10", 1));
    await tasks.failAgentTask(failing.task.id, grant(failing), "The model stopped.", {
      retryable: false, now: at("08:10", 1), checkpoint: { linkedin_collection_result: { pace: leaky({ resultPages: 2 }) } },
    });
    const waiting = await searchNow(at("08:00", 2));
    vi.setSystemTime(at("08:10", 2));
    await tasks.waitAgentTaskForUser(waiting.task.id, grant(waiting), { message: "Needs the owner.", linkedin_collection_result: { pace: leaky({ resultPages: 3 }) } }, at("08:10", 2));
    for (const row of await searches()) expect(JSON.stringify([row.checkpoint, row.result])).not.toMatch(leaked);
    const all = await sessions();
    expect(all.map((row) => row.result_pages)).toEqual([4, 2, 3]);
    for (const row of all) expect(JSON.stringify(row.record)).not.toMatch(leaked);
  });

  it("never lets a sign-in and a reading use the browser profile at the same time", async () => {
    // A reading is running when the owner asks to sign in again: the sign-in waits for it.
    const reading = await searchNow(at("09:00"));
    const signin = await queueSignin(at("09:05"));
    expect(await signinWorker(at("09:06"))).toBeNull();
    expect((await taskRow(signin.id)).status).toBe("queued");
    await finish(reading, at("09:20"), pace());
    const opened = await signinWorker(at("09:21"));
    expect(opened?.task.id).toBe(signin.id);

    // While the sign-in is open nothing reads LinkedIn, and the planner queues nothing.
    const during = await searchNow(at("09:25"));
    expect(during.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(during, at("09:26"), null);
    await sql`update linkedin_connection set next_read_at = ${at("09:40")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("09:28"), () => 0)).toEqual({ state: "planned", created: false });
    expect(await plannedTasks()).toHaveLength(0);

    // She cancels. Its browser may take a few minutes to close: until then the profile still counts as in use.
    vi.setSystemTime(at("09:30"));
    await tasks.cancelAgentTask(signin.id, "Cancelled", at("09:30"));
    expect((await connection()).signin_cleanup_until).toEqual(at("09:33"));
    const closing = await searchNow(at("09:30"));
    expect(closing.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(closing, at("09:33"), null);
    // After that the ordinary rules decide again: here, the gap since the reading that ended at 09:20.
    const after = await searchNow(at("09:34"));
    expect(after.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "read_recently" });
  });

  it("holds a sign-in back while the browser of an unreported reading may still be closing", async () => {
    // The reading may run until 10:30; its browser is given a few minutes more.
    const reading = await plannedReading(at("10:00"), 300) as Claim;
    const signin = await queueSignin(at("10:10"));
    // Its worker stopped answering. The lease has run out, but the browser may still be open.
    expect(await signinWorker(at("10:20"))).toBeNull();
    expect((await sessions())[0]).toMatchObject({ stop_reason: "lease_expired" });
    expect((await taskRow(reading.task.id)).status).toBe("failed");
    expect(await signinWorker(at("10:35"))).toBeNull();
    expect((await signinWorker(at("10:37")))?.task.id).toBe(signin.id);
  });

  it("gives the browser profile to one of two workers that ask at the same moment", async () => {
    for (let round = 0; round < 4; round += 1) {
      await sql`delete from linkedin_read_sessions`;
      await sql`delete from agent_tasks where kind = 'search'`;
      // Two searches wait, each of which would read LinkedIn; two workers ask together.
      vi.setSystemTime(at("09:00", round));
      await tasks.enqueueSearchTask({ purpose: "search_now" });
      expect((await tasks.enqueueSearchTask({ purpose: "search_now", scopeKey: `synthetic-second-scope-${round}` })).created).toBe(true);
      const now = at("09:05", round);
      vi.setSystemTime(now);
      const claims = await Promise.all(["worker-a", "worker-b"].map((workerId) => tasks.claimAgentTask({ ...worker, workerId, now, leaseSeconds: 7_200 })));
      expect(claims.every(Boolean)).toBe(true);
      expect(new Set(claims.map((claim) => claim?.task.id)).size).toBe(2);
      const reads = claims.filter((claim) => (claim?.task.payload.sources as string[]).includes("linkedin"));
      expect(reads).toHaveLength(1);
      const other = claims.find((claim) => claim !== reads[0]);
      expect(other?.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
      expect(await sessions()).toHaveLength(1);
    }

    // A sign-in and a search asked for at the same moment: one of them gets the profile, never both.
    for (let round = 4; round < 8; round += 1) {
      await sql`delete from linkedin_read_sessions`;
      await sql`delete from agent_tasks where kind in ('search', 'linkedin_signin')`;
      vi.setSystemTime(at("09:00", round));
      await tasks.enqueueSearchTask({ purpose: "search_now" });
      const signin = await queueSignin(at("09:01", round));
      const now = at("09:05", round);
      vi.setSystemTime(now);
      const [search, opened] = await Promise.all([
        tasks.claimAgentTask({ ...worker, workerId: "worker-a", now, leaseSeconds: 7_200 }),
        tasks.claimAgentTask({ ...worker, workerId: "worker-b", kinds: ["linkedin_signin"], now, leaseSeconds: 2_400 }),
      ]);
      const reading = (search?.task.payload.sources as string[]).includes("linkedin");
      expect(reading).toBe(opened === null);
      if (opened) {
        expect(opened.task.id).toBe(signin.id);
        expect(search?.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
        expect(await sessions()).toHaveLength(0);
      } else expect(await sessions()).toHaveLength(1);
    }
  });

  it("drops a planned reading that is no longer due when a worker takes it", async () => {
    // Queued on Friday evening for a worker that was down until Saturday; the schedule runs on weekdays only.
    await sql`update search_settings set schedule = ${sql.json({ enabled: true, frequency: "weekdays", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    await sql`update linkedin_connection set next_read_at = ${at("19:20", 4)} where id = 'owner'`;
    vi.setSystemTime(at("19:10", 4));
    expect(await tasks.runLinkedinReadTick(at("19:10", 4), () => 0)).toEqual({ state: "queued", created: true });
    expect(await claimAt(at("08:30", 5))).toBeNull();
    let planned = (await plannedTasks()).at(-1)!;
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this reading is no longer planned." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "plan_changed", requestedSources: ["linkedin"] });
    expect((await sql`select status from requests where id = ${planned.request_id}`)[0].status).toBe("dismissed");
    expect(await sessions()).toHaveLength(0);
    // The next one is planned for Monday.
    expect(await tasks.runLinkedinReadTick(at("08:31", 5), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(7)}T08:00:00.000Z`);

    // On a day the schedule runs, but more than two hours after the drawn start: dropped, and a new start is drawn.
    await sql`update linkedin_connection set next_read_at = ${at("09:00", 7)} where id = 'owner'`;
    vi.setSystemTime(at("08:50", 7));
    expect(await tasks.runLinkedinReadTick(at("08:50", 7), () => 0)).toEqual({ state: "queued", created: true });
    expect(await claimAt(at("11:01", 7))).toBeNull();
    planned = (await plannedTasks()).at(-1)!;
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this reading is no longer planned." });
    vi.setSystemTime(at("11:02", 7));
    expect(await tasks.runLinkedinReadTick(at("11:02", 7), () => 0)).toEqual({ state: "queued", created: true });
    // Up to two hours late it is still read.
    const late = await claimAt(at("12:58", 7)) as Claim;
    expect(late.task.payload.linkedinPace).toEqual(FULL);
    await finish(late, at("13:10", 7), pace());

    // Switched off after the reading was queued: the schedule, or LinkedIn as a source.
    await queuedReading(at("10:00", 8));
    await sql`update search_settings set schedule = ${sql.json({ enabled: false, frequency: "daily", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    expect(await claimAt(at("10:00", 8))).toBeNull();
    expect((await plannedTasks()).at(-1)).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this reading is no longer planned." });
    await sql`update search_settings set schedule = ${sql.json({ enabled: true, frequency: "daily", time: "09:00", days: [], maxJobs: 15 })} where id = 'owner'`;
    await queuedReading(at("10:00", 9));
    await sql`update agent_execution_settings set search_sources = ${["public"]} where id = 'owner'`;
    expect(await claimAt(at("10:00", 9))).toBeNull();
    expect((await plannedTasks()).at(-1)).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this reading is no longer planned." });
    expect(await sessions()).toHaveLength(1);
  });

  it("stops reading for the month once its readings have cost the ceiling, and says so", async () => {
    // 14.60 dollars on record this month; last month's readings do not count.
    await earlier("2031-03-02", 14.6);
    await earlier("2031-02-27", 9);
    const reading = await searchNow(at("09:00"));
    expect(reading.task.payload.sources).toEqual(["linkedin", "public"]);
    vi.setSystemTime(at("09:20"));
    await tasks.completeAgentTask(reading.task.id, grant(reading), { status: "partial", linkedin_collection: {
      status: "partial", pace: pace(),
      browser_usage: { id: "00000000-0000-4000-8000-000000000002", status: "stopped", browserCost: "0.05", proxyCost: "0.40", proxyUsedMb: "80.25" },
    } }, at("09:20"));
    expect((await sessions()).at(-1)).toMatchObject({ cost_usd: 0.45, traffic_mb: 80.25 });

    // 15.05 dollars now. Nothing more is read until the new month, whoever asks.
    const next = await searchNow(at("14:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], requestedSources: ["linkedin", "public"], linkedinSkipped: "month_spent" });
    expect(labels.linkedinSkippedLabel(next.task.payload.linkedinSkipped)).toBe("LinkedIn skipped: this month's LinkedIn budget is used up.");
    await finish(next, at("14:05", 1), null);
    expect(await tasks.runLinkedinReadTick(at("14:10", 1), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe("2031-04-01T08:00:00.000Z");
    // A planned reading that was already queued is dropped quietly, with the same line.
    await queuedReading(at("15:00", 1));
    expect(await claimAt(at("15:00", 1))).toBeNull();
    expect((await plannedTasks()).at(-1)).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this month's LinkedIn budget is used up." });

    process.env.COMPASS_LINKEDIN_MONTHLY_USD = "off";
    try {
      // No ceiling only when the installation says so.
      const unlimited = await searchNow(at("09:00", 2));
      expect(unlimited.task.payload.sources).toEqual(["linkedin", "public"]);
      await finish(unlimited, at("09:20", 2), pace());
      process.env.COMPASS_LINKEDIN_MONTHLY_USD = "40";
      const higher = await searchNow(at("14:00", 2));
      expect(higher.task.payload.sources).toEqual(["linkedin", "public"]);
      await finish(higher, at("14:20", 2), pace());
      // A setting left empty is the default ceiling, never no ceiling.
      process.env.COMPASS_LINKEDIN_MONTHLY_USD = "";
      const forgotten = await searchNow(at("09:00", 3));
      expect(forgotten.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "month_spent" });
    } finally {
      delete process.env.COMPASS_LINKEDIN_MONTHLY_USD;
    }
  });

  it("counts a reading whose cost never arrived as fifty cents of the month", async () => {
    await earlier("2031-03-02", 14.4);
    await earlier("2031-03-03", null);
    // 14.90 dollars: one more reading is allowed.
    const reading = await searchNow(at("09:00"));
    expect(reading.task.payload.sources).toEqual(["linkedin", "public"]);
    // Its worker never reports: no numbers, and no cost.
    vi.setSystemTime(at("09:10"));
    await tasks.failAgentTask(reading.task.id, grant(reading), "The worker stopped.", { retryable: false, now: at("09:10") });
    expect((await sessions()).at(-1)).toMatchObject({ stop_reason: "not_reported", cost_usd: null, traffic_mb: null });
    // 15.40 dollars with it.
    const next = await searchNow(at("09:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "month_spent" });
  });

  it("does not hide Search now behind a reading the app planned itself", async () => {
    const data = await import("../src/lib/data");
    await sql`update linkedin_connection set next_read_at = ${at("10:00")} where id = 'owner'`;
    vi.setSystemTime(at("09:45"));
    expect(await tasks.runLinkedinReadTick(at("09:45"), () => 0)).toEqual({ state: "queued", created: true });
    expect(await data.isSearchQueued()).toBe(false);
    const reading = await claimAt(at("10:00")) as Claim;
    expect(reading.task.payload.linkedinSitting).toBe(true);
    expect(await data.isSearchQueued()).toBe(false);
    // The owner's own search hides it, as before. It runs beside the reading and leaves LinkedIn out.
    const own = await searchNow(at("10:05"));
    expect(own.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    expect(await data.isSearchQueued()).toBe(true);
    await finish(own, at("10:10"), null);
    expect(await data.isSearchQueued()).toBe(false);
  });

  it("sends nothing for a planned reading that found no new role, and the usual message for every other search", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const notifications = await import("../src/lib/notifications");
    const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    const keys = { WEB_PUSH_VAPID_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url"), WEB_PUSH_VAPID_PRIVATE_KEY: jwk.d! };
    const before = { ...process.env };
    Object.assign(process.env, keys);
    const sent: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => { sent.push(String(input)); return new Response(null, { status: 201 }); }) as typeof fetch;
    const messages = () => sql`select category, title, sent_at from push_messages order by ready_by`;
    try {
      await sql`delete from push_messages`;
      await sql`delete from push_devices`;
      // The browser keys of the worked example in RFC 8291: a subscription nobody owns.
      await sql`insert into push_devices (endpoint, p256dh, auth, scope, created_at) values ('https://fcm.googleapis.com/fcm/send/synthetic-device',
        'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg', 'all', '2020-01-01T00:00:00Z')`;
      await sql`update notification_preferences set daily_summary = true, high_fit_jobs = false where id = 'owner'`;

      // A planned reading that found nothing new: no message.
      const quiet = await plannedReading(at("10:00")) as Claim;
      await finish(quiet, at("10:20"), pace({ left: { jobPages: 6, searches: 1 } }));
      await notifications.dispatchNotifications({ now: at("10:21"), fetcher });
      expect(sent).toHaveLength(0);
      let rows = await messages();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ category: "search", title: null });
      expect(rows[0].sent_at).not.toBeNull();

      // A planned reading that found a role: the usual summary.
      const found = await plannedReading(at("13:30")) as Claim;
      const [company] = await sql`insert into companies (name, slug) values ('Synthetic Company', ${`synthetic-company-${randomUUID()}`}) returning id`;
      const [job] = await sql`insert into jobs (company_id, title, url, source, dedupe_key) values (${company.id}, 'Synthetic Role', 'https://jobs.example/synthetic-role', 'linkedin', ${`synthetic:${randomUUID()}`}) returning id`;
      await sql`insert into activity_log (actor, type, job_id, message, payload) values ('system', 'job_discovered', ${job.id}, 'Found a synthetic role.', ${sql.json({ task_id: found.task.id })})`;
      await finish(found, at("13:50"), pace());
      await notifications.dispatchNotifications({ now: at("13:51"), fetcher });
      expect(sent).toHaveLength(1);
      rows = await messages();
      expect(rows[1]).toMatchObject({ category: "summary", title: "Search finished: 1 new role" });

      // The owner's own search with nothing new still says so.
      const own = await searchNow(at("17:30"));
      await finish(own, at("17:40"), null);
      await notifications.dispatchNotifications({ now: at("17:41"), fetcher });
      expect(sent).toHaveLength(2);
      rows = await messages();
      expect(rows[2]).toMatchObject({ category: "summary", title: "Search finished: no new roles" });

      // A request that also holds a search which was not a planned reading is not a quiet one.
      const mixed = await plannedReading(at("10:00", 1)) as Claim;
      await sql`insert into agent_tasks (request_id, kind, executor, status, dedupe_key, payload) values (${mixed.task.requestId}, 'search', 'codex', 'succeeded', ${`synthetic-chunk:${randomUUID()}`}, ${sql.json({ sources: ["public"] })})`;
      await finish(mixed, at("10:20", 1), pace());
      await notifications.dispatchNotifications({ now: at("10:21", 1), fetcher });
      expect(sent).toHaveLength(3);
      rows = await messages();
      expect(rows[3]).toMatchObject({ category: "summary", title: "Search finished: no new roles" });
      await sql`delete from jobs where id = ${job.id}`;
      await sql`delete from companies where id = ${company.id}`;
    } finally {
      for (const name of Object.keys(keys)) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }
      await sql`delete from push_messages`;
      await sql`delete from push_devices`;
      await sql`update notification_preferences set daily_summary = false where id = 'owner'`;
    }
  });

  it("opens a turned-down role again only when the search settings changed", async () => {
    const candidateId = (await searchNow(at("09:00"))).task.payload.candidateId as string;
    await observe(candidateId, ["100000001", "100000002"]);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      // Turned down long ago under today's settings, and under earlier ones.
      await sql`update linkedin_snapshots set state = 'rejected', completed_at = '2030-06-01T00:00:00Z', evaluated_policy_hash = ${policyHash} where linkedin_job_id = '100000001'`;
      await sql`update linkedin_snapshots set state = 'rejected', completed_at = '2031-03-09T00:00:00Z', evaluated_policy_hash = ${"0".repeat(64)} where linkedin_job_id = '100000002'`;
    });
    const { jobs } = await db.getDb().transaction((tx) => linkedinStore.lookupLinkedinJobs(["100000001", "100000002", "100000003"], tx));
    expect(jobs.map((job) => [job.jobId, job.shouldFetch, job.reason])).toEqual([
      ["100000001", false, "already_processed_or_pending"],
      ["100000002", true, "policy_changed"],
      ["100000003", true, "new"],
    ]);
  });
});
