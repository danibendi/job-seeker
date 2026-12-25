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

  /** LinkedIn asks for a check during a reading: the worker records the stop and hands the task to the owner. */
  async function meetCheck(claim: Claim, now: Date) {
    vi.setSystemTime(now);
    const row = await taskRow(claim.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const state = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      await scan.recordLinkedinScanStop(row, { track: "backfill", plan_hash: state.plan_hash, pending_detail_job_ids: [], reason: "authentication_required" }, tx);
    });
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
    const running = await searchNow(at("09:00"));
    expect(running.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(running.task.payload.linkedinPace).toEqual(FULL);
    expect(await sessions()).toHaveLength(1);

    // A planned reading that comes up while one is running is closed quietly: it asks nothing of the owner.
    const blocked = await plannedReading(at("09:10"));
    expect(blocked).toBeNull();
    let [, planned] = await searches();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: a LinkedIn reading is already running." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "busy", requestedSources: ["linkedin"] });
    expect(planned.payload.linkedinPace).toBeUndefined();
    expect((await sql`select status from requests where id = ${planned.request_id}`)[0].status).toBe("dismissed");
    expect(await sessions()).toHaveLength(1);

    // The LinkedIn part of a search with other sources ends when the worker reports it, before the search does.
    vi.setSystemTime(at("09:22"));
    await tasks.updateAgentTaskProgress(running.task.id, grant(running), { linkedin_collection_result: { pace: pace({ resultPages: 5, jobPages: 9, seconds: 1100, left: { jobPages: 4, searches: 1 } }) } }, at("09:22"));
    let rows = await sessions();
    expect(rows[0]).toMatchObject({ result_pages: 5, job_pages: 9, seconds: 1100, left_job_pages: 4 });
    expect(rows[0].ended_at).toEqual(at("09:22"));
    await finish(running, at("09:40"), pace({ resultPages: 5, jobPages: 9, seconds: 1100, left: { jobPages: 4, searches: 1 } }));
    rows = await sessions();
    expect(rows[0].ended_at).toEqual(at("09:22"));

    // Less than three hours later nothing reads LinkedIn, planned or not.
    const early = await plannedReading(at("11:00"));
    expect(early).toBeNull();
    [, , planned] = await searches();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: it was read less than 3 hours ago." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "read_recently", linkedinSkippedDetail: { hours: 3 } });
    const again = await searchNow(at("11:30"));
    expect(again.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "read_recently", linkedinSkippedDetail: { hours: 3 } });
    expect(await sessions()).toHaveLength(1);
  });

  it("keeps a planned reading inside waking hours", async () => {
    // A start that slipped to the late evening is refused; a Search now is the owner's own act and may still read.
    const late = await plannedReading(at("19:58"));
    expect(late).toBeNull();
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

    // With no numbers from the worker the reading counts as everything it was allowed.
    const later = await searchNow(at("14:00"));
    expect(later.task.payload.linkedinPace).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 1800 });
    await finish(later, at("14:20"), pace({ resultPages: 10, jobPages: 20, seconds: 1200 }));
    const third = await searchNow(at("18:00"));
    expect(third.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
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
