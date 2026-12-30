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
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Tasks = typeof import("../src/lib/agent-tasks");
type Scan = typeof import("../src/lib/linkedin-scan");
type Connection = typeof import("../src/lib/linkedin-connection-store");
type LinkedinStore = typeof import("../src/lib/linkedin-store");
type Labels = typeof import("../src/lib/linkedin-search-labels");
type PacingStore = typeof import("../src/lib/linkedin-pacing-store");
type Contract = typeof import("../src/lib/linkedin-scan-contract");
type Signin = typeof import("../src/lib/linkedin-connection");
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

/**
 * What a claimed search may read. The moment it must have ended is the grant
 * time plus its seconds; "a reading's deadline" checks that, so the other
 * tests name the numbers alone.
 */
function allowance(claim: { task: { payload: Record<string, unknown> } } | Record<string, unknown> | null | undefined) {
  const payload = (claim && "task" in claim ? (claim.task as { payload: Record<string, unknown> }).payload : claim?.payload) as Record<string, unknown> | undefined;
  const granted = payload?.linkedinPace as (typeof FULL & { deadlineAt?: string }) | undefined;
  if (!granted) return undefined;
  const { deadlineAt, ...numbers } = granted;
  expect(deadlineAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  return numbers;
}

/**
 * A worker's own record of one reading: it opened a hosted browser, its last
 * question to the reader was answered with nothing more seen, the connection
 * stayed the one required, and the browser's stop was confirmed.
 */
function pace(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, resultPages: 4, jobPages: 12, seconds: 900, stopReason: "finished", trouble: null,
    left: { jobPages: 0, searches: 0 }, connection: { mode: "managed", country: "zz", addressStable: true, held: true },
    browserOpened: true, browserClosed: true, finalCheck: "clear",
    ...over,
  };
}

/** One call a real run of the worker sent the app, as tests/fixtures/linkedin-contract keeps it. */
type SentCall = { call: string; arguments: Record<string, unknown> };

/**
 * The calls of one worker run, in the order they were sent. The worker's own
 * tests (tests/python/test_linkedin_reader_session.py) produce these files and
 * check that the worker still sends exactly this; the tests here give the app
 * the same calls and check what it decides.
 */
function sent(name: string): SentCall[] {
  const data = JSON.parse(readFileSync(new URL(`./fixtures/linkedin-contract/${name}.json`, import.meta.url), "utf8")) as SentCall | SentCall[];
  return Array.isArray(data) ? data : [data];
}

/** What the browser provider reported for a reading's browser once it stopped: two cents. */
const RECEIPT = { id: "00000000-0000-4000-8000-0000000000aa", status: "stopped", browserCost: "0.01", proxyCost: "0.01", proxyUsedMb: "2" };

