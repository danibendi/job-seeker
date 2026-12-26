/**
 * A task completion that waits on another transaction's row lock until its lease runs out,
 * against a real PostgreSQL database with the interleavings forced. Runs only with an
 * explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/task-completion-lease.test.ts
 *
 * The database must be migrated. The test adds Watchlist sites, requests and tasks of its own,
 * with the fixed identifiers below (fictional names, .example addresses), removes them before and
 * after it runs, and changes no settings. Never point it at real data.
 */
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Tasks = typeof import("../src/lib/agent-tasks");
type Contract = typeof import("../src/lib/agent-task-contract");

/** Fixed fixtures, one task (and its request or site) per case. */
const CASES = {
  siteExpired: { task: "1ea5e000-0000-4000-8000-000000000a01", site: "https://careers-a.northwind-lease.example/" },
  siteLive: { task: "1ea5e000-0000-4000-8000-000000000a02", site: "https://careers-b.northwind-lease.example/" },
  requestExpired: { task: "1ea5e000-0000-4000-8000-000000000b01", request: "1ea5e000-0000-4000-8000-000000000c01" },
  requestLive: { task: "1ea5e000-0000-4000-8000-000000000b02", request: "1ea5e000-0000-4000-8000-000000000c02" },
  tailorExpired: { task: "1ea5e000-0000-4000-8000-000000000d01", request: "1ea5e000-0000-4000-8000-000000000e01" },
  tailorLive: { task: "1ea5e000-0000-4000-8000-000000000d02", request: "1ea5e000-0000-4000-8000-000000000e02" },
  renewalExpired: { task: "1ea5e000-0000-4000-8000-000000000f01", request: "1ea5e000-0000-4000-8000-000000000f11" },
  renewalLive: { task: "1ea5e000-0000-4000-8000-000000000f02", request: "1ea5e000-0000-4000-8000-000000000f12" },
  renewalPlain: { task: "1ea5e000-0000-4000-8000-000000000f03" },
} as const;
const TASK_IDS = Object.values(CASES).map((entry) => entry.task);
const REQUEST_IDS = Object.values(CASES).flatMap((entry) => "request" in entry ? [entry.request] : []);
const SITE_URLS = Object.values(CASES).flatMap((entry) => "site" in entry ? [entry.site] : []);

