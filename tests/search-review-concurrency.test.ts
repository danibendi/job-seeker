/**
 * Search-review Apply, Undo, settings saves and the assistant's task tools
 * against a real PostgreSQL database, with the interleavings forced
 * deterministically. Runs only with an explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/search-review-concurrency.test.ts
 *
 * The database must be migrated. The test rewrites the owner's search settings,
 * search_reviews rows and search_review tasks, so never point it at real data.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Writer = typeof import("../src/lib/settings-writer");
type Store = typeof import("../src/lib/search-review-store");
type Capabilities = typeof import("../src/lib/task-capabilities");
type Db = typeof import("../src/db");

describe.skipIf(!enabled)("search review on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let writer: Writer;
  let store: Store;
  let capabilities: Capabilities;
  let db: Db;

  const baseSettings = {
    target_roles: ["Design Program Manager"],
    work_modes: ["hybrid"],
    locations: [{ city: "London", country: "GB", radiusKm: 55 }],
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    sql = postgres(url!, { max: 2 });
    db = await import("../src/db");
    writer = await import("../src/lib/settings-writer");
    store = await import("../src/lib/search-review-store");
    capabilities = await import("../src/lib/task-capabilities");
  });

  afterAll(async () => { await sql?.end(); });

  afterEach(() => { vi.restoreAllMocks(); });

  beforeEach(async () => {
    await sql`delete from agent_tasks where kind = 'search_review'`;
    await sql`delete from search_reviews`;
    await sql`insert into search_settings (id) values ('owner') on conflict do nothing`;
    await sql`update search_settings set target_roles = ${baseSettings.target_roles}, work_modes = ${baseSettings.work_modes},
      locations = ${sql.json(baseSettings.locations)}, minimum_fit_score = 60, languages = '{}', excluded_companies = '{}', excluded_keywords = '{}',
      notes_md = null, remote = ${sql.json({ enabled: false, countries: [], searchLocations: [], includeWorldwide: false, includeUnspecified: false })}
      where id = 'owner'`;
  });

  async function currentReviewable() {
    const { settingsFromRow } = await import("../src/lib/data");
    const { searchSettings } = await import("../src/db/schema");
    const [row] = await db.getDb().select().from(searchSettings).limit(1);
    return settingsFromRow(row);
  }

  /** An open proposal adding on-site work, drafted from the current settings. */
  async function insertWhereProposal() {
    const basis = store.reviewableHash(await currentReviewable());
    const changes = [{ id: "c1", field: "workModes", current: ["hybrid"], proposed: ["onsite", "hybrid"], reason: "Synthetic." }];
    const [row] = await sql`insert into search_reviews (status, changes, based_on_hash) values ('proposal', ${sql.json(changes)}, ${basis}) returning id`;
    return row.id as string;
  }

  /** An earlier review whose Undo is still available. */
  async function insertAppliedReview() {
    const settings = await currentReviewable();
    const { reviewableSettings } = await import("../src/lib/search-review");
    const [row] = await sql`insert into search_reviews (status, applied_hash, previous_settings, applied_change_ids, applied_at)
      values ('applied', ${store.reviewableHash(settings)}, ${sql.json(reviewableSettings(settings) as never)}, ${sql.json(["c1"])}, now()) returning id`;
    return row.id as string;
  }

  const unchangedSearchSave = () => db.getDb().transaction((tx) => writer.persistSettings(tx, { targetRoles: [...baseSettings.target_roles] }, undefined, "Synthetic unchanged Search save."));
  const apply = (id: string) => db.getDb().transaction((tx) => writer.applySearchReviewInTransaction(tx, id, ["c1"]));
  const undo = (id: string) => db.getDb().transaction((tx) => writer.undoSearchReviewInTransaction(tx, id));

  async function waitingForSettingsLock() {
    const [{ count }] = await sql`select count(*)::int as count from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`;
    return count as number;
  }

  /** Holds the shared writer lock, queues the operations in the given order, then releases it. */
  async function inOrder<T>(operations: Array<() => Promise<T>>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('compass:settings-write'))`;
      held();
      await released;
    });
    await holding;
    const running: Array<Promise<T>> = [];
    try {
      for (const [index, operation] of operations.entries()) {
        running.push(operation());
        for (let tries = 0; await waitingForSettingsLock() < index + 1; tries += 1) {
          if (tries > 200) throw new Error("operation did not queue on the settings writer lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    } finally {
      // Always release, so a queueing failure reports its error instead of hanging.
      release();
      await holder;
    }
    return Promise.allSettled(running);
  }

  async function appliedHash(id: string) {
    const [row] = await sql`select status, applied_hash from search_reviews where id = ${id}`;
    return row as { status: string; applied_hash: string | null };
  }

  it("a Search save queued behind a Where-only Apply still ends that review's Undo", async () => {
    const id = await insertWhereProposal();
    const results = await inOrder<unknown>([() => apply(id), unchangedSearchSave]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await appliedHash(id)).toEqual({ status: "applied", applied_hash: null });
  });

  it("an Apply queued behind a Search save keeps its own Undo", async () => {
    const id = await insertWhereProposal();
    const results = await inOrder<unknown>([unchangedSearchSave, () => apply(id)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const state = await appliedHash(id);
    expect(state.status).toBe("applied");
    expect(state.applied_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("Apply and a Search save with an older applied review finish in either order without deadlock", async () => {
    for (const order of ["apply-first", "save-first"] as const) {
      await sql`delete from search_reviews`;
      const older = await insertAppliedReview();
      const id = await insertWhereProposal();
      const operations = order === "apply-first" ? [() => apply(id), unchangedSearchSave] : [unchangedSearchSave, () => apply(id)];
      const results = await inOrder<unknown>(operations);
      expect(results.map((result) => result.status), order).toEqual(["fulfilled", "fulfilled"]);
      expect((await appliedHash(older)).applied_hash, order).toBeNull();
    }
  });

  it("a Schedule save or an Operator limit save and an Apply finish in either order without deadlock", async () => {
    const scheduleSave = () => db.getDb().transaction((tx) => writer.saveScheduleInTransaction(tx, { enabled: true, frequency: "daily", time: "08:30", days: [], tailorCvSuggestions: false }));
    let limit = 20;
    const limitSave = () => db.getDb().transaction((tx) => writer.saveMaxJobsInTransaction(tx, limit += 1));
    for (const save of [scheduleSave, limitSave]) {
      for (const order of ["apply-first", "save-first"] as const) {
        await sql`delete from search_reviews`;
        await sql`update search_settings set work_modes = ${baseSettings.work_modes} where id = 'owner'`;
        const id = await insertWhereProposal();
        const results = await inOrder<unknown>(order === "apply-first" ? [() => apply(id), save] : [save, () => apply(id)]);
        expect(results.map((result) => result.status), order).toEqual(["fulfilled", "fulfilled"]);
        expect((await appliedHash(id)).status, order).toBe("applied");
      }
    }
  });

  it("Schedule and General saves keep a review's Undo", async () => {
    const id = await insertWhereProposal();
    await apply(id);
    await db.getDb().transaction((tx) => writer.persistSettings(tx, { schedule: { enabled: true, frequency: "daily", time: "08:30", days: [], maxJobs: 10 }, tailorCvSuggestions: false }, undefined, "Synthetic Schedule save."));
    await db.getDb().transaction((tx) => writer.persistSettings(tx, { followUpDays: 21 }, { applicationsTarget: 3, conversationsTarget: 2 }, "Synthetic General save."));
    const state = await appliedHash(id);
    expect(state.status).toBe("applied");
    expect(state.applied_hash).toMatch(/^[a-f0-9]{64}$/);
    await undo(id);
    expect((await appliedHash(id)).status).toBe("undone");
    const [row] = await sql`select work_modes from search_settings where id = 'owner'`;
    expect(row.work_modes).toEqual(["hybrid"]);
  });

  it("Undo queued behind a Search save is refused; Undo first restores the earlier values", async () => {
    const first = await insertWhereProposal();
    await apply(first);
    const refused = await inOrder<unknown>([unchangedSearchSave, () => undo(first)]);
    expect(refused[0].status).toBe("fulfilled");
    expect(refused[1].status).toBe("rejected");

    await sql`delete from search_reviews`;
    await sql`update search_settings set work_modes = ${baseSettings.work_modes} where id = 'owner'`;
    const second = await insertWhereProposal();
    await apply(second);
    const restored = await inOrder<unknown>([() => undo(second), unchangedSearchSave]);
    expect(restored.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await sql`select work_modes from search_settings where id = 'owner'`;
    expect(row.work_modes).toEqual(["hybrid"]);
    expect((await appliedHash(second)).status).toBe("undone");
  });

  // -------------------------------------------------------------------------
  // The assistant's task tools: a submission that waits on a row lock.

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const questions = [1, 2, 3].map((n) => ({ id: `q${n}`, text: `Synthetic review question ${n}?`, choice: "one", options: ["First option", "Second option"] }));

  /** A claimed, running task for one phase of a review, with a lease of the given length. */
  async function runningReviewTask(reviewId: string, phase: "questions" | "proposal", leaseMs: number) {
    const { sha256OpaqueToken } = await import("../src/lib/agent-task-contract");
    const token = `${randomUUID()}${randomUUID()}`;
    const [row] = await sql`insert into agent_tasks (kind, executor, status, dedupe_key, payload, attempt_count, claimed_by, claim_token_hash, lease_expires_at, started_at)
      values ('search_review', 'codex', 'running', ${`search-review:${reviewId}:${phase}`}, ${sql.json({ reviewId, phase })}, 1, 'synthetic-worker',
        ${sha256OpaqueToken(token)}, clock_timestamp() + ${leaseMs} * interval '1 millisecond', now()) returning id`;
    return { taskId: row.id as string, identity: { task_id: row.id as string, attempt: 1 }, principal: { token } };
  }

  /**
   * Starts a task tool while another transaction holds a row it needs, and
   * releases that row only when asked. `blocked` proves the tool passed its
   * claim check and was waiting on the held row, not refused at the door.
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

  async function reviewRow(id: string) {
    const [row] = await sql`select status, questions, changes, based_on_hash from search_reviews where id = ${id}`;
    return row as { status: string; questions: unknown; changes: unknown; based_on_hash: string | null };
  }

  const expiredClaim = { status: "rejected", reason: expect.objectContaining({ status: 403, message: "Task claim is invalid or expired" }) };

  it("questions are not saved for an attempt whose lease ran out while it waited on the review row", async () => {
    for (const expires of [true, false]) {
      await sql`delete from agent_tasks where kind = 'search_review'`;
      await sql`delete from search_reviews`;
      const [{ id }] = await sql`insert into search_reviews (status) values ('questions_pending') returning id`;
      const task = await runningReviewTask(id, "questions", expires ? 2_000 : 600_000);
      const { blocked, result } = await behindRowLock(
        (tx) => tx`select id from search_reviews where id = ${id} for update`,
        () => capabilities.withTask(task.identity, task.principal, (row, tx) => store.submitSearchReviewQuestions(row, questions, tx)),
        () => expires ? untilLeaseExpired(task.taskId) : Promise.resolve(),
      );
      expect(blocked, `expires=${expires}`).toBe(true);
      if (expires) {
        expect(result).toEqual(expiredClaim);
        expect(await reviewRow(id)).toMatchObject({ status: "questions_pending", questions: null });
      } else {
        // The wait alone refuses nothing: with a live lease the same call saves.
        expect(result).toEqual({ status: "fulfilled", value: { outcome: "saved", question_count: 3 } });
        expect((await reviewRow(id)).status).toBe("questions");
      }
    }
  });

  it("a proposal is not saved for an attempt whose lease ran out while it waited on the settings row", async () => {
    for (const expires of [true, false]) {
      await sql`delete from agent_tasks where kind = 'search_review'`;
      await sql`delete from search_reviews`;
      const [{ id }] = await sql`insert into search_reviews (status, questions, answers) values ('proposal_pending', ${sql.json(questions)}, ${sql.json({ answers: [{ questionId: "q1", selected: ["First option"], note: "" }], anythingElse: "" })}) returning id`;
      const fingerprint = store.reviewableHash(await currentReviewable());
      const task = await runningReviewTask(id, "proposal", expires ? 2_000 : 600_000);
      const { blocked, result } = await behindRowLock(
        (tx) => tx`select id from search_settings where id = 'owner' for update`,
        () => capabilities.withTask(task.identity, task.principal, (row, tx) => store.submitSearchReviewProposal(row, [{ field: "minimumFitScore", value: 75, reason: "Synthetic reason." }], fingerprint, tx)),
        () => expires ? untilLeaseExpired(task.taskId) : Promise.resolve(),
      );
      expect(blocked, `expires=${expires}`).toBe(true);
      if (expires) {
        expect(result).toEqual(expiredClaim);
        expect(await reviewRow(id)).toMatchObject({ status: "proposal_pending", changes: null, based_on_hash: null });
      } else {
        expect(result).toEqual({ status: "fulfilled", value: { outcome: "saved", change_count: 1, unchanged_dropped: 0 } });
        expect(await reviewRow(id)).toMatchObject({ status: "proposal", based_on_hash: fingerprint });
      }
    }
  });

  it("a review whose worker lease ran out shows as stopped, not as still working", async () => {
    const [{ id }] = await sql`insert into search_reviews (status) values ('questions_pending') returning id`;
    const task = await runningReviewTask(id, "questions", 600_000);
    expect((await store.getSearchReviewView(id))?.display).toBe("preparing_questions");
    await sql`update agent_tasks set lease_expires_at = now() - interval '1 second' where id = ${task.taskId}`;
    expect((await store.getSearchReviewView(id))?.display).toBe("interrupted");
    // Lease recovery on the next claim requeues it, and it shows as working again.
    await sql`update agent_tasks set status = 'queued', claimed_by = null, claim_token_hash = null, lease_expires_at = null where id = ${task.taskId}`;
    expect((await store.getSearchReviewView(id))?.display).toBe("preparing_questions");
  });

  it("a recovered attempt whose output is saved gets no CV, settings or answers again; a closed review gets nothing", async () => {
    const [{ id }] = await sql`insert into search_reviews (status, note_md, questions, answers) values ('proposal', 'Synthetic private note', ${sql.json(questions)}, ${sql.json({ answers: [], anythingElse: "Synthetic private answer" })}) returning id`;
    await sql`update search_reviews set changes = ${sql.json([{ id: "c1", field: "minimumFitScore", current: 60, proposed: 75, reason: "Synthetic." }])} where id = ${id}`;
    const task = await runningReviewTask(id, "proposal", 600_000);
    const context = await capabilities.withTask(task.identity, task.principal, capabilities.getTaskContext) as Record<string, unknown>;
    expect(Object.keys(context).sort()).toEqual(["instructions", "request", "serverNowUtc", "task"]);
    expect(context.request).toEqual({ kind: "search_review", phase: "proposal", outputSaved: true });
    expect(JSON.stringify(context)).not.toContain("Synthetic private");

    await sql`update search_reviews set status = 'dismissed', changes = null where id = ${id}`;
    await expect(capabilities.withTask(task.identity, task.principal, capabilities.getTaskContext)).rejects.toMatchObject({ status: 409, message: "This search review is closed" });
  });

  it("lists the owner's own decisions for the advisor, not the roles a posting check closed by itself", async () => {
    const company = "Synthetic Review Decisions";
    const [{ id: companyId }] = await sql`insert into companies (name, slug) values (${company}, ${`synthetic-${randomUUID()}`}) returning id`;
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000);
    type Role = { title: string; status: string; statusChangedAt: Date; triagedAt?: Date; movedAt?: Date; history?: Array<[from: string, to: string, actor: string, at: Date]> };
    async function insertRole(role: Role) {
      const [{ id }] = await sql`insert into jobs (company_id, title, url, source, dedupe_key, status, status_changed_at, triaged_at, posting_moved_at, posting_moved_reason, discovered_at)
        values (${companyId}, ${role.title}, 'https://example.invalid/role', 'synthetic', ${randomUUID()}, ${role.status}, ${role.statusChangedAt}, ${role.triagedAt ?? null},
          ${role.movedAt ?? null}, ${role.movedAt ? "posting_closed" : null}, ${daysAgo(40)}) returning id`;
      for (const [from, to, actor, at] of role.history ?? []) {
        await sql`insert into job_status_history (job_id, from_status, to_status, actor, from_triaged, created_at) values (${id}, ${from}, ${to}, ${actor}, ${Boolean(role.triagedAt)}, ${at})`;
      }
      return id as string;
    }
    try {
      // More untouched roles than the list holds, all closed by the check a moment ago.
      for (let index = 0; index < 61; index += 1) {
        await insertRole({ title: `Never reviewed ${index}`, status: "archived", statusChangedAt: daysAgo(0), movedAt: daysAgo(0), history: [["sourced", "archived", "system", daysAgo(0)]] });
      }
      await insertRole({ title: "Shortlisted, then its posting closed", status: "archived", statusChangedAt: daysAgo(1), movedAt: daysAgo(1),
        history: [["sourced", "to_apply", "owner", daysAgo(2)], ["to_apply", "archived", "system", daysAgo(1)]] });
      // Decided earlier but moved later than the role above: the list is in order of the owner's decisions, not of the moves.
      await insertRole({ title: "Saved for later, then its posting closed", status: "archived", statusChangedAt: daysAgo(0.5), movedAt: daysAgo(0.5), triagedAt: daysAgo(3),
        history: [["sourced", "archived", "system", daysAgo(0.5)]] });
      // A status change after the check's move makes the archive the owner's own again.
      await insertRole({ title: "Closed by a check, archived again by the owner", status: "archived", statusChangedAt: daysAgo(4), movedAt: daysAgo(10),
        history: [["sourced", "archived", "system", daysAgo(10)]] });
      const passed = await insertRole({ title: "Passed by the owner", status: "archived", statusChangedAt: daysAgo(5), triagedAt: daysAgo(5), history: [["sourced", "archived", "owner", daysAgo(5)]] });
      await sql`insert into feedback (job_id, verdict, reasons) values (${passed}, 'irrelevant', ${["Location"]})`;

      const [{ id }] = await sql`insert into search_reviews (status) values ('questions_pending') returning id`;
      const task = await runningReviewTask(id, "questions", 600_000);
      const context = await capabilities.withTask(task.identity, task.principal, capabilities.getTaskContext) as {
        relatedJobs: Array<{ job: { title: string; company: string; status: string; statusChangedAt: Date; postingClosed?: boolean }; feedback: Array<{ verdict: string; reasons: string[] }> }>;
      };
      const listed = context.relatedJobs.filter((row) => row.job.company === company);
      expect(listed.map((row) => [row.job.title, row.job.status, row.job.postingClosed ?? false, new Date(row.job.statusChangedAt).getTime()])).toEqual([
        ["Shortlisted, then its posting closed", "to_apply", true, daysAgo(2).getTime()],
        ["Saved for later, then its posting closed", "sourced", true, daysAgo(3).getTime()],
        ["Closed by a check, archived again by the owner", "archived", false, daysAgo(4).getTime()],
        ["Passed by the owner", "archived", false, daysAgo(5).getTime()],
      ]);
      expect(listed[3].feedback).toEqual([{ verdict: "irrelevant", reasons: ["Location"] }]);
    } finally {
      await sql`delete from companies where id = ${companyId}`;
    }
  });

  it("the assistant's text with half an emoji is refused as invalid before the database sees it", async () => {
    const halfEmoji = { status: 400, message: expect.stringMatching(/half of a surrogate pair/) };
    await sql`delete from agent_tasks where kind = 'search_review'`;
    await sql`delete from search_reviews`;
    const [{ id }] = await sql`insert into search_reviews (status) values ('questions_pending') returning id`;
    const asking = await runningReviewTask(id, "questions", 600_000);
    const submitQuestions = (option: string) => capabilities.withTask(asking.identity, asking.principal, (row, tx) => store.submitSearchReviewQuestions(row, [{ ...questions[0], options: [option, "Second option"] }, ...questions.slice(1)], tx));
    await expect(submitQuestions("Hybrid \uD83D")).rejects.toMatchObject(halfEmoji);
    expect(await reviewRow(id)).toMatchObject({ status: "questions_pending", questions: null });
    // A whole emoji is one character: the same call saves it.
    expect(await submitQuestions("Hybrid \u{1F600}")).toEqual({ outcome: "saved", question_count: 3 });
    expect(JSON.stringify((await reviewRow(id)).questions)).toContain("Hybrid \u{1F600}");

    await sql`delete from agent_tasks where kind = 'search_review'`;
    await sql`update search_reviews set status = 'proposal_pending', answers = ${sql.json({ answers: [{ questionId: "q1", selected: ["Second option"], note: "" }], anythingElse: "" })} where id = ${id}`;
    const fingerprint = store.reviewableHash(await currentReviewable());
    const drafting = await runningReviewTask(id, "proposal", 600_000);
    const submitProposal = (value: string, reason: string) => capabilities.withTask(drafting.identity, drafting.principal, (row, tx) => store.submitSearchReviewProposal(row, [{ field: "notesMd", value, reason }], fingerprint, tx));
    await expect(submitProposal("Prefers \uDE00 teams", "Synthetic reason.")).rejects.toMatchObject(halfEmoji);
    await expect(submitProposal("Prefers small teams", "Synthetic \uD83D reason.")).rejects.toMatchObject(halfEmoji);
    expect(await reviewRow(id)).toMatchObject({ status: "proposal_pending", changes: null });
    expect(await submitProposal("Prefers \u{1F600} teams", "Synthetic reason.")).toMatchObject({ outcome: "saved", change_count: 1 });
  });

  it("a write PostgreSQL refuses is reported without the text its error quotes", async () => {
    const { searchReviews } = await import("../src/db/schema");
    const { REVIEW_ACTION_FAILED, runReviewAction } = await import("../src/lib/search-review-action");
    const unstorable = "Synthetic private note\u0000";
    // Why the wrapper exists: the driver's own error repeats the parameters.
    const raw = await db.getDb().insert(searchReviews).values({ noteMd: unstorable }).then(() => null, (error: Error) => error);
    expect(`${raw?.message} ${(raw?.cause as Error | undefined)?.message}`).toContain("Synthetic private note");

    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await runReviewAction("start", async () => {
      await db.getDb().transaction((tx) => tx.insert(searchReviews).values({ noteMd: unstorable }));
      return { ok: true };
    });
    expect(result).toEqual({ ok: false, error: REVIEW_ACTION_FAILED });
    expect(logged.mock.calls).toEqual([["[search-review] action failed", { action: "start", code: expect.stringMatching(/^[0-9A-Z]{5}$/) }]]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("Synthetic private note");
    const [{ count }] = await sql`select count(*)::int as count from search_reviews`;
    expect(count).toBe(0);
  });
});