describe.skipIf(!enabled)("LinkedIn reading on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let tasks: Tasks;
  let scan: Scan;
  let connectionStore: Connection;
  let linkedinStore: LinkedinStore;
  let labels: Labels;
  let pacingStore: PacingStore;
  let contract: Contract;
  let signin: Signin;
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
    pacingStore = await import("../src/lib/linkedin-pacing-store");
    contract = await import("../src/lib/linkedin-scan-contract");
    signin = await import("../src/lib/linkedin-connection");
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
    await sql`insert into linkedin_connection (id, status, account_name, signin_connection, connected_at) values ('owner', 'connected', 'Synthetic Account', 'zz', '2030-01-01T00:00:00Z')
      on conflict (id) do update set status = 'connected', account_name = 'Synthetic Account', signin_connection = 'zz', connected_at = '2030-01-01T00:00:00Z', signed_out_at = null,
        signin_task_id = null, signin_live_url = null, signin_ready_at = null, signin_expires_at = null, signin_outcome = null, signin_ended_at = null,
        signin_cleanup_until = null, signin_browser_until = null, signin_earlier_browser_until = null, rest_until = null, rest_cause = null, next_read_at = null`;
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
  async function queueSignin(now: Date, mode = "switch") {
    vi.setSystemTime(now);
    const { task } = await tasks.enqueueAgentTask({ kind: "linkedin_signin", executor: "codex", dedupeKey: `synthetic-signin:${randomUUID()}`, maxAttempts: 1, payload: { windowSeconds: 1_800, mode } });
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
    const linkedin = { status: "partial", ...(record ? { pace: record, browser_usage: RECEIPT } : {}) };
    return tasks.completeAgentTask(claim.task.id, grant(claim), mixed ? { status: "partial", linkedin_collection: linkedin } : linkedin, now);
  }

  /** A sign-in whose window is open, held by a worker that is about to report how it ended. */
  async function openSignin(now: Date, mode = "fresh") {
    vi.setSystemTime(now);
    const [task] = await db.getDb().insert(schema.agentTasks).values({
      kind: "linkedin_signin", executor: "codex", status: "running", dedupeKey: `synthetic-signin:${randomUUID()}`,
      payload: { mode }, attemptCount: 1, claimedBy: worker.workerId, leaseExpiresAt: new Date("2099-01-01T00:00:00Z"), startedAt: now,
    }).returning();
    await sql`update linkedin_connection set signin_task_id = ${task.id}, signin_outcome = null, signin_ready_at = ${now}, signin_expires_at = '2099-01-01T00:00:00Z' where id = 'owner'`;
    return task;
  }

  /**
   * The owner signs in again: the worker reports one signed-in account and the
   * home connection it used, having swept the profile and confirmed its own
   * hosted browser stopped.
   */
  async function signInAgain(now: Date) {
    const task = await openSignin(now);
    const result = await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(task, { outcome: "connected", account_name: "Synthetic Account", connection: "zz", browser_closed: true, swept: true }, tx));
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
    expect(allowance(claim)).toEqual(FULL);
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
    expect(allowance(claim)).toBeUndefined();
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
    expect(allowance(first)).toEqual(FULL);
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
    expect(allowance(second)).toEqual(FULL);
    await finish(second, at("13:45"), pace({ resultPages: 3, jobPages: 20, seconds: 1400, stopReason: "job_allowance", left: { jobPages: 11, searches: 0 } }));

    // Two readings a day: the next one is tomorrow, whatever is still unread.
    expect(await tasks.runLinkedinReadTick(at("13:46"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);

    // A Search now the same evening runs its other sources and opens no browser for LinkedIn.
    const evening = await searchNow(at("17:00"));
    expect(evening.task.payload).toMatchObject({ sources: ["public"], requestedSources: ["linkedin", "public"], linkedinSkipped: "daily_done" });
    expect(allowance(evening)).toBeUndefined();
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
    expect(allowance(later)).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 1800 });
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
    expect(allowance(running)).toEqual(FULL);
    expect(await sessions()).toHaveLength(1);

    // The planned reading comes up while that one is running: it is closed quietly and asks nothing of the owner.
    expect(await claimAt(at("09:10"))).toBeNull();
    let [planned] = await plannedTasks();
    expect(planned).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: a LinkedIn reading is already running." });
    expect(planned.payload).toMatchObject({ linkedinSkipped: "busy", requestedSources: ["linkedin"] });
    expect(allowance(planned)).toBeUndefined();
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
    expect(allowance(evening)).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 1200 });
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
    expect(allowance(back)).toEqual({ maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 });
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
    expect(allowance(later)).toBeUndefined();
    await finish(later, at("14:05"), null);
    expect(await tasks.runLinkedinReadTick(at("14:10"), () => 0)).toEqual({ state: "planned", created: false });
    expect(((await connection()).next_read_at as Date).toISOString()).toBe(`${day(1)}T08:00:00.000Z`);
    expect(await sessions()).toHaveLength(1);
    // The next day starts afresh.
    const tomorrow = await searchNow(at("09:00", 1));
    expect(allowance(tomorrow)).toEqual(FULL);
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
      // The first pass looks back 14 days unless the installation says otherwise.
      expect(backfill).toMatchObject({ mode: "bootstrap_30d", lookback_seconds_at_start: 14 * 86_400, settled: false, actionable: true });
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
      expect(backfill.lanes[0]).toMatchObject({ next_page: 2, next_cursor: "25", exhausted: false, lookback_seconds_at_start: 14 * 86_400 });
      expect(backfill.pending_detail_job_ids).toEqual(["1000000002", "100000003", "100000001", "99999999"]);
      const fresh = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash, "fresh"), tx);
      expect(fresh.mode).toBe("early_look");
      // A finished listing is not resumed: a new one starts, looking back to the start of the last.
      expect(fresh.lanes[0]).toMatchObject({ next_page: 1, exhausted: false });
      expect(fresh.lanes[0].lookback_seconds_at_start).toBe(2 * 86_400 + 3_600);
    });
  });

  it("keeps the first-pass length an installation setting, and the length a first pass began with", async () => {
    process.env.COMPASS_LINKEDIN_FIRST_PASS_DAYS = "21";
    try {
      const first = await searchNow(at("09:00"));
      const row = await taskRow(first.task.id);
      await db.getDb().transaction(async (tx) => {
        const { policyHash } = await linkedinStore.linkedinPolicy(tx);
        const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
        expect(backfill).toMatchObject({ mode: "bootstrap_30d", lookback_seconds_at_start: 21 * 86_400 });
        expect(backfill.lanes[0].lookback_seconds_at_start).toBe(21 * 86_400);
      });
      await finish(first, at("09:20"), pace({ left: { jobPages: 0, searches: 1 } }));
      delete process.env.COMPASS_LINKEDIN_FIRST_PASS_DAYS;
      const next = await searchNow(at("14:00"));
      const nextRow = await taskRow(next.task.id);
      await db.getDb().transaction(async (tx) => {
        const { policyHash } = await linkedinStore.linkedinPolicy(tx);
        const backfill = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash), tx);
        expect(backfill.lanes[0].lookback_seconds_at_start).toBe(21 * 86_400);
        expect(backfill.lookback_seconds_at_start).toBe(21 * 86_400);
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
    // The first attempt's reading is on its own row. The task's checkpoint no
    // longer carries it: a worker taking the task up again is not handed it.
    const [task] = await searches();
    expect(task.checkpoint.linkedin_collection_result.pace).toBeUndefined();
    expect(retried.task.checkpoint).toMatchObject({ linkedin_collection_result: {} });
    expect(JSON.stringify(retried.task.checkpoint)).not.toContain('"pace"');
    // The operator still sees both readings, each named by its attempt.
    const readings = await db.getDb().transaction((tx) => pacingStore.finishedLinkedinReadings(tx, [task.id]));
    expect(readings[task.id].map((reading) => labels.linkedinReadingLine(reading, true))).toEqual([
      "LinkedIn reading (attempt 1): 1 result page, 0 job pages, under 1 min, size and cost not reported.",
      "LinkedIn reading (attempt 2): no report from the worker; counted as its whole allowance.",
    ]);
    // The Operator page is given the same readings with its tasks.
    const operator = await (await import("../src/lib/data")).getOperatorData();
    expect(operator.linkedinReadings[task.id]).toEqual(readings[task.id]);
    expect(operator.tasks.some((listed) => listed.id === task.id)).toBe(true);
  });

  it("does not credit a retry with the reading that comes back in its checkpoint", async () => {
    // Attempt one of a search with other sources reports its LinkedIn reading, then the model fails.
    const mixed = await searchNow(at("08:00"));
    vi.setSystemTime(at("08:05"));
    await tasks.failAgentTask(mixed.task.id, grant(mixed), "The model stopped.", {
      retryable: true, now: at("08:05"),
      checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 1, jobPages: 0, seconds: 42, left: { jobPages: 3, searches: 1 } }), browser_usage: RECEIPT } },
    });
    const [stored] = await searches();
    const earlierRecord = stored.checkpoint.linkedin_collection_result;
    expect(earlierRecord.pace).toMatchObject({ attempt: 1, resultPages: 1, seconds: 42, costUsd: 0.02 });
    const retried = await claimAt(at("11:10")) as Claim;
    expect(retried.task).toMatchObject({ id: mixed.task.id, attemptCount: 2 });
    expect(retried.task.payload.sources).toEqual(["linkedin", "public"]);
    // The second attempt is stopped before it reads anything. Its worker sends
    // back the checkpoint it knew from before, attempt one's record included.
    vi.setSystemTime(at("11:12"));
    await tasks.failAgentTask(retried.task.id, grant(retried), "The worker was stopped.", {
      retryable: false, now: at("11:12"),
      checkpoint: { linkedin_collection_result: earlierRecord, message: "Synthetic shutdown" },
    });
    const rows = await sessions();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ attempt: 1, result_pages: 1, job_pages: 0, seconds: 42, cost_usd: 0.02 });
    // Attempt two has no numbers of its own: it counts as its whole allowance and an unknown cost, not as one page and two cents.
    expect(rows[1]).toMatchObject({ attempt: 2, stop_reason: "not_reported", result_pages: null, job_pages: null, seconds: null, cost_usd: null, record: null });
    const [task] = await searches();
    expect(JSON.stringify(task.checkpoint)).not.toContain('"pace"');
    // So nothing more is read that day.
    const later = await searchNow(at("16:00"));
    expect(later.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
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
    // The operator's line for this reading, from the reading's own row.
    const readings = await db.getDb().transaction((tx) => pacingStore.finishedLinkedinReadings(tx, [task.id, randomUUID()]));
    expect(Object.keys(readings)).toEqual([task.id]);
    expect(readings[task.id].map((reading) => labels.linkedinReadingLine(reading, readings[task.id].length > 1)))
      .toEqual(["LinkedIn reading: 4 result pages, 12 job pages, 15 min, 9.8 MB, $0.06."]);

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
    // Three minutes are what a new sign-in waits. A reading waits for all the
    // time the cancelled sign-in's browser was given (its window and four
    // minutes more, from 09:21): nothing confirmed that it stopped.
    expect((await connection()).signin_browser_until).toEqual(at("09:55"));
    const held = await searchNow(at("09:34"));
    expect(held.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(held, at("09:37"), null);
    // After that the ordinary rules decide again: here, the gap since the reading that ended at 09:20.
    const after = await searchNow(at("09:54"));
    expect(after.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "read_recently" });
  });

  it("keeps a reading out while the browser of a cancelled sign-in may still run, even when its worker has gone", async () => {
    const signin = await queueSignin(at("09:00"));
    expect((await signinWorker(at("09:01")))?.task.id).toBe(signin.id);
    // The sign-in's browser may run for its half hour and four minutes more.
    expect((await connection()).signin_browser_until).toEqual(at("09:35"));
    // She cancels at 09:10. The worker held its task a moment ago, so a new sign-in may start in three minutes.
    vi.setSystemTime(at("09:10"));
    await tasks.cancelAgentTask(signin.id, "Cancelled", at("09:10"));
    expect(await connection()).toMatchObject({ signin_cleanup_until: at("09:13"), signin_browser_until: at("09:35") });
    // But that worker may have died right after its last word, with its browser
    // open, and a reading closes nobody's browser: it waits the whole time.
    const soon = await searchNow(at("09:14"));
    expect(soon.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(soon, at("09:17"), null);
    await sql`update linkedin_connection set next_read_at = ${at("09:25")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("09:20"), () => 0)).toEqual({ state: "planned", created: false });
    expect(await plannedTasks()).toHaveLength(0);
    const late = await searchNow(at("09:32"));
    expect(late.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(late, at("09:34"), null);
    // From 09:35 the profile is free again.
    const free = await searchNow(at("09:34"));
    expect(free.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(await sessions()).toHaveLength(1);
  });

  it("lets a reading start at once after a sign-in whose worker confirmed its browser stopped", async () => {
    const signin = await queueSignin(at("09:00"));
    const opened = await signinWorker(at("09:01"));
    expect(opened?.task.id).toBe(signin.id);
    // Nobody signed in; the worker stops the browser and says so, having swept the profile when it started.
    vi.setSystemTime(at("09:08"));
    const row = await taskRow(signin.id);
    await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(row, { outcome: "failed", browser_closed: true, swept: true }, tx));
    await sql`update agent_tasks set status = 'failed', lease_expires_at = null where id = ${signin.id}`;
    expect(await connection()).toMatchObject({ signin_cleanup_until: null, signin_browser_until: null });
    const next = await searchNow(at("09:09"));
    expect(next.task.payload.sources).toEqual(["linkedin", "public"]);
  });

  it("keeps the browser profile, and counts the cost as unknown, while a reading's browser is not confirmed closed", async () => {
    await earlier("2031-03-02", 14.5);
    // The reading may run until 10:30. At 10:05 its worker reports real numbers,
    // and that the hosted browser did not confirm it stopped.
    const reading = await plannedReading(at("10:00")) as Claim;
    vi.setSystemTime(at("10:05"));
    await tasks.failAgentTask(reading.task.id, grant(reading), "The hosted browser did not confirm it stopped.", {
      retryable: false, now: at("10:05"),
      checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 1, jobPages: 2, seconds: 280, stopReason: "browser_unavailable", browserClosed: false }), browser_usage: {} } },
    });
    const session = (await sessions()).at(-1)!;
    expect(session).toMatchObject({ result_pages: 1, job_pages: 2, seconds: 280, browser_closed: false, cost_usd: null, traffic_mb: null });
    expect(session.ended_at).toEqual(at("10:05"));
    // Two minutes later nobody else gets the profile: not a reading, not a sign-in.
    const during = await searchNow(at("10:05"));
    expect(during.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(during, at("10:08"), null);
    const signin = await queueSignin(at("10:09"));
    expect(await signinWorker(at("10:10"))).toBeNull();
    // The browser may run to 10:30 and six minutes more.
    expect(await signinWorker(at("10:35"))).toBeNull();
    expect((await signinWorker(at("10:37")))?.task.id).toBe(signin.id);
    vi.setSystemTime(at("10:40"));
    await tasks.cancelAgentTask(signin.id, "Cancelled", at("10:40"));
    // A browser that was started and has no confirmed figures is never counted as
    // free: it is fifty cents of the month, which here reaches the ceiling.
    const next = await searchNow(at("09:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "month_spent" });
    await finish(next, at("09:05", 1), null);

    // A reading that started no browser at all (it was refused its connection) holds nothing and costs nothing.
    await sql`delete from linkedin_read_sessions`;
    const refused = await searchNow(at("09:00", 2));
    vi.setSystemTime(at("09:03", 2));
    await tasks.completeAgentTask(refused.task.id, grant(refused), { status: "partial", linkedin_collection: {
      status: "failed", pace: pace({ resultPages: 0, jobPages: 0, seconds: 4, stopReason: "connection_refused", browserOpened: false, browserClosed: false }), browser_usage: {},
    } }, at("09:03", 2));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "connection_refused", browser_closed: true, cost_usd: 0, traffic_mb: 0 });
    const signinAfter = await queueSignin(at("09:04", 2));
    expect((await signinWorker(at("09:05", 2)))?.task.id).toBe(signinAfter.id);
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
    expect(allowance(late)).toEqual(FULL);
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
    // Activity hides Search now while any request is a search the owner is waiting for.
    const { ownerSearchInProgress } = await import("../src/lib/search-history");
    const searchShownAsQueued = async () => (await sql<{ purpose: string; status: string; payload: Record<string, unknown> | null }[]>`
      select purpose, status, payload from requests`).some((request) => ownerSearchInProgress(request));
    await sql`update linkedin_connection set next_read_at = ${at("10:00")} where id = 'owner'`;
    vi.setSystemTime(at("09:45"));
    expect(await tasks.runLinkedinReadTick(at("09:45"), () => 0)).toEqual({ state: "queued", created: true });
    expect(await searchShownAsQueued()).toBe(false);
    const reading = await claimAt(at("10:00")) as Claim;
    expect(reading.task.payload.linkedinSitting).toBe(true);
    expect(await searchShownAsQueued()).toBe(false);
    // The owner's own search hides it, as before. It runs beside the reading and leaves LinkedIn out.
    const own = await searchNow(at("10:05"));
    expect(own.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    expect(await searchShownAsQueued()).toBe(true);
    await finish(own, at("10:10"), null);
    expect(await searchShownAsQueued()).toBe(false);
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

  it("gives each reading a fixed moment to end by, counted from when it is granted", async () => {
    // A planned reading granted at 19:55 has the five minutes left of the waking hours, whenever its worker starts.
    const late = await plannedReading(at("19:55")) as Claim;
    expect(late.task.payload.linkedinPace).toEqual({ maxResultPages: 10, maxJobPages: 20, maxSeconds: 300, deadlineAt: at("20:00").toISOString() });
    expect((await sessions())[0]).toMatchObject({ started_at: at("19:55"), allowed_seconds: 300 });
    await finish(late, at("19:59"), pace({ resultPages: 1, jobPages: 2, seconds: 230 }));
    // A Search now has its half hour from the minute it is claimed, at any hour.
    const pressed = await searchNow(at("23:10"));
    expect(pressed.task.payload.linkedinPace).toMatchObject({ maxSeconds: 1_800, deadlineAt: at("23:42").toISOString() });
    expect((await sessions())[1]).toMatchObject({ started_at: at("23:12"), allowed_seconds: 1_800 });
  });

  it("signs the owner out when the only word of a check is the reading's last report", async () => {
    // The worker's call at the moment of the check never arrived. Its last report names the check.
    const reading = await plannedReading(at("10:00")) as Claim;
    vi.setSystemTime(at("10:04"));
    await tasks.waitAgentTaskForUser(reading.task.id, grant(reading), {
      message: "LinkedIn asked for a check.",
      linkedin_collection_result: { pace: pace({ resultPages: 2, jobPages: 3, seconds: 240, stopReason: "authentication_required", trouble: "challenge" }), browser_usage: RECEIPT },
    }, at("10:04"));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", result_pages: 2 });
    let row = await connection();
    expect(row).toMatchObject({ status: "signed_out", signed_out_at: at("10:04") });
    // She is told, once, as after any sign-out.
    expect(await sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${reading.task.id}`).toHaveLength(1);
    // Nothing reads LinkedIn until she signs in again: not the planner, not a Search now the next day.
    expect(await tasks.runLinkedinReadTick(at("12:00"), () => 0.5)).toEqual({ state: "not_connected", created: false });
    const next = await searchNow(at("09:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(next, at("09:05", 1), null);
    expect(await sessions()).toHaveLength(1);
    // And the rest after her sign-in is the one for a check.
    await signInAgain(at("12:00", 1));
    row = await connection();
    expect(row).toMatchObject({ status: "connected", rest_cause: "check" });
    expect(row.rest_until).toEqual(at("12:00", 4));
  });

  it("signs the owner out on a sign-in stop named in a result, a failure or a progress report alike", async () => {
    const signedOutBy = async (offset: number, report: (claim: Claim, now: Date, record: Record<string, unknown>) => Promise<unknown>) => {
      await sql`delete from linkedin_read_sessions`;
      await sql`update linkedin_connection set status = 'connected', signed_out_at = null, connected_at = '2030-01-01T00:00:00Z', rest_until = null, rest_cause = null where id = 'owner'`;
      const reading = await searchNow(at("10:00", offset));
      const now = at("10:10", offset);
      vi.setSystemTime(now);
      await report(reading, now, { pace: pace({ resultPages: 1, jobPages: 1, seconds: 200, stopReason: "authentication_required", trouble: "signed_out" }), browser_usage: RECEIPT });
      expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "signed_out" });
      return (await connection()).status;
    };
    expect(await signedOutBy(0, (claim, now, record) => tasks.completeAgentTask(claim.task.id, grant(claim), { status: "partial", linkedin_collection: { status: "partial", ...record } }, now))).toBe("signed_out");
    expect(await signedOutBy(1, (claim, now, record) => tasks.failAgentTask(claim.task.id, grant(claim), "LinkedIn showed no account.", { retryable: false, now, checkpoint: { linkedin_collection_result: record } }))).toBe("signed_out");
    expect(await signedOutBy(2, async (claim, now, record) => {
      await tasks.updateAgentTaskProgress(claim.task.id, grant(claim), { linkedin_collection_result: record }, now);
      // The search's other sources finish; its result says nothing more about LinkedIn.
      await tasks.completeAgentTask(claim.task.id, grant(claim), { status: "partial" }, now);
    })).toBe("signed_out");
    // A report that only arrives after she has signed in again belongs to the
    // connection before: it does not sign the new one out.
    await sql`delete from linkedin_read_sessions`;
    await sql`update linkedin_connection set status = 'connected', signed_out_at = null, connected_at = '2030-01-01T00:00:00Z' where id = 'owner'`;
    const old = await searchNow(at("10:00", 3));
    await sql`update linkedin_connection set connected_at = ${at("10:05", 3)} where id = 'owner'`;
    vi.setSystemTime(at("10:10", 3));
    await tasks.completeAgentTask(old.task.id, grant(old), { status: "partial", linkedin_collection: { status: "partial", pace: pace({ stopReason: "authentication_required", trouble: "challenge" }), browser_usage: RECEIPT } }, at("10:10", 3));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge" });
    expect((await connection()).status).toBe("connected");
  });

  it("counts trouble that is only reported after the reading's own record", async () => {
    // A search with other sources: its LinkedIn part reports a clean record and the search goes on.
    const mixed = await searchNow(at("10:00"));
    vi.setSystemTime(at("10:20"));
    await tasks.updateAgentTaskProgress(mixed.task.id, grant(mixed), { linkedin_collection_result: { pace: pace(), browser_usage: RECEIPT } }, at("10:20"));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "finished", trouble: null, ended_at: at("10:20") });
    // As its browser closed LinkedIn refused a last request. The worker says so a minute later.
    await stop(mixed, at("10:21"), "source_backoff", "refused");
    let [session] = await sessions();
    expect(session).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", result_pages: 4, job_pages: 12, ended_at: at("10:20") });
    expect(await connection()).toMatchObject({ rest_cause: "refused", rest_until: at("10:21", 2) });
    await finish(mixed, at("10:30"), null);

    // The same when the late word comes in the search's final result, here of a check.
    await sql`delete from linkedin_read_sessions`;
    await sql`update linkedin_connection set rest_until = null, rest_cause = null where id = 'owner'`;
    const second = await searchNow(at("10:00", 3));
    vi.setSystemTime(at("10:20", 3));
    await tasks.updateAgentTaskProgress(second.task.id, grant(second), { linkedin_collection_result: { pace: pace(), browser_usage: RECEIPT } }, at("10:20", 3));
    vi.setSystemTime(at("10:40", 3));
    await tasks.completeAgentTask(second.task.id, grant(second), { status: "partial", linkedin_collection: { status: "partial", pace: pace({ stopReason: "authentication_required", trouble: "challenge" }), browser_usage: RECEIPT } }, at("10:40", 3));
    [session] = await sessions();
    expect(session).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", ended_at: at("10:20", 3) });
    expect((await connection()).status).toBe("signed_out");
  });

  it("starts a rest once, at the first word of trouble, however often the word is repeated", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    await stop(reading, at("10:01"), "source_backoff", "refused");
    expect((await connection()).rest_until).toEqual(at("10:01", 2));
    // The same call again two minutes later (a worker repeating a call whose answer it lost) changes nothing.
    await stop(reading, at("10:03"), "source_backoff", "refused");
    expect((await connection()).rest_until).toEqual(at("10:01", 2));
    // Nor does its last report, which names the refusal once more.
    await finish(reading, at("10:05"), pace({ resultPages: 1, jobPages: 0, seconds: 60, stopReason: "source_backoff", trouble: "refused" }));
    expect((await connection()).rest_until).toEqual(at("10:01", 2));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", result_pages: 1 });

    // A back-off nobody named is written down as a refusal at once, and a milder word afterwards does not change it.
    await sql`delete from linkedin_read_sessions`;
    await sql`update linkedin_connection set rest_until = null, rest_cause = null where id = 'owner'`;
    const unnamed = await searchNow(at("09:00", 3));
    await stop(unnamed, at("09:05", 3), "source_backoff");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", ended_at: null });
    expect((await connection()).rest_until).toEqual(at("09:05", 5));
    await stop(unnamed, at("09:06", 3), "source_backoff", "slow");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", earlier_trouble: "slow" });
    expect((await connection()).rest_until).toEqual(at("09:05", 5));
    // A check after a refusal is worse: it signs her out and is what the reading ended with. The rest stays where it started.
    await stop(unnamed, at("09:07", 3), "authentication_required", "challenge");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", rest_until: at("09:05", 5) });
    // The refusal named once more starts no second rest.
    await stop(unnamed, at("09:08", 3), "source_backoff", "refused");
    expect((await connection()).rest_until).toEqual(at("09:05", 5));
  });

  it("adds a month's readings up exactly, so the ceiling holds at its last cent", async () => {
    process.env.COMPASS_LINKEDIN_MONTHLY_USD = "1";
    try {
      // Nine readings of ten cents this month: ninety cents, and one more is allowed.
      for (let n = 1; n <= 9; n += 1) await earlier(`2031-03-0${n}`, 0.1);
      expect(await tasks.runLinkedinReadTick(at("07:00"), () => 0)).toMatchObject({ state: "planned" });
      expect(((await connection()).next_read_at as Date).toISOString().slice(0, 7)).toBe("2031-03");
      // A tenth makes exactly one dollar. Added as floating-point numbers they
      // come to a hair under it, which would let an eleventh reading through.
      await earlier("2031-03-09", 0.1);
      expect((await sql`select sum(cost_usd) < 1 as short from linkedin_read_sessions`)[0].short).toBe(true);
      const next = await searchNow(at("09:00"));
      expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "month_spent" });
      await finish(next, at("09:05"), null);
      expect(await tasks.runLinkedinReadTick(at("09:10"), () => 0)).toEqual({ state: "planned", created: false });
      expect(((await connection()).next_read_at as Date).toISOString()).toBe("2031-04-01T08:00:00.000Z");
    } finally {
      delete process.env.COMPASS_LINKEDIN_MONTHLY_USD;
    }
  });

  it("reads no LinkedIn for a search that was already queued once LinkedIn is taken out of the sources", async () => {
    vi.setSystemTime(at("09:00"));
    const queued = await tasks.enqueueSearchTask({ purpose: "search_now" });
    expect(queued.task.payload.sources).toEqual(["linkedin", "public"]);
    // A reading the app planned itself is waiting too.
    await sql`update linkedin_connection set next_read_at = ${at("09:20")} where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("09:15"), () => 0)).toEqual({ state: "queued", created: true });
    // The operator takes LinkedIn out of the search sources (the first step of an update).
    await sql`update agent_execution_settings set search_sources = ${["public"]} where id = 'owner'`;
    const claim = await claimAt(at("09:20")) as Claim;
    expect(claim.task.id).toBe(queued.task.id);
    expect(claim.task.payload).toMatchObject({ sources: ["public"], requestedSources: ["linkedin", "public"], linkedinSkipped: "source_off" });
    expect(allowance(claim)).toBeUndefined();
    expect(labels.linkedinSkippedNote({ status: "running", linkedinSkipped: claim.task.payload.linkedinSkipped })).toBe("LinkedIn skipped: it is not one of your search sources.");
    // The planned reading is dropped, with a line that says why.
    expect(await claimAt(at("09:21"), "second-worker")).toBeNull();
    expect((await plannedTasks()).at(-1)).toMatchObject({ status: "cancelled", last_error: "LinkedIn skipped: this reading is no longer planned." });
    expect(await sessions()).toHaveLength(0);
    // The search fails and is tried again while LinkedIn is still out: it still reads none.
    vi.setSystemTime(at("09:25"));
    await tasks.failAgentTask(claim.task.id, grant(claim), "The model stopped.", { retryable: true, now: at("09:25") });
    const retried = await claimAt(at("09:26")) as Claim;
    expect(retried.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "source_off" });
    expect(await sessions()).toHaveLength(0);
    // Back in the sources, a search tried again reads it as it asked to.
    vi.setSystemTime(at("09:30"));
    await tasks.failAgentTask(retried.task.id, grant(retried), "The model stopped.", { retryable: true, now: at("09:30") });
    await sql`update agent_execution_settings set search_sources = ${["linkedin", "public"]} where id = 'owner'`;
    const again = await claimAt(at("09:31")) as Claim;
    expect(again.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(again.task.payload.linkedinSkipped).toBeUndefined();
    expect(await sessions()).toHaveLength(1);
  });

  it("treats a sign-in from before readings were paced as signed out, until the owner signs in again", async () => {
    // Connected by a worker that never said which connection the sign-in used.
    await sql`update linkedin_connection set signin_connection = null where id = 'owner'`;
    expect(await tasks.runLinkedinReadTick(at("08:00"), () => 0)).toEqual({ state: "not_connected", created: false });
    const search = await searchNow(at("09:00"));
    expect(search.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(search, at("09:05"), null);
    expect(await sessions()).toHaveLength(0);
    // Home asks her to sign in again, as after any sign-out.
    expect(await connectionStore.linkedinSignInNeeded(db.getDb(), ["linkedin", "public"])).toBe(true);
    expect(await connectionStore.linkedinSignInNeeded(db.getDb(), ["public"])).toBe(false);

    // A worker that has not been updated still reports a sign-in without saying which connection it used: it connects nothing.
    const stale = await openSignin(at("09:30"));
    await expect(db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(stale, { outcome: "connected", account_name: "Synthetic Account" }, tx)))
      .rejects.toThrow("needs the home connection it was made on");
    await expect(db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(stale, { outcome: "connected", account_name: "Synthetic Account", connection: "Zedland" }, tx)))
      .rejects.toThrow("needs the home connection it was made on");
    expect(await connection()).toMatchObject({ signin_connection: null, signin_outcome: null });
    expect(await connectionStore.linkedinSignInNeeded(db.getDb(), ["linkedin"])).toBe(true);

    // A sign-in on the operator's own local browser, declared to be on the home connection, connects too.
    await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(stale, { outcome: "connected", account_name: "Synthetic Account", connection: "local" }, tx));
    expect(await connection()).toMatchObject({ status: "connected", signin_connection: "local" });
    await sql`update agent_tasks set status = 'succeeded', lease_expires_at = null where id = ${stale.id}`;
    // An updated worker with a hosted browser names the country: she is connected, and readings come back slowly as after any sign-in.
    await signInAgain(at("10:00"));
    expect(await connection()).toMatchObject({ status: "connected", signin_connection: "zz" });
    expect(await connectionStore.linkedinSignInNeeded(db.getDb(), ["linkedin"])).toBe(false);
    const next = await searchNow(at("10:10"));
    expect(next.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(allowance(next)).toEqual({ maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 });
  });

  it("does not deadlock when a worker's claim clears an expired sign-in while the planner holds the reading lock", async () => {
    // A sign-in whose worker stopped answering, and a search waiting to be claimed.
    const signin = await queueSignin(at("09:00"));
    vi.setSystemTime(at("09:01"));
    expect((await tasks.claimAgentTask({ ...worker, workerId: "signin-worker", kinds: ["linkedin_signin"], now: at("09:01"), leaseSeconds: 60 }))?.task.id).toBe(signin.id);
    vi.setSystemTime(at("09:05"));
    const queued = await tasks.enqueueSearchTask({ purpose: "search_now" });

    // The planner at the point where it holds the reading lock and has not read the connection yet.
    const planner = postgres(url!, { max: 1 });
    let lockHeld = () => {};
    const holdingLock = new Promise<void>((resolve) => { lockHeld = resolve; });
    let goOn = () => {};
    const claimIsWaiting = new Promise<void>((resolve) => { goOn = resolve; });
    try {
      const planning = planner.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext('owner:linkedin-reading'))`;
        lockHeld();
        await claimIsWaiting;
        // With the two taking their locks in opposite orders, this would wait
        // for the claim while the claim waits for the planner.
        await tx`set local lock_timeout = '4s'`;
        return tx`select status from linkedin_connection where id = 'owner' for update`;
      });
      await holdingLock;
      // The claim finds the expired sign-in, which it must end on the connection row, and then the search.
      const claiming = claimAt(at("09:10"));
      // It is waiting for the reading lock, having written nothing the planner needs.
      for (let tries = 0; tries < 200; tries += 1) {
        if ((await sql`select 1 from pg_locks where locktype = 'advisory' and not granted`).length) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await sql`select 1 from pg_locks where locktype = 'advisory' and not granted`).toHaveLength(1);
      goOn();
      expect(await planning).toHaveLength(1);
      const claim = await claiming as Claim;
      expect(claim.task.id).toBe(queued.task.id);
      // The sign-in is over, and its browser may still be open: the search reads no LinkedIn.
      expect(claim.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
      expect((await taskRow(signin.id)).status).toBe("failed");
      expect((await connection()).signin_outcome).toBe("failed");
    } finally {
      goOn();
      await planner.end({ timeout: 1 });
    }
  });

  it("does not deadlock when a finishing search's coverage meets a reading's scan state", async () => {
    // A search of every source began the first pass; its LinkedIn stage is over and its public stage runs on.
    const first = await searchNow(at("09:00"));
    const row = await taskRow(first.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
    });

    // A reading's scan state at the point where it holds the search settings
    // row and is about to bring that search's first pass up to date.
    const reading = postgres(url!, { max: 1 });
    let rowHeld: (pid: number) => void = () => {};
    const holdingRow = new Promise<number>((resolve) => { rowHeld = resolve; });
    let goOn = () => {};
    const finishIsWaiting = new Promise<void>((resolve) => { goOn = resolve; });
    try {
      const looking = reading.begin(async (tx) => {
        await tx`select id from search_settings where id = 'owner' for update`;
        const [{ pid }] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        rowHeld(pid);
        await finishIsWaiting;
        // With the two taking the settings row and the scan run in opposite
        // orders, this would wait for the search while it waits for this.
        await tx`set local lock_timeout = '4s'`;
        return tx`update linkedin_search_runs set updated_at = now() where task_id = ${first.task.id} returning id`;
      });
      const readingPid = await holdingRow;
      // The search finishes: it waits for the settings row, holding no scan run.
      const finishing = finish(first, at("09:20"), pace({ resultPages: 1, jobPages: 0, seconds: 300 }));
      // Only a session of this database that the reading holds up counts.
      const heldUp = () => sql`select pid from pg_stat_activity
        where datname = current_database() and ${readingPid}::int = any(pg_blocking_pids(pid))`;
      for (let tries = 0; tries < 200; tries += 1) {
        if ((await heldUp()).length) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await heldUp()).toHaveLength(1);
      goOn();
      expect(await looking).toHaveLength(1);
      expect((await finishing).task.status).toBe("succeeded");
    } finally {
      goOn();
      await reading.end({ timeout: 1 });
    }
  });

  it("goes on to daily reads when the first pass ended with a gap no reading can close", async () => {
    // The first pass reads its only lane as far as it can: LinkedIn's paging could not be verified.
    const first = await searchNow(at("09:00"));
    const row = await taskRow(first.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      const fresh = await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx);
      expect(fresh.mode).toBe("early_look");
      await scan.recordLinkedinScanPage(row, { track: "fresh", plan_hash: fresh.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, job_ids: [], pending_detail_job_ids: [], exhausted: true }, tx);
      const stopped = await scan.recordLinkedinScanStop(row, { track: "backfill", plan_hash: backfill.plan_hash, lane_key: "lane-a", pending_detail_job_ids: [], reason: "pagination_unverified" }, tx);
      // Unfinished for good: not settled, and nothing left that a reading could do.
      expect(stopped.state).toMatchObject({ settled: false, complete: false, actionable: false });
      expect(stopped.state.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "lane_not_exhausted", reason: "pagination_unverified" })]));
    });
    await finish(first, at("09:20"), pace({ resultPages: 2, jobPages: 0, seconds: 500 }));
    expect((await searches())[0].result.linkedin_coverage).toMatchObject({ phase: "bootstrap_30d", complete: false });

    // The next day's reading is not a first pass that can do nothing: it is a daily read for new roles.
    const next = await searchNow(at("10:00", 1));
    const nextRow = await taskRow(next.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const backfill = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash), tx);
      // The gap stays on the first pass's record.
      expect(backfill).toMatchObject({ settled: false, actionable: false });
      expect(backfill.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "lane_not_exhausted", reason: "pagination_unverified" })]));
      const fresh = await scan.getOrCreateLinkedinScanState(nextRow, plan(policyHash, "fresh"), tx);
      expect(fresh).toMatchObject({ mode: "daily_1d", actionable: true });
      expect(fresh.lanes[0]).toMatchObject({ next_page: 1, exhausted: false });
      await scan.recordLinkedinScanPage(nextRow, { track: "fresh", plan_hash: fresh.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, job_ids: [], pending_detail_job_ids: [], exhausted: true }, tx);
      expect(await scan.linkedinCoverageForTaskCompletion(nextRow, tx)).toMatchObject({ phase: "daily_1d", fresh_observation_complete: true });
    });
  });

  it("calls a reading unfinished while its early look for new roles has work left, even with the first pass done", async () => {
    const first = await searchNow(at("09:00"));
    const candidateId = first.task.payload.candidateId as string;
    const row = await taskRow(first.task.id);
    await observe(candidateId, ["100000011", "100000012"]);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      const fresh = await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx);
      expect(fresh.mode).toBe("early_look");
      // The early look lists two new roles and has a further page; neither description is read yet.
      await scan.recordLinkedinScanPage(row, { track: "fresh", plan_hash: fresh.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, next_cursor: "25", job_ids: ["100000011", "100000012"], pending_detail_job_ids: ["100000011", "100000012"], exhausted: false }, tx);
      // The first pass finds its one lane empty: it is done.
      const done = await scan.recordLinkedinScanPage(row, { track: "backfill", plan_hash: backfill.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, job_ids: [], pending_detail_job_ids: [], exhausted: true }, tx);
      expect(done.state).toMatchObject({ complete: true, settled: true, actionable: false });
      const coverage = await scan.linkedinCoverageForTaskCompletion(row, tx);
      expect(coverage).toMatchObject({ phase: "bootstrap_30d", historical_backfill_complete: true, fresh_observation_complete: false, fresh_details_complete: false, complete: false });
      expect(coverage?.fresh).toMatchObject({ actionable: true, pending_detail_count: 2 });
    });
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

  const signedOutNotices = (taskId: string) => sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${taskId}`;
  const lastReport = (record: Record<string, unknown>) => ({ linkedin_collection_result: { pace: pace({ resultPages: 1, jobPages: 2, seconds: 300, ...record }), browser_usage: RECEIPT } });
  const CHECK_AFTER_REFUSAL = { stopReason: "authentication_required", trouble: "challenge", earlierTrouble: "refused", finalCheck: "trouble" };

  it.each([
    ["lost connection", { connection: { mode: "managed", held: false } }],
    ["reader gone", { finalCheck: "reader_gone" }],
    ["unanswered", { finalCheck: "unanswered" }],
    ["missing answer", { finalCheck: null }],
    ["local tab left open", { browserClosed: false, connection: { mode: "local" } }],
  ] as const)("ends the day for late doubt after clear progress (%s) without charging twice", async (_, worse) => {
    const reading = await searchNow(at("08:00"));
    await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), lastReport({}), at("08:10"));
    // A clear collection, a worse top-level report and the older clear checkpoint all arrive together.
    await tasks.completeAgentTask(reading.task.id, grant(reading), {
      linkedin_collection: lastReport({}).linkedin_collection_result, pace: pace({ ...worse, resultPages: 9, seconds: 900 }),
    }, at("08:20"));
    const next = await searchNow(at("13:00"));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    expect(await sessions()).toMatchObject([{ ended_at: at("08:10"), result_pages: 1, job_pages: 2, seconds: 300, cost_usd: 0.02 }]);
  });

  it.each(["stop", "progress", "failure", "wait", "completion"])("extends a reconnected account's rest on a late check via %s", async (route) => {
    const reading = await searchNow(at("08:00"));
    await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), lastReport({
      stopReason: "authentication_required", trouble: "signed_out", finalCheck: "trouble",
    }), at("08:10"));
    await signInAgain(at("08:15"));
    expect((await connection()).rest_until).toEqual(at("08:15", 1));
    const now = at("08:25");
    vi.setSystemTime(now);
    const checkpoint = lastReport({ stopReason: "authentication_required", trouble: "challenge", finalCheck: "trouble" });
    if (route === "stop") await stop(reading, now, "authentication_required", "challenge");
    if (route === "progress") await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), checkpoint, now);
    if (route === "failure") await tasks.failAgentTask(reading.task.id, grant(reading), "Public stage failed.", { checkpoint, retryable: false, now });
    if (route === "wait") await tasks.waitAgentTaskForUser(reading.task.id, grant(reading), { ...checkpoint, message: "Public stage paused." }, now);
    if (route === "completion") await tasks.completeAgentTask(reading.task.id, grant(reading), { linkedin_collection: checkpoint.linkedin_collection_result }, now);
    expect(await connection()).toMatchObject({ status: "connected", signed_out_at: null, rest_cause: "check", rest_until: at("08:15", 3) });
    expect(await sessions()).toMatchObject([{ trouble: "challenge", earlier_trouble: "signed_out", cost_usd: 0.02, ended_at: at("08:10") }]);
    expect(await signedOutNotices(reading.task.id)).toHaveLength(1);
  });

  it("keeps only categorical stops on the result and every checkpoint holder", async () => {
    const reading = await searchNow(at("08:00"));
    const clean = { reason: "authentication_required", track: "fresh", operation: "detail", identityCount: 1, authenticated: true, identityMatched: false };
    const dirty = { ...clean, title: "sensitive", pathname: "/sensitive", laneKey: "sensitive", detail: "sensitive", auth: { title: "sensitive" } };
    const holder = { stops: [dirty, { reason: "sensitive" }] };
    const input = { ...holder, linkedin_collection: holder, linkedin_collection_result: holder };
    await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), input, at("08:05"));
    await tasks.completeAgentTask(reading.task.id, grant(reading), input, at("08:10"));
    const row = await taskRow(reading.task.id);
    for (const stored of [row.checkpoint, row.result]) {
      expect(JSON.stringify(stored)).not.toContain("sensitive");
      expect(stored).toMatchObject({ stops: [clean], linkedin_collection: { stops: [clean] }, linkedin_collection_result: { stops: [clean] } });
    }
  });

  it("signs the owner out when a check follows a refusal in the same reading, and keeps both", async () => {
    const reading = await plannedReading(at("10:00")) as Claim;
    // LinkedIn refuses a page: the rest for a refusal starts at that word.
    await stop(reading, at("10:05"), "source_backoff", "refused");
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "refused", rest_until: at("10:05", 2) });
    // As the reader stops, LinkedIn asks for a check. The worker says that too, and the worse word decides.
    await stop(reading, at("10:06"), "authentication_required", "challenge");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:06"), rest_cause: "refused", rest_until: at("10:05", 2) });
    expect(await signedOutNotices(reading.task.id)).toHaveLength(1);
    // A repeat of either word, and the last report naming both, change nothing more.
    await stop(reading, at("10:07"), "source_backoff", "refused");
    await stop(reading, at("10:07"), "authentication_required", "challenge");
    vi.setSystemTime(at("10:08"));
    await tasks.waitAgentTaskForUser(reading.task.id, grant(reading), { message: "LinkedIn asked for a check.", ...lastReport(CHECK_AFTER_REFUSAL) }, at("10:08"));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused", result_pages: 1 });
    expect(await signedOutNotices(reading.task.id)).toHaveLength(1);
    expect(await connection()).toMatchObject({ signed_out_at: at("10:06"), rest_until: at("10:05", 2) });
    // Nothing reads LinkedIn until she signs in again. The rest after that is the one for a check, the longer of the two.
    const next = await searchNow(at("09:00", 1));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(next, at("09:05", 1), null);
    await signInAgain(at("12:00", 1));
    const row = await connection();
    expect(row).toMatchObject({ status: "connected", rest_cause: "check" });
    expect(row.rest_until).toEqual(at("12:00", 4));
  });

  it("signs the owner out on a check after a refusal that only the reading's last report names", async () => {
    const reset = async () => {
      await sql`delete from linkedin_read_sessions`;
      await sql`update linkedin_connection set status = 'connected', signed_out_at = null, connected_at = '2030-01-01T00:00:00Z', rest_until = null, rest_cause = null where id = 'owner'`;
    };
    // The refusal reached the app while the worker was reading; the check after it did not.
    const told = await plannedReading(at("10:00")) as Claim;
    await stop(told, at("10:05"), "source_backoff", "refused");
    vi.setSystemTime(at("10:08"));
    await tasks.waitAgentTaskForUser(told.task.id, grant(told), { message: "LinkedIn asked for a check.", ...lastReport(CHECK_AFTER_REFUSAL) }, at("10:08"));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:08"), rest_cause: "refused", rest_until: at("10:05", 2) });
    expect(await signedOutNotices(told.task.id)).toHaveLength(1);

    // Neither word reached the app before the last report: both count from there, the refusal's rest included.
    await reset();
    const silent = await searchNow(at("10:00", 3));
    vi.setSystemTime(at("10:10", 3));
    await tasks.completeAgentTask(silent.task.id, grant(silent), { status: "partial", linkedin_collection: { status: "partial", ...lastReport(CHECK_AFTER_REFUSAL).linkedin_collection_result } }, at("10:10", 3));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:10", 3), rest_cause: "refused", rest_until: at("10:10", 5) });
    expect(await signedOutNotices(silent.task.id)).toHaveLength(1);

    // The reading's own record came first and was clean; the search's final result names both.
    await reset();
    const mixed = await searchNow(at("10:00", 6));
    vi.setSystemTime(at("10:20", 6));
    await tasks.updateAgentTaskProgress(mixed.task.id, grant(mixed), lastReport({}), at("10:20", 6));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "finished", trouble: null, earlier_trouble: null, ended_at: at("10:20", 6) });
    vi.setSystemTime(at("10:40", 6));
    await tasks.completeAgentTask(mixed.task.id, grant(mixed), { status: "partial", linkedin_collection: { status: "partial", ...lastReport(CHECK_AFTER_REFUSAL).linkedin_collection_result } }, at("10:40", 6));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused", ended_at: at("10:20", 6) });
    expect(await connection()).toMatchObject({ status: "signed_out", rest_cause: "refused", rest_until: at("10:40", 8) });
    expect(await signedOutNotices(mixed.task.id)).toHaveLength(1);
  });

  it("keeps a milder word of trouble beside a worse one, whichever comes first, and never softens the ending", async () => {
    // A check first; a refusal seen while the browser closed is kept beside it and starts its own rest.
    const reading = await plannedReading(at("10:00")) as Claim;
    await stop(reading, at("10:05"), "authentication_required", "signed_out");
    await stop(reading, at("10:06"), "source_backoff", "refused");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "signed_out", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", rest_cause: "refused", rest_until: at("10:06", 2) });
    // A check is worse than a plain sign-out: it decides the rest after she signs in again.
    await stop(reading, at("10:07"), "authentication_required", "challenge");
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    // Slow answers reported last change nothing.
    await stop(reading, at("10:08"), "source_backoff", "slow");
    vi.setSystemTime(at("10:09"));
    await tasks.waitAgentTaskForUser(reading.task.id, grant(reading), { message: "LinkedIn answered slowly.", ...lastReport({ stopReason: "source_backoff", trouble: "slow" }) }, at("10:09"));
    expect((await sessions())[0]).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused" });
    expect(await signedOutNotices(reading.task.id)).toHaveLength(1);
    await signInAgain(at("12:00", 1));
    expect(await connection()).toMatchObject({ rest_cause: "check", rest_until: at("12:00", 4) });
  });

  it("reads nothing more on a day a reading could not say what its reader last saw, or lost the connection it must use", async () => {
    const laterThatDay = async (offset: number, record: Record<string, unknown>) => {
      await sql`delete from linkedin_read_sessions`;
      const reading = await searchNow(at("09:00", offset));
      await finish(reading, at("09:20", offset), pace({ resultPages: 1, jobPages: 2, seconds: 600, left: { jobPages: 3, searches: 1 }, ...record }));
      // Hours later, past the gap between readings.
      const later = await searchNow(at("13:00", offset));
      const { payload } = later.task;
      await finish(later, at("13:10", offset), (payload.sources as string[]).includes("linkedin") ? pace() : null);
      return payload;
    };
    // An untroubled reading leaves the day's second reading to a later Search now.
    expect((await laterThatDay(0, {})).sources).toEqual(["linkedin", "public"]);
    // The reader had ended before the worker's last question, or did not answer it.
    expect(await laterThatDay(1, { finalCheck: "reader_gone" })).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    expect(await laterThatDay(2, { finalCheck: "unanswered" })).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    // The worker did not say how the question ended, or said something that is not one of its words.
    expect(await laterThatDay(3, { finalCheck: undefined })).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    expect(await laterThatDay(4, { finalCheck: "fine" })).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    // The provider's last report contradicted the connection the reading must use.
    expect(await laterThatDay(5, { connection: { mode: "managed", country: "zz", addressStable: false, held: false } })).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    // Another address on the same kind of connection in the same country is not that.
    expect((await laterThatDay(6, { connection: { mode: "managed", country: "zz", addressStable: false, held: true } })).sources).toEqual(["linkedin", "public"]);
    // A reading that started no browser had no reader to ask.
    expect((await laterThatDay(7, { browserOpened: false, browserClosed: null, finalCheck: "not_needed" })).sources).toEqual(["linkedin", "public"]);
  });

  it("keeps a cancelled sign-in's browser out of readings when the sign-in after it never swept the profile", async () => {
    const cancelled = await queueSignin(at("09:00"));
    expect((await signinWorker(at("09:01")))?.task.id).toBe(cancelled.id);
    vi.setSystemTime(at("09:10"));
    await tasks.cancelAgentTask(cancelled.id, "Cancelled", at("09:10"));
    expect(await connection()).toMatchObject({ signin_cleanup_until: at("09:13"), signin_browser_until: at("09:35"), signin_earlier_browser_until: null });
    // She tries again. The new session's own browser may run until 09:49; the cancelled one keeps its 09:35.
    const second = await queueSignin(at("09:14"));
    expect((await signinWorker(at("09:15")))?.task.id).toBe(second.id);
    expect(await connection()).toMatchObject({ signin_browser_until: at("09:49"), signin_earlier_browser_until: at("09:35") });
    // Its worker fails at once, before it swept the profile (a setting was missing): it started no browser and stopped none.
    // What a real worker run sent in that case (tests/fixtures/linkedin-contract).
    const beforeSweep = signinReport("signin-failed-before-sweep");
    expect(beforeSweep).toEqual({ outcome: "failed", browser_closed: true, swept: false });
    vi.setSystemTime(at("09:16"));
    await db.getDb().transaction(async (tx) => connectionStore.finishLinkedinSignin(await taskRow(second.id), beforeSweep, tx));
    await sql`update agent_tasks set status = 'failed', lease_expires_at = null where id = ${second.id}`;
    // A new sign-in may start at once: its worker sweeps. A reading stops nobody's browser and waits for 09:35.
    expect(await connection()).toMatchObject({ signin_cleanup_until: null, signin_browser_until: null, signin_earlier_browser_until: at("09:35") });
    const soon = await searchNow(at("09:17"));
    expect(soon.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(soon, at("09:20"), null);
    const free = await searchNow(at("09:34"));
    expect(free.task.payload.sources).toEqual(["linkedin", "public"]);
    await finish(free, at("09:50"), pace());

    // The same, when the second worker did sweep the profile before it failed: nothing is left to wait for.
    await sql`delete from linkedin_read_sessions`;
    const again = await queueSignin(at("09:00", 1));
    expect((await signinWorker(at("09:01", 1)))?.task.id).toBe(again.id);
    vi.setSystemTime(at("09:10", 1));
    await tasks.cancelAgentTask(again.id, "Cancelled", at("09:10", 1));
    const sweeper = await queueSignin(at("09:14", 1));
    expect((await signinWorker(at("09:15", 1)))?.task.id).toBe(sweeper.id);
    vi.setSystemTime(at("09:16", 1));
    await db.getDb().transaction(async (tx) => connectionStore.finishLinkedinSignin(await taskRow(sweeper.id), { outcome: "failed", browser_closed: true, swept: true }, tx));
    await sql`update agent_tasks set status = 'failed', lease_expires_at = null where id = ${sweeper.id}`;
    expect(await connection()).toMatchObject({ signin_cleanup_until: null, signin_browser_until: null, signin_earlier_browser_until: null });
    const atOnce = await searchNow(at("09:17", 1));
    expect(atOnce.task.payload.sources).toEqual(["linkedin", "public"]);
  });

  it("frees the profile only as far as a finished sign-in's worker confirmed its browsers gone", async () => {
    // A worker that says nothing about its browsers frees nothing.
    const silent = await queueSignin(at("09:00"));
    expect((await signinWorker(at("09:01")))?.task.id).toBe(silent.id);
    vi.setSystemTime(at("09:05"));
    await db.getDb().transaction(async (tx) => connectionStore.finishLinkedinSignin(await taskRow(silent.id), { outcome: "failed" }, tx));
    await sql`update agent_tasks set status = 'failed', lease_expires_at = null where id = ${silent.id}`;
    expect(await connection()).toMatchObject({ signin_cleanup_until: at("09:35"), signin_browser_until: at("09:35") });

    // A sign-in on a local browser whose tab was not confirmed closed: the account is saved, and the profile stays held.
    await sql`update linkedin_connection set signin_cleanup_until = null, signin_browser_until = null where id = 'owner'`;
    const local = await queueSignin(at("10:00"));
    expect((await signinWorker(at("10:01")))?.task.id).toBe(local.id);
    // As a real worker run sent it (tests/fixtures/linkedin-contract).
    const tabOpen = signinReport("signin-local-tab-open");
    expect(tabOpen).toMatchObject({ outcome: "connected", connection: "local", browser_closed: false, swept: false });
    vi.setSystemTime(at("10:03"));
    expect(await db.getDb().transaction(async (tx) => connectionStore.finishLinkedinSignin(await taskRow(local.id), tabOpen, tx)))
      .toEqual({ status: "connected" });
    await sql`update agent_tasks set status = 'succeeded', lease_expires_at = null where id = ${local.id}`;
    expect(await connection()).toMatchObject({ status: "connected", account_name: tabOpen.account_name, signin_connection: "local", signin_browser_until: at("10:35") });
    const during = await searchNow(at("10:10"));
    expect(during.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "busy" });
    await finish(during, at("10:12"), null);
    const after = await searchNow(at("10:34"));
    expect(after.task.payload.sources).toEqual(["linkedin", "public"]);
  });

  it("passes only the sign-in phase to Home while the Settings link opens and expires", async () => {
    const pending = await queueSignin(at("08:00"));
    expect(await signin.getHomeLinkedinPhase()).toBe("opening");
    const claim = await signinWorker(at("08:01"));
    expect(claim?.task.id).toBe(pending.id);
    const row = await taskRow(pending.id);
    await db.getDb().transaction((tx) => connectionStore.openLinkedinSignin(row, { live_url: "https://live.browser-use.com/?fit=1#synthetic" }, tx));
    expect(await signin.getHomeLinkedinPhase()).toBe("ready");
    vi.setSystemTime(at("08:31"));
    expect(await signin.getHomeLinkedinPhase()).toBe("finishing");
    vi.setSystemTime(at("08:34"));
    expect(await signin.getHomeLinkedinPhase()).toBeNull();
  });

  it("tells the card when the worker saw LinkedIn signed in but could not read the account", async () => {
    const pending = await queueSignin(at("08:00"), "connect");
    const claim = await signinWorker(at("08:01"));
    expect(claim?.task.id).toBe(pending.id);
    const row = await taskRow(pending.id);
    await db.getDb().transaction((tx) => connectionStore.openLinkedinSignin(row, { live_url: "https://live.browser-use.com/?fit=1&ui=false#synthetic" }, tx));
    vi.setSystemTime(at("08:02"));
    const before = await signin.getLinkedinCard();
    expect(before?.state).toMatchObject({ kind: "ready" });
    expect(before?.state).not.toHaveProperty("accountUnconfirmed");
    // As the worker sends it once every desktop check came back unread.
    await tasks.updateAgentTaskProgress(claim!.task.id, grant(claim!), { linkedin_signin_page: "signed_in_unconfirmed", message: "LinkedIn looks signed in" }, at("08:20"));
    vi.setSystemTime(at("08:20"));
    expect((await signin.getLinkedinCard())?.state).toMatchObject({ kind: "ready", accountUnconfirmed: true });
    // The window then closes without the account.
    vi.setSystemTime(at("08:31"));
    expect((await signin.getLinkedinCard())?.state).toMatchObject({ kind: "window_closed", settling: true, accountUnconfirmed: true });
  });

  it.each(["switch", "connect"])("requires fresh sign-in if a check arrives while %s is queued", async (mode) => {
    const reading = await searchNow(at("08:00"));
    const queued = await queueSignin(at("08:05"), mode);
    expect(await signinWorker(at("08:06"))).toBeNull();
    await meetCheck(reading, at("08:10"));
    const claim = await signinWorker(at("08:12"));
    expect(claim?.task.id).toBe(queued.id);
    expect(claim?.task.payload.mode).toBe("fresh");
    expect((await taskRow(queued.id)).payload.mode).toBe("fresh");
  });

  it.each(["switch", "connect"])("cannot reconnect with %s invalidated by a check after claim", async (mode) => {
    const reading = await searchNow(at("08:00"));
    await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), { linkedin_collection_result: { pace: pace() } }, at("08:10"));
    const task = await openSignin(at("08:11"), mode);
    await stop(reading, at("08:12"), "authentication_required", "challenge");
    const result = await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(task, {
      outcome: "connected", account_name: "Synthetic Account", connection: "zz", browser_closed: true,
    }, tx));
    expect(result).toEqual({ status: "signed_out", outcome: "failed" });
    expect(await connection()).toMatchObject({ status: "signed_out", signin_outcome: "failed" });
  });

  it.each(["local", "zz"])("allows time to save a hosted sign-in before granting a read (%s)", async (mode) => {
    const now = at("08:00");
    const task = await openSignin(now);
    await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(task, {
      outcome: "connected", account_name: "Synthetic Account", connection: mode, browser_closed: true, swept: true,
    }, tx));
    const queued = await tasks.enqueueSearchTask({ purpose: "search_now" });
    // Posting checks released the separate search hold early.
    await sql`update agent_tasks set available_at = ${now} where id = ${queued.task.id}`;
    const first = await claimAt(new Date(now.getTime() + 5_000)) as Claim;
    expect(first.task.id).toBe(queued.task.id);
    if (mode === "local") {
      expect(allowance(first)).toBeDefined();
      return;
    }
    expect(first.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "profile_saving" });
    expect(await sessions()).toHaveLength(0);
    await tasks.completeAgentTask(first.task.id, grant(first), { status: "partial" }, at("08:01"));
    vi.setSystemTime(at("08:01"));
    await tasks.enqueueSearchTask({ purpose: "search_now" });
    expect(allowance(await claimAt(at("08:02")))).toBeDefined();
    expect((await connection()).status).toBe("connected");
  });

  it("asks for a sign-in that is seen to happen once a connection has been stopped", async () => {
    const queuedMode = async (now: Date) => {
      vi.setSystemTime(now);
      const started = await signin.startLinkedinSignin(now);
      const { payload } = await taskRow(started.taskId);
      expect(await signin.cancelLinkedinSignin(started.taskId, now)).toBe(true);
      return payload;
    };
    // A worker has asked for work a moment ago, so the assistant counts as online.
    await claimAt(at("08:00"));
    // Connected and read: a sign-in now is for another account.
    expect(await queuedMode(at("08:01"))).toMatchObject({ mode: "switch", windowSeconds: 1_800, requestExpiresAt: at("08:31").toISOString() });
    // LinkedIn asks for a check during a reading. The account the browser still holds must not reconnect by itself.
    const reading = await searchNow(at("08:02"));
    await meetCheck(reading, at("08:10"));
    expect((await connection()).status).toBe("signed_out");
    expect(await queuedMode(at("08:11"))).toMatchObject({ mode: "fresh" });
    // The same for a sign-in from before readings were paced, which is treated as signed out.
    await sql`update linkedin_connection set status = 'connected', signed_out_at = null, signin_connection = null where id = 'owner'`;
    expect(await queuedMode(at("08:12"))).toMatchObject({ mode: "fresh" });
    // Only an installation that never had a connection takes the account its browser shows.
    await sql`update linkedin_connection set status = 'not_connected', account_name = null, connected_at = null where id = 'owner'`;
    expect(await queuedMode(at("08:13"))).toMatchObject({ mode: "connect" });
  });

  /** A daily read, a day after a finished first pass, that listed the first of several result pages. */
  async function unfinishedDailyListing(mixed = false) {
    const reading = await dailyReading(mixed);
    const row = await taskRow(reading.task.id);
    await observe(reading.task.payload.candidateId as string, ["100000021"]);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      const fresh = await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx);
      expect(fresh.mode).toBe("daily_1d");
      await scan.recordLinkedinScanPage(row, { track: "fresh", plan_hash: fresh.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, next_cursor: "25", job_ids: ["100000021"], pending_detail_job_ids: ["100000021"], exhausted: false }, tx);
    });
    return reading;
  }

  /** Where the next reading's daily listing starts. */
  async function nextDailyListing(claim: Claim) {
    const row = await taskRow(claim.task.id);
    return db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      return (await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx)).lanes[0];
    });
  }

  it("goes on with a daily listing that a reading's allowance broke off", async () => {
    const reading = await unfinishedDailyListing();
    await finish(reading, at("10:20", 1), pace({ resultPages: 1, jobPages: 0, seconds: 600, stopReason: "time_allowance", left: { jobPages: 1, searches: 1 } }));
    const next = await plannedReading(at("10:00", 2)) as Claim;
    expect(await nextDailyListing(next)).toMatchObject({ next_page: 2, next_cursor: "25", exhausted: false });
  });

  it("starts the daily listing again from its first page after a check that only the reading's last report named", async () => {
    const reading = await unfinishedDailyListing();
    // No word of the check reached the app while the worker was reading: the scan run itself carries no stop.
    vi.setSystemTime(at("10:20", 1));
    await tasks.waitAgentTaskForUser(reading.task.id, grant(reading), { message: "LinkedIn asked for a check.", ...lastReport({ stopReason: "authentication_required", trouble: "challenge", finalCheck: "trouble" }) }, at("10:20", 1));
    expect(await sql`select stop_reason from linkedin_search_runs where task_id = ${reading.task.id} and stop_reason is not null`).toHaveLength(0);
    expect((await connection()).status).toBe("signed_out");
    // She signs in again; the rest after a check passes.
    await signInAgain(at("12:00", 1));
    expect((await connection()).rest_until).toEqual(at("12:00", 4));
    const next = await plannedReading(at("10:00", 5)) as Claim;
    expect(next.task.payload.sources).toEqual(["linkedin"]);
    // Every lane starts again and looks back over the days signed out, instead of resuming on page two.
    const lane = await nextDailyListing(next);
    expect(lane).toMatchObject({ next_page: 1, next_cursor: null, exhausted: false });
    expect(lane.lookback_seconds_at_start).toBeGreaterThan(4 * 86_400);
  });

  it.each(["challenge", "signed_out", "allowance"])("settles a retry of the same mixed task against the prior attempt (%s)", async (kind) => {
    const reading = await unfinishedDailyListing(true);
    const stopped = kind !== "allowance";
    const checkpoint = {
      ...lastReport(stopped ? { stopReason: "authentication_required", trouble: kind, finalCheck: "trouble" } : { stopReason: "time_allowance" }),
      ...(stopped ? { linkedin_collection: { attempt: 1, stage_finished: true }, public_search_remaining_budget: { remaining: {} } } : {}),
    };
    await tasks.updateAgentTaskProgress(reading.task.id, grant(reading), checkpoint, at("10:10", 1));
    await tasks.failAgentTask(reading.task.id, grant(reading), "Public stage failed.", { checkpoint, retryable: false, now: at("10:20", 1) });
    if (stopped) await signInAgain(at("12:00", 1));
    await tasks.retryAgentTask(reading.task.id, at("09:50", 5));
    const next = await claimAt(at("10:00", 5)) as Claim;
    expect(next.task).toMatchObject({ id: reading.task.id, attemptCount: 2, payload: { sources: ["linkedin", "public"], browserSpendUsd: 0.02 } });
    const lane = await nextDailyListing(next);
    expect(lane).toMatchObject({ next_page: stopped ? 1 : 2, next_cursor: stopped ? null : "25", exhausted: false });
    if (stopped) expect(lane.lookback_seconds_at_start).toBeGreaterThan(4 * 86_400);
    const row = await taskRow(next.task.id);
    const coverage = await db.getDb().transaction((tx) => scan.linkedinCoverageForTaskCompletion(row, tx));
    expect(coverage?.phase).toBe("daily_1d");
    const fresh = coverage?.fresh;
    expect([...(fresh?.pending_detail_job_ids ?? []), ...(fresh?.backlog_pending_detail_job_ids ?? [])]).toContain("100000021");
    expect(await sql`select attempt from linkedin_search_runs where task_id = ${reading.task.id} and track = 'fresh' order by attempt`).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  });

  // What the worker really sends. Each test below gives the app the calls of
  // one real worker run (tests/fixtures/linkedin-contract), through the code
  // its routes run for them, and checks what the app decides.

  /**
   * Gives the app one call the worker sent, as its route for that call does:
   * `progress`, `complete` and `fail` as in
   * src/app/api/worker/tasks/[id]/[operation]/route.ts, and
   * `record_linkedin_scan_stop` as the worker tool does, with the tool's own
   * input check. The run's made-up plan hash is replaced by this task's.
   */
  async function receive(claim: Claim, { call, arguments: body }: SentCall, now: Date) {
    vi.setSystemTime(now);
    const checkpoint = (body.checkpoint ?? {}) as Record<string, unknown>;
    if (call === "progress") return tasks.updateAgentTaskProgress(claim.task.id, grant(claim), { ...checkpoint, ...(body.message ? { message: body.message } : {}) }, now);
    if (call === "complete") return tasks.completeAgentTask(claim.task.id, grant(claim), body.result as Record<string, unknown>, now);
    if (call === "fail") {
      return body.waiting_for_user === true
        ? tasks.waitAgentTaskForUser(claim.task.id, grant(claim), { ...checkpoint, message: body.error as string }, now)
        : tasks.failAgentTask(claim.task.id, grant(claim), body.error as string, { retryable: body.retryable === true, checkpoint, now });
    }
    if (call === "record_linkedin_scan_stop") {
      const { task_id: _task, attempt, ...asSent } = body;
      void _task;
      expect(attempt).toBe(claim.task.attemptCount);
      // The arguments exactly as the worker sent them pass the tool's check.
      const input = contract.linkedinScanStopSchema.parse(asSent);
      const row = await taskRow(claim.task.id);
      return db.getDb().transaction(async (tx) => {
        const { policyHash } = await linkedinStore.linkedinPolicy(tx);
        // The worker asked for its scan state before it read: the first pass's, then the daily read's.
        const states = { backfill: await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx), fresh: await scan.getOrCreateLinkedinScanState(row, plan(policyHash, "fresh"), tx) };
        expect(states.fresh.mode).toBe("daily_1d");
        return scan.recordLinkedinScanStop(row, { ...input, plan_hash: states[input.track].plan_hash }, tx);
      });
    }
    throw new Error(`No route here for the worker's call ${call}`);
  }

  /** The app is given a run's calls a minute apart, from `from`. */
  async function receiveAll(claim: Claim, calls: SentCall[], from: Date) {
    for (const [index, call] of calls.entries()) await receive(claim, call, new Date(from.getTime() + index * 60_000));
  }

  /** One `finish_linkedin_signin` a real worker run sent, as the tool takes it: exactly its arguments, through the tool's own check. */
  function signinReport(name: string, index = 0) {
    const { call, arguments: body } = sent(name)[index];
    expect(call).toBe("finish_linkedin_signin");
    const { task_id: _task, attempt, ...asSent } = body;
    void _task;
    expect(attempt).toBe(1);
    return contract.linkedinSigninFinishSchema.strict().parse(asSent);
  }

  /**
   * The reading these runs were: a planned daily read of new roles, on the day
   * after a first pass that was read to its end. Claimed at 10:00 the next day.
   */
  async function dailyReading(mixed = false) {
    const first = await plannedReading(at("10:00")) as Claim;
    const row = await taskRow(first.task.id);
    await db.getDb().transaction(async (tx) => {
      const { policyHash } = await linkedinStore.linkedinPolicy(tx);
      const backfill = await scan.getOrCreateLinkedinScanState(row, plan(policyHash), tx);
      const done = await scan.recordLinkedinScanPage(row, { track: "backfill", plan_hash: backfill.plan_hash, lane_key: "lane-a", page: 1, page_complete: true, job_ids: [], pending_detail_job_ids: [], exhausted: true }, tx);
      expect(done.state).toMatchObject({ settled: true });
    });
    await finish(first, at("10:10"), pace({ resultPages: 1, jobPages: 0, seconds: 300 }));
    if (mixed) return searchNow(at("09:58", 1));
    const reading = await plannedReading(at("10:00", 1)) as Claim;
    expect(reading.task.payload.sources).toEqual(["linkedin"]);
    expect(allowance(reading)).toEqual(FULL);
    return reading;
  }

  const lastSession = async () => (await sessions()).at(-1)!;
  const readingTask = async (claim: Claim) => (await searches()).find((task) => task.id === claim.task.id)!;

  it("replays the worker's open tab and refuses a second reading that day", async () => {
    const reading = await dailyReading();
    await receiveAll(reading, sent("tab-open"), at("10:05", 1));
    expect(await lastSession()).toMatchObject({ browser_closed: false, record: { finalCheck: "unanswered" } });
    expect((await searchNow(at("15:00", 1))).task.payload.linkedinSkipped).toBe("daily_done");
  });

  it("replays the worker's refusal after a sign-out and keeps both rests", async () => {
    const reading = await dailyReading();
    await receiveAll(reading, sent("sign-out-then-refusal"), at("10:05", 1));
    expect(await lastSession()).toMatchObject({ stop_reason: "authentication_required", trouble: "signed_out", earlier_trouble: "refused" });
    expect(await connection()).toMatchObject({ status: "signed_out", rest_cause: "refused", rest_until: at("10:07", 3) });
    await signInAgain(at("11:00", 1));
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "refused", rest_until: at("10:07", 3) });
  });

  it("replays a failed public stage and never grants another browser on either retry", async () => {
    const reading = await unfinishedDailyListing(true);
    await receiveAll(reading, sent("public-stage-failed"), at("10:05", 1));
    for (const attempt of [2, 3]) {
      const next = await claimAt(at("10:00", attempt)) as Claim;
      expect(next.task).toMatchObject({ id: reading.task.id, attemptCount: attempt, payload: {
        requestedSources: ["linkedin", "public"], sources: ["public"], execution: { sources: ["public"] }, linkedinCompletedAttempt: 1,
      } });
      expect(next.task.payload.linkedinAccount).toBeUndefined();
      expect(allowance(next)).toBeUndefined();
      expect(await sessions()).toHaveLength(2); // first pass and the one daily read
      if (attempt === 2) await tasks.failAgentTask(next.task.id, grant(next), "Still unavailable.", { retryable: true, now: at("10:10", attempt) });
      else {
        const done = await tasks.completeAgentTask(next.task.id, grant(next), { status: "partial" }, at("10:10", attempt));
        expect(done.task.result).toMatchObject({ linkedin_coverage: { phase: "daily_1d" } });
      }
    }
  });

  it("takes a finished reading as the worker really reports it: its numbers, its cost and a browser confirmed closed", async () => {
    const reading = await dailyReading();
    const calls = sent("finished-reading");
    expect(calls.map(({ call }) => call)).toEqual(["progress", "complete"]);
    await receive(reading, calls[0], at("10:06", 1));
    // The last progress report carries no reading record, so the reading is still open.
    expect((await lastSession()).ended_at).toBeNull();
    await receive(reading, calls[1], at("10:07", 1));
    const session = await lastSession();
    expect(session).toMatchObject({
      task_id: reading.task.id, attempt: 1, stop_reason: "finished", trouble: null, result_pages: 1, job_pages: 1, seconds: 2,
      browser_closed: true, connection_country: "zz", traffic_mb: 2.5, cost_usd: 0.0234,
    });
    expect(session.ended_at).toEqual(at("10:07", 1));
    expect(session.record).toMatchObject({ finalCheck: "clear", browserOpened: true, browserClosed: true, connection: { mode: "managed", country: "zz", addressStable: true } });
    // The worker's keyed tag for the address is in what it sent and in nothing the app kept.
    const tag = ((calls[1].arguments.result as Record<string, Record<string, Record<string, unknown>>>).pace.connection.addressTag) as string;
    expect(tag).toMatch(/^[0-9a-f]{12}$/);
    const task = await readingTask(reading);
    expect(task.status).toBe("succeeded");
    expect(JSON.stringify([session.record, task.result, task.checkpoint])).not.toContain(tag);
    expect(JSON.stringify([session.record, task.result, task.checkpoint])).not.toContain("addressTag");
    expect((await connection())).toMatchObject({ status: "connected", rest_until: null });
    // The operator's line for it.
    const readings = await db.getDb().transaction((tx) => pacingStore.finishedLinkedinReadings(tx, [task.id]));
    expect(readings[task.id].map((item) => labels.linkedinReadingLine(item))).toEqual(["LinkedIn reading: 1 result page, 1 job page, under 1 min, 2.5 MB, $0.02."]);
    // Its browser is confirmed closed, so a sign-in may have the profile at once.
    const signin = await queueSignin(at("10:08", 1));
    expect((await signinWorker(at("10:09", 1)))?.task.id).toBe(signin.id);
  });

  it("takes a reading that ran into its deadline as one that left work for the next, not as trouble", async () => {
    const reading = await dailyReading();
    const calls = sent("deadline-reading");
    expect(calls.map(({ call }) => call)).toEqual(["record_linkedin_scan_stop", "progress", "complete"]);
    expect(calls[0].arguments).toMatchObject({ reason: "time_budget", track: "fresh" });
    await receiveAll(reading, calls, at("10:05", 1));
    const session = await lastSession();
    // A local browser: nothing at the provider, so the cost is known to be nothing.
    expect(session).toMatchObject({ stop_reason: "time_allowance", trouble: null, result_pages: 1, job_pages: 0, seconds: 60, left_job_pages: 1, browser_closed: true, connection_country: null, traffic_mb: 0, cost_usd: 0 });
    expect(session.record).toMatchObject({ finalCheck: "clear", connection: { mode: "local", country: null } });
    const task = await readingTask(reading);
    expect(task.status).toBe("succeeded");
    // What it left is read by the next reading: no follow-up task, no rest, still connected.
    expect(task.result.linkedin_continuation).toMatchObject({ resume: false, reason: "next_sitting" });
    expect(await searches()).toHaveLength(2);
    expect(await connection()).toMatchObject({ status: "connected", rest_until: null });
    // After the gap the day's second reading may read what was left: one page and a minute of the day are used.
    const later = await searchNow(at("14:00", 1));
    expect(later.task.payload.sources).toEqual(["linkedin", "public"]);
    expect(allowance(later)).toEqual(FULL);
  });

  it("starts the refusal rest at the worker's last question, once, when LinkedIn refused after the last page", async () => {
    const reading = await dailyReading();
    const calls = sent("refusal-after-last-page");
    expect(calls.map(({ call }) => call)).toEqual(["record_linkedin_scan_stop", "complete"]);
    expect(calls[0].arguments).toMatchObject({ reason: "source_backoff", trouble: "refused" });
    // The stop call arrives while the browser is still open: the rest starts there.
    await receive(reading, calls[0], at("10:06", 1));
    expect(await lastSession()).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", ended_at: null });
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "refused" });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    // The result that follows names the same refusal. It starts no second rest.
    await receive(reading, calls[1], at("10:09", 1));
    const session = await lastSession();
    expect(session).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", result_pages: 1, job_pages: 1, browser_closed: true });
    expect(session.record).toMatchObject({ finalCheck: "trouble", responses: { refused: 1 } });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    // A refusal asks nothing of the owner, and nothing is read during the rest.
    expect(await sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${reading.task.id}`).toHaveLength(0);
    const resting = await searchNow(at("09:00", 2));
    expect(resting.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "resting", linkedinSkippedDetail: { until: at("10:06", 3).toISOString(), cause: "refused" } });
  });

  it("signs the owner out from the worker's final call when none of its stop calls got through", async () => {
    const reading = await dailyReading();
    const calls = sent("challenge-final-checkpoint");
    // Every stop call failed, so this one call is all the app hears of the check.
    expect(calls.map(({ call }) => call)).toEqual(["fail"]);
    expect(calls[0].arguments).toMatchObject({ waiting_for_user: true, retryable: false });
    await receive(reading, calls[0], at("10:04", 1));
    const session = await lastSession();
    expect(session).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", result_pages: 1, job_pages: 0, browser_closed: true });
    expect(session.record).toMatchObject({ finalCheck: "trouble" });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:04", 1) });
    expect(await sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${reading.task.id}`).toHaveLength(1);
    // Never retried: the task waits for her, and nothing reads LinkedIn until she signs in again.
    expect(await readingTask(reading)).toMatchObject({ status: "waiting_for_user", attempt_count: 1 });
    expect(await tasks.runLinkedinReadTick(at("12:00", 1), () => 0.5)).toEqual({ state: "not_connected", created: false });
    const next = await searchNow(at("09:00", 2));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(next, at("09:05", 2), null);
    // Her sign-in then starts the rest for a check.
    await signInAgain(at("12:00", 2));
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "check" });
    expect((await connection()).rest_until).toEqual(at("12:00", 5));
  });

  it("keeps the profile and counts an unknown cost when the worker reports a hosted browser that did not confirm its stop", async () => {
    await earlier("2031-03-02", 14.5);
    const reading = await dailyReading();
    const calls = sent("uncertain-shutdown");
    expect(calls.map(({ call }) => call)).toEqual(["record_linkedin_scan_stop", "record_linkedin_scan_stop", "fail"]);
    await receiveAll(reading, calls, at("10:03", 1));
    const session = await lastSession();
    // The reading itself went well and its numbers are kept; the browser is not confirmed closed and has no figures.
    expect(session).toMatchObject({ stop_reason: "browser_unavailable", trouble: null, result_pages: 1, job_pages: 1, browser_closed: false, connection_country: "zz", traffic_mb: null, cost_usd: null });
    expect(session.ended_at).toEqual(at("10:05", 1));
    expect(session.record).toMatchObject({ finalCheck: "clear", browserOpened: true, browserClosed: false });
    expect(await readingTask(reading)).toMatchObject({ status: "waiting_for_user" });
    expect((await connection()).status).toBe("connected");
    // The browser may run for the reading's whole time (to 10:30) and six minutes more: nobody gets the profile before.
    const signin = await queueSignin(at("10:09", 1));
    expect(await signinWorker(at("10:10", 1))).toBeNull();
    expect(await signinWorker(at("10:35", 1))).toBeNull();
    expect((await signinWorker(at("10:37", 1)))?.task.id).toBe(signin.id);
    vi.setSystemTime(at("10:40", 1));
    await tasks.cancelAgentTask(signin.id, "Cancelled", at("10:40", 1));
    // And it counts as fifty cents of the month, which here reaches the ceiling.
    const next = await searchNow(at("09:00", 2));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "month_spent" });
  });

  it("credits a second attempt that was stopped before it read with nothing of the first attempt's reading", async () => {
    /** Attempt one of a search with other sources reads LinkedIn and fails later; attempt two is taken after the gap. */
    async function secondAttempt() {
      const mixed = await searchNow(at("08:00"));
      vi.setSystemTime(at("08:05"));
      await tasks.failAgentTask(mixed.task.id, grant(mixed), "The model stopped.", {
        retryable: true, now: at("08:05"),
        checkpoint: { linkedin_collection_result: { pace: pace({ resultPages: 1, jobPages: 0, seconds: 42, left: { jobPages: 3, searches: 1 } }), browser_usage: RECEIPT } },
      });
      const retried = await claimAt(at("11:10")) as Claim;
      expect(retried.task).toMatchObject({ id: mixed.task.id, attemptCount: 2 });
      expect(retried.task.payload.sources).toEqual(["linkedin", "public"]);
      // The worker is handed the earlier checkpoint without the first attempt's reading record.
      expect(JSON.stringify(retried.task.checkpoint)).not.toContain('"pace"');
      return retried;
    }

    // Stopped before it began: the worker sends what it was handed and no record of its own.
    let retried = await secondAttempt();
    let [call] = sent("shutdown-checkpoint-second-attempt");
    expect(call).toMatchObject({ call: "fail", arguments: { retryable: true, waiting_for_user: false } });
    expect(JSON.stringify(call.arguments)).not.toContain('"pace"');
    await receive(retried, call, at("11:12"));
    let rows = await sessions();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ attempt: 1, result_pages: 1, job_pages: 0, seconds: 42, cost_usd: 0.02 });
    // No word of what it did: it counts as its whole allowance and an unknown cost, and the day is over.
    expect(rows[1]).toMatchObject({ attempt: 2, stop_reason: "not_reported", result_pages: null, job_pages: null, seconds: null, cost_usd: null, browser_closed: null });
    await sql`delete from agent_tasks where kind = 'search'`;
    await sql`delete from requests where purpose = 'search_now'`;
    await sql`delete from linkedin_read_sessions`;

    // Stopped while it was preparing: the worker sends its own record of having read nothing and started no browser.
    retried = await secondAttempt();
    [call] = sent("shutdown-checkpoint-second-attempt-own-record");
    expect(call).toMatchObject({ call: "fail", arguments: { retryable: true, waiting_for_user: false } });
    await receive(retried, call, at("11:12"));
    rows = await sessions();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ attempt: 1, result_pages: 1, seconds: 42, cost_usd: 0.02 });
    // Its own zeros, not the first attempt's page and 42 seconds; no browser, so nothing held and nothing spent.
    expect(rows[1]).toMatchObject({ attempt: 2, stop_reason: "cancelled", trouble: null, result_pages: 0, job_pages: 0, seconds: 0, cost_usd: 0, traffic_mb: 0, browser_closed: true });
    expect(rows[1].record).toMatchObject({ finalCheck: "not_needed", browserOpened: false });
    const signin = await queueSignin(at("11:13"));
    expect((await signinWorker(at("11:14")))?.task.id).toBe(signin.id);
  });

  it("connects on the worker's own sign-in report, from a hosted browser and from a local one", async () => {
    const calls = sent("signin-connected");
    expect(calls.map(({ call }) => call)).toEqual(["finish_linkedin_signin", "finish_linkedin_signin"]);
    // Both confirmed their own browser gone; only the hosted one has a profile at the provider to sweep.
    expect(calls.map(({ arguments: body }) => [body.connection, body.browser_closed, body.swept])).toEqual([["zz", true, true], ["local", true, false]]);
    const connections: string[] = [];
    for (const [index, { arguments: body }] of calls.entries()) {
      // A connection that was signed out, so only this report can connect it.
      await sql`update linkedin_connection set status = 'signed_out', account_name = null, signin_connection = null where id = 'owner'`;
      const task = await openSignin(at("09:00", index));
      const { task_id: _task, attempt, ...asSent } = body;
      void _task;
      expect(attempt).toBe(1);
      // The arguments exactly as the worker sent them pass the tool's check.
      const input = contract.linkedinSigninFinishSchema.strict().parse(asSent);
      expect(await db.getDb().transaction((tx) => connectionStore.finishLinkedinSignin(task, input, tx))).toEqual({ status: "connected" });
      await sql`update agent_tasks set status = 'succeeded', lease_expires_at = null where id = ${task.id}`;
      const row = await connection();
      expect(row).toMatchObject({ status: "connected", account_name: body.account_name, signin_browser_until: null });
      connections.push(row.signin_connection);
      // And it is read: a Search now is given LinkedIn, at the half size that follows any sign-in.
      const next = await searchNow(at("09:30", index));
      expect(next.task.payload.sources).toEqual(["linkedin", "public"]);
      expect(allowance(next)).toEqual({ maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 });
      await finish(next, at("09:40", index), pace({ resultPages: 1, jobPages: 1, seconds: 300 }));
    }
    expect(connections).toEqual(["zz", "local"]);
  });

  it("takes a refusal and then a check as the worker really tells them: signed out, and the refusal's rest started once", async () => {
    const reading = await dailyReading();
    const calls = sent("refusal-then-check");
    expect(calls.map(({ call }) => call)).toEqual(["record_linkedin_scan_stop", "record_linkedin_scan_stop", "record_linkedin_scan_stop", "complete"]);
    expect(calls.slice(0, 3).map(({ arguments: body }) => [body.track, body.reason, body.trouble])).toEqual([
      ["fresh", "source_backoff", "refused"], ["fresh", "authentication_required", "challenge"], ["backfill", "authentication_required", "challenge"],
    ]);
    // The refusal is told first: its rest starts there, and she is still connected.
    await receive(reading, calls[0], at("10:06", 1));
    expect(await lastSession()).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", earlier_trouble: null, ended_at: null });
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "refused" });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    // The check that came after it is worse: it is how the reading ended, and it signs her out at once.
    await receive(reading, calls[1], at("10:07", 1));
    expect(await lastSession()).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused", ended_at: null });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:07", 1) });
    // The same check told for the other track, and the result that names both, change nothing.
    await receive(reading, calls[2], at("10:08", 1));
    await receive(reading, calls[3], at("10:09", 1));
    const session = await lastSession();
    expect(session).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused", result_pages: 1, job_pages: 0, browser_closed: true });
    expect(session.ended_at).toEqual(at("10:09", 1));
    expect(session.record).toMatchObject({ stopReason: "authentication_required", trouble: "challenge", earlierTrouble: "refused", finalCheck: "trouble", responses: { refused: 1 } });
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:07", 1), rest_cause: "refused" });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    expect(await sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${reading.task.id}`).toHaveLength(1);
    // Nothing reads LinkedIn until she signs in again; her sign-in then starts the longer rest, for the check.
    expect(await tasks.runLinkedinReadTick(at("12:00", 1), () => 0.5)).toEqual({ state: "not_connected", created: false });
    const next = await searchNow(at("09:00", 2));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
    await finish(next, at("09:05", 2), null);
    await signInAgain(at("12:00", 2));
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "check" });
    expect((await connection()).rest_until).toEqual(at("12:00", 5));
  });

  it("signs the owner out and starts the refusal's rest from the worker's last call alone, when it met a refusal and then a check", async () => {
    const reading = await dailyReading();
    const calls = sent("refusal-then-check-final-only");
    // None of its stop calls got through: this one call is all the app hears.
    expect(calls.map(({ call }) => call)).toEqual(["fail"]);
    expect(calls[0].arguments).toMatchObject({ waiting_for_user: true, retryable: false });
    await receive(reading, calls[0], at("10:04", 1));
    const session = await lastSession();
    expect(session).toMatchObject({ stop_reason: "authentication_required", trouble: "challenge", earlier_trouble: "refused", result_pages: 1, job_pages: 0, browser_closed: true });
    expect(session.record).toMatchObject({ earlierTrouble: "refused", finalCheck: "trouble" });
    // Both consequences: she is signed out and told, and the refusal's two days start now.
    expect(await connection()).toMatchObject({ status: "signed_out", signed_out_at: at("10:04", 1), rest_cause: "refused" });
    expect((await connection()).rest_until).toEqual(at("10:04", 3));
    expect(await sql`select 1 from events_outbox where type = 'linkedin_signed_out' and payload->>'task_id' = ${reading.task.id}`).toHaveLength(1);
    expect(await readingTask(reading)).toMatchObject({ status: "waiting_for_user", attempt_count: 1 });
    const next = await searchNow(at("09:00", 2));
    expect(next.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "signed_out" });
  });

  it("starts the refusal rest once when LinkedIn refused while the reader's tab was closing", async () => {
    const reading = await dailyReading();
    const calls = sent("trouble-while-closing");
    expect(calls.map(({ call }) => call)).toEqual(["record_linkedin_scan_stop", "complete"]);
    expect(calls[0].arguments).toMatchObject({ track: "fresh", reason: "source_backoff", trouble: "refused" });
    await receive(reading, calls[0], at("10:06", 1));
    expect(await connection()).toMatchObject({ status: "connected", rest_cause: "refused" });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    await receive(reading, calls[1], at("10:09", 1));
    const session = await lastSession();
    // The reading had read its pages before; the refusal still decides how it ended.
    expect(session).toMatchObject({ stop_reason: "source_backoff", trouble: "refused", earlier_trouble: null, result_pages: 1, job_pages: 1, browser_closed: true });
    expect(session.record).toMatchObject({ finalCheck: "trouble", earlierTrouble: null, responses: { refused: 1 } });
    expect((await connection()).rest_until).toEqual(at("10:06", 3));
    expect((await connection()).status).toBe("connected");
    const resting = await searchNow(at("09:00", 2));
    expect(resting.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "resting" });
  });

  it("reads nothing more that day after a reading whose reader had gone before the worker's last question", async () => {
    const reading = await dailyReading();
    const calls = sent("reader-gone");
    expect(calls.map(({ call }) => call)).toEqual(["complete"]);
    await receive(reading, calls[0], at("10:07", 1));
    const session = await lastSession();
    // It reports its pages and no trouble, and cannot say what the reader last saw or that its tab closed.
    expect(session).toMatchObject({ stop_reason: "finished", trouble: null, earlier_trouble: null, result_pages: 1, job_pages: 1, browser_closed: false });
    expect(session.record).toMatchObject({ finalCheck: "reader_gone", browserOpened: true, browserClosed: false });
    expect(await connection()).toMatchObject({ status: "connected", rest_until: null });
    // The browser may still be open: nobody gets the profile before the reading's time and six minutes more (10:36).
    const signin = await queueSignin(at("10:09", 1));
    expect(await signinWorker(at("10:35", 1))).toBeNull();
    expect((await signinWorker(at("10:37", 1)))?.task.id).toBe(signin.id);
    vi.setSystemTime(at("10:40", 1));
    await tasks.cancelAgentTask(signin.id, "Cancelled", at("10:40", 1));
    // Hours later and past the gap, with most of the day's allowance unused: still nothing more today.
    const later = await searchNow(at("15:30", 1));
    expect(later.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    await finish(later, at("15:35", 1), null);
    // The next day is read as usual.
    const next = await plannedReading(at("10:00", 2)) as Claim;
    expect(next.task.payload.sources).toEqual(["linkedin"]);
  });

  it("reads nothing more that day after a reading whose connection was not the required one at its end", async () => {
    const reading = await dailyReading();
    const calls = sent("connection-not-held");
    expect(calls.map(({ call }) => call)).toEqual(["complete"]);
    await receive(reading, calls[0], at("10:07", 1));
    const session = await lastSession();
    expect(session).toMatchObject({ stop_reason: "finished", trouble: null, result_pages: 1, job_pages: 1, browser_closed: true, connection_country: "zz" });
    // The reader answered its last question; it is the provider's last report of the connection that does not fit.
    expect(session.record).toMatchObject({ finalCheck: "clear", connection: { mode: "managed", country: "zz", addressStable: false, held: false } });
    expect(await connection()).toMatchObject({ status: "connected", rest_until: null });
    const later = await searchNow(at("15:30", 1));
    expect(later.task.payload).toMatchObject({ sources: ["public"], linkedinSkipped: "daily_done" });
    await finish(later, at("15:35", 1), null);
    const next = await plannedReading(at("10:00", 2)) as Claim;
    expect(next.task.payload.sources).toEqual(["linkedin"]);
  });

  it("connects again after a check on the worker's report of a sign-in in a session that was asked to start signed out", async () => {
    // A worker asked for work a moment ago, so the assistant counts as online.
    await claimAt(at("08:00"));
    const reading = await searchNow(at("08:02"));
    await meetCheck(reading, at("08:10"));
    expect((await connection()).status).toBe("signed_out");
    // She presses Sign in again: the session is asked to start signed out, whatever the browser still holds.
    vi.setSystemTime(at("08:20"));
    const started = await signin.startLinkedinSignin(at("08:20"));
    const claimed = await signinWorker(at("08:21"));
    expect(claimed?.task.id).toBe(started.taskId);
    expect(claimed?.task.payload).toMatchObject({ mode: "fresh", windowSeconds: 1_800, requestExpiresAt: at("08:50").toISOString() });
    // The worker opened its window, saw her sign in, stopped its browser and swept the profile.
    await sql`update linkedin_connection set signin_ready_at = ${at("08:22")}, signin_expires_at = ${at("08:52")} where id = 'owner'`;
    const report = signinReport("signin-fresh-connected");
    expect(report).toMatchObject({ outcome: "connected", connection: "zz", browser_closed: true, swept: true });
    vi.setSystemTime(at("08:30"));
    expect(await db.getDb().transaction(async (tx) => connectionStore.finishLinkedinSignin(await taskRow(started.taskId), report, tx))).toEqual({ status: "connected" });
    const row = await connection();
    expect(row).toMatchObject({
      status: "connected", account_name: report.account_name, signin_connection: "zz", signed_out_at: null, rest_cause: "check",
      signin_cleanup_until: null, signin_browser_until: null, signin_earlier_browser_until: null,
    });
    // The rest after a check starts at her sign-in.
    expect(row.rest_until).toEqual(at("08:30", 3));
  });
});