describe.skipIf(!enabled)("Task completion leases on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let tasks: Tasks;
  let contract: Contract;
  let savedUrl: string | undefined;

  async function removeFixtures() {
    await sql`delete from watchlist_items where url = any(${SITE_URLS})`;
    await sql`delete from activity_log where payload->>'task_id' = any(${TASK_IDS})`;
    await sql`delete from events_outbox where payload->>'task_id' = any(${TASK_IDS})`;
    await sql`delete from push_messages where request_id = any(${REQUEST_IDS}::uuid[])`;
    await sql`delete from agent_tasks where id = any(${TASK_IDS}::uuid[])`;
    await sql`delete from requests where id = any(${REQUEST_IDS}::uuid[])`;
  }

  beforeAll(async () => {
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    sql = postgres(url!, { max: 2 });
    tasks = await import("../src/lib/agent-tasks");
    contract = await import("../src/lib/agent-task-contract");
    await removeFixtures();
  });

  afterAll(async () => {
    if (sql) {
      await removeFixtures();
      await sql.end();
    }
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function insertSite(label: string, siteUrl: string) {
    const [row] = await sql`insert into watchlist_items (label, url, kind, cadence) values (${label}, ${siteUrl}, 'company', 'daily') returning id`;
    return row.id as string;
  }

  async function insertRequest(id: string, purpose: string) {
    await sql`insert into requests (id, text, status, purpose) values (${id}, 'Synthetic request for a lease test.', 'in_progress', ${purpose})`;
  }

  /** A claimed, running task with a lease of the given length. */
  async function runningTask(id: string, kind: "search" | "cv_tailor", leaseMs: number, options: { payload?: postgres.JSONValue; requestId?: string } = {}) {
    const token = `lease-test-token-${id}`;
    await sql`insert into agent_tasks (id, kind, executor, status, dedupe_key, payload, request_id, attempt_count, claimed_by, claim_token_hash, lease_expires_at, started_at)
      values (${id}, ${kind}, 'codex', 'running', ${`lease-test:${id}`}, ${sql.json(options.payload ?? {})}, ${options.requestId ?? null}, 1, 'synthetic-worker',
        ${contract.sha256OpaqueToken(token)}, clock_timestamp() + ${leaseMs} * interval '1 millisecond', now() - interval '1 minute')`;
    return { taskId: id, grant: { workerId: "synthetic-worker", claimToken: token } };
  }

  /**
   * Starts a write while another transaction holds a row it needs, and releases
   * that row only when asked. `blocked` proves the write passed its claim check
   * and was waiting on the held row, not refused at the door.
   */
  async function behindRowLock(lockRow: (tx: postgres.TransactionSql) => Promise<unknown>, submit: () => Promise<unknown>, releaseWhen: () => Promise<void>) {
    let blocked = false;
    let pending!: Promise<PromiseSettledResult<unknown>>;
    await sql.begin(async (tx) => {
      const [{ pid }] = await tx`select pg_backend_pid() as pid`;
      await lockRow(tx);
      pending = submit().then((value) => ({ status: "fulfilled" as const, value }), (reason) => ({ status: "rejected" as const, reason }));
      for (let tries = 0; !blocked && tries < 400; tries += 1) {
        const [{ count }] = await sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and ${pid}::int = any(pg_blocking_pids(pid))`;
        blocked = count > 0;
        if (!blocked) await sleep(25);
      }
      await releaseWhen();
    });
    return { blocked, result: await pending };
  }

  async function untilLeaseExpired(taskId: string) {
    for (let tries = 0; tries < 400; tries += 1) {
      const [{ live }] = await sql`select lease_expires_at > clock_timestamp() as live from agent_tasks where id = ${taskId}`;
      if (!live) return;
      await sleep(50);
    }
    throw new Error("the lease did not expire");
  }

  const refused = { status: "rejected", reason: expect.objectContaining({ message: "Task claim is invalid or expired" }) };

  async function eventsFor(taskId: string) {
    const logged = await sql`select type from activity_log where payload->>'task_id' = ${taskId}`;
    const queued = await sql`select type from events_outbox where payload->>'task_id' = ${taskId}`;
    return [...logged, ...queued].map((row) => row.type as string);
  }

  it("a search does not complete when its lease ran out while it waited on a Watchlist site", async () => {
    for (const expires of [true, false]) {
      const fixture = expires ? CASES.siteExpired : CASES.siteLive;
      const site = await insertSite(`Northwind ${expires ? "expired" : "live"}`, fixture.site);
      const payload = { sources: ["watchlist"], watchlist: { schemaVersion: 1, frozenAt: "2026-12-01T08:00:00.000Z", dueSiteIds: [site] } };
      const task = await runningTask(fixture.task, "search", expires ? 2_000 : 600_000, { payload });
      const { blocked, result } = await behindRowLock(
        // Removing or editing a site holds its row like this until the owner's change commits.
        (tx) => tx`select id from watchlist_items where id = ${site} for update`,
        () => tasks.completeAgentTask(task.taskId, task.grant, { summary: "Synthetic search finished." }),
        () => expires ? untilLeaseExpired(task.taskId) : Promise.resolve(),
      );
      expect(blocked, `expires=${expires}`).toBe(true);
      const [row] = await sql`select status, result from agent_tasks where id = ${task.taskId}`;
      const checks = await sql`select outcome from watchlist_checks where task_id = ${task.taskId}`;
      if (expires) {
        expect(result).toEqual(refused);
        // Nothing was committed: the task is left for lease recovery and its site has no check from it.
        expect(row.status).toBe("running");
        expect(checks).toHaveLength(0);
      } else {
        // The wait alone refuses nothing: with a live lease the same completion succeeds.
        expect(result).toMatchObject({ status: "fulfilled", value: { replayed: false } });
        expect(row.status).toBe("succeeded");
        expect(row.result.watchlist_coverage).toMatchObject({ due: 1, not_checked: 1 });
        expect(checks.map((check) => check.outcome)).toEqual(["not_checked"]);
      }
    }
  }, 30_000);

  it("a search does not complete when its lease ran out while it waited on its request, after the task was written", async () => {
    for (const expires of [true, false]) {
      const fixture = expires ? CASES.requestExpired : CASES.requestLive;
      await insertRequest(fixture.request, "search");
      const task = await runningTask(fixture.task, "search", expires ? 2_000 : 600_000, { payload: { sources: [] }, requestId: fixture.request });
      const { blocked, result } = await behindRowLock(
        // Dismissing or editing the request holds its row like this until the owner's change commits.
        (tx) => tx`select id from requests where id = ${fixture.request} for update`,
        () => tasks.completeAgentTask(task.taskId, task.grant, { summary: "Synthetic search finished." }),
        () => expires ? untilLeaseExpired(task.taskId) : Promise.resolve(),
      );
      expect(blocked, `expires=${expires}`).toBe(true);
      const [row] = await sql`select status, result from agent_tasks where id = ${task.taskId}`;
      const [request] = await sql`select status, response_md, answered_at from requests where id = ${fixture.request}`;
      if (expires) {
        expect(result).toEqual(refused);
        // The task update that ran before the wait was rolled back with everything after it.
        expect(row).toEqual({ status: "running", result: null });
        expect(request).toEqual({ status: "in_progress", response_md: null, answered_at: null });
        expect(await eventsFor(task.taskId)).toEqual([]);
      } else {
        expect(result).toMatchObject({ status: "fulfilled", value: { replayed: false } });
        expect(row.status).toBe("succeeded");
        expect(request.status).toBe("answered");
        expect(await eventsFor(task.taskId)).toEqual(["agent_task_succeeded", "agent_task_succeeded"]);
      }
    }
  }, 30_000);

  it("a renewal that waits behind a completion refused for its lease does not revive that lease", async () => {
    const waiting = async (writers: number) => {
      for (let tries = 0; tries < 60; tries += 1) {
        const [{ count }] = await sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`;
        if (count >= writers) return true;
        await sleep(25);
      }
      return false;
    };
    for (const expires of [true, false]) {
      const fixture = expires ? CASES.renewalExpired : CASES.renewalLive;
      await insertRequest(fixture.request, "search");
      const task = await runningTask(fixture.task, "search", expires ? 4_000 : 600_000, { payload: { sources: [] }, requestId: fixture.request });
      const [{ lease_expires_at: lease }] = await sql`select lease_expires_at from agent_tasks where id = ${task.taskId}`;
      let renewal!: Promise<PromiseSettledResult<unknown>[]>;
      let renewalWaited = false;
      const { blocked, result } = await behindRowLock(
        (tx) => tx`select id from requests where id = ${fixture.request} for update`,
        () => tasks.completeAgentTask(task.taskId, task.grant, { summary: "Synthetic search finished." }),
        async () => {
          // The completion holds the task's row while it waits for the request; the renewal waits for the task's row.
          renewal = Promise.allSettled([tasks.renewAgentTaskLease(task.taskId, task.grant, 120)]);
          renewalWaited = await waiting(2);
          if (expires) await untilLeaseExpired(task.taskId);
        },
      );
      expect([blocked, renewalWaited], `expires=${expires}`).toEqual([true, true]);
      expect((await renewal)[0]).toEqual(refused);
      const [row] = await sql`select status, lease_expires_at from agent_tasks where id = ${task.taskId}`;
      // Either way the lease is the one the task had: ended by time, or by the completion.
      expect(row).toEqual({ status: expires ? "running" : "succeeded", lease_expires_at: lease });
      if (expires) expect(result).toEqual(refused);
      else expect(result).toMatchObject({ status: "fulfilled" });
    }
    // With nothing in the way, a live lease is extended.
    const task = await runningTask(CASES.renewalPlain.task, "search", 60_000);
    await tasks.renewAgentTaskLease(task.taskId, task.grant, 600);
    const [{ seconds }] = await sql`select extract(epoch from lease_expires_at - clock_timestamp())::int as seconds from agent_tasks where id = ${task.taskId}`;
    expect(seconds).toBeGreaterThan(500);
  }, 30_000);

  it("a CV tailoring that saved nothing records no failed attempt when its lease ran out while it waited on its request", async () => {
    for (const expires of [true, false]) {
      const fixture = expires ? CASES.tailorExpired : CASES.tailorLive;
      await insertRequest(fixture.request, "cv_tailor");
      const task = await runningTask(fixture.task, "cv_tailor", expires ? 2_000 : 600_000, { requestId: fixture.request });
      const { blocked, result } = await behindRowLock(
        (tx) => tx`select id from requests where id = ${fixture.request} for update`,
        () => tasks.completeAgentTask(task.taskId, task.grant, { summary: "Synthetic tailoring finished." }),
        () => expires ? untilLeaseExpired(task.taskId) : Promise.resolve(),
      );
      expect(blocked, `expires=${expires}`).toBe(true);
      const [row] = await sql`select status, last_error from agent_tasks where id = ${task.taskId}`;
      const [request] = await sql`select status from requests where id = ${fixture.request}`;
      if (expires) {
        expect(result).toEqual(refused);
        expect(row).toEqual({ status: "running", last_error: null });
        expect(request.status).toBe("in_progress");
        expect(await eventsFor(task.taskId)).toEqual([]);
      } else {
        // With a live lease the run is recorded as a failed attempt and queued again.
        expect(result).toMatchObject({ status: "fulfilled", value: { replayed: false, task: { status: "queued" } } });
        expect(row).toEqual({ status: "queued", last_error: "The assistant finished without saving CV changes." });
        expect(request.status).toBe("open");
        expect(await eventsFor(task.taskId)).toEqual(["agent_task_retry_queued", "agent_task_retry_queued"]);
      }
    }
  }, 30_000);
});
