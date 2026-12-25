import "server-only";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { after } from "next/server";
import { getDb, hasDatabase } from "@/db";
import { activityLog, agentTasks, eventsOutbox, jobs, jobStatusHistory, type PostingCheckResult, type PostingMoveReason } from "@/db/schema";
import { getAppTimeZone } from "@/lib/data";
import { checkPostingStillOpen } from "@/lib/public-source-fetch";
import { POSTING_CHECK_CLAIM_MS, POSTING_CHECK_STATUSES, POSTING_NOT_SEEN_MOVE_DAYS, TRIMMED_CHARACTERS, postingCheckDue, postingMoveReason, type PostingFields } from "@/lib/posting-status";
import { historyClock } from "@/lib/history-clock";

/** Stay well inside a 60-second serverless limit: no new step starts after this, and each fetch stops at 10 s. */
const RUN_BUDGET_MS = 45_000;
const FETCH_TIMEOUT_MS = 10_000;
const CONCURRENCY = 6;
const MAX_ROLES_PER_RUN = 200;
export type PostingRecheckSummary = {
  considered: number;
  checked: number;
  open: number;
  closed: number;
  unknown: number;
  deferred: number;
  moved: Record<PostingMoveReason, number>;
};

type Candidate = PostingFields & { id: string; title: string };

const candidateColumns = {
  id: jobs.id, title: jobs.title, status: jobs.status, statusChangedAt: jobs.statusChangedAt, source: jobs.source, url: jobs.url, discoveredAt: jobs.discoveredAt,
  postingCheckedAt: jobs.postingCheckedAt, postingCheckResult: jobs.postingCheckResult, postingCheckClaimedAt: jobs.postingCheckClaimedAt, postingSeenOpenAt: jobs.postingSeenOpenAt,
  postingMovedAt: jobs.postingMovedAt, postingMovedReason: jobs.postingMovedReason, postingBroughtBackAt: jobs.postingBroughtBackAt,
};

type Options = {
  now?: () => Date;
  check?: (input: { url: string; expectedTitle: string; timeoutMs: number }) => Promise<PostingCheckResult>;
  budgetMs?: number;
  /** The search queued with this run; it becomes claimable when the run ends. */
  searchTaskId?: string;
  /** When the request that queued the search arrived; the run's limit counts from here. */
  startedAt?: number;
};

/** A role's source as isLinkedinPosting and isOwnerAddedRole read it. A role the helpers exclude must not be selected here: it would keep a place in every run and never be checked. */
const sourceSql = sql`lower(btrim(${jobs.source}, ${TRIMMED_CHARACTERS}))`;
const linkedinSql = sql`(${sourceSql} = 'linkedin' or ${jobs.url} ~* '^https?://([^/]*\\.)?linkedin\\.com([/:?#]|$)')`;
const checkedBeforeTodaySql = (timeZone: string, now: Date) => sql`(${jobs.postingCheckedAt} is null or (${jobs.postingCheckedAt} at time zone ${timeZone})::date < (${now.toISOString()}::timestamptz at time zone ${timeZone})::date)`;

/**
 * Takes one role's daily check. The claim marker is separate from the completed-check
 * time, so another run neither fetches the role again nor moves it by age meanwhile.
 * Returns the claim time, which fences the result write.
 */
async function claimCheck(job: Candidate, now: Date, timeZone: string) {
  const claimedAt = now;
  const claimed = await getDb().update(jobs).set({ postingCheckClaimedAt: claimedAt })
    .where(and(
      eq(jobs.id, job.id), eq(jobs.url, job.url), eq(jobs.title, job.title),
      inArray(jobs.status, [...POSTING_CHECK_STATUSES]),
      checkedBeforeTodaySql(timeZone, now),
      sql`(${jobs.postingCheckClaimedAt} is null or ${jobs.postingCheckClaimedAt} < ${new Date(now.getTime() - POSTING_CHECK_CLAIM_MS).toISOString()}::timestamptz)`,
    ))
    .returning({ id: jobs.id });
  return claimed.length ? claimedAt : null;
}

async function moveInTransaction(tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0], current: Candidate & { triagedAt: Date | null }, reason: PostingMoveReason, now: Date) {
  const note = reason === "posting_closed" ? "Posting closed" : `Not seen open for ${POSTING_NOT_SEEN_MOVE_DAYS} days`;
  await tx.update(jobs).set({ status: "archived", statusChangedAt: now, postingMovedAt: now, postingMovedReason: reason }).where(eq(jobs.id, current.id));
  // Dated with the role's row locked, and after its latest entry, so it sorts after a move that finished first.
  await tx.insert(jobStatusHistory).values({ jobId: current.id, fromStatus: current.status, toStatus: "archived", note, fromTriaged: Boolean(current.triagedAt), actor: "system", createdAt: await historyClock(tx, current.id) });
  await tx.insert(activityLog).values({
    actor: "system", type: "posting_moved", jobId: current.id,
    message: reason === "posting_closed" ? `Moved ${current.title} to Closed: the posting had closed.` : `Moved ${current.title} to Closed: not seen open for ${POSTING_NOT_SEEN_MOVE_DAYS} days.`,
    payload: { job_id: current.id, reason, from_status: current.status },
  });
}

/**
 * Records one completed check and, in the same transaction, moves the role if it
 * still qualifies. Nothing is written when another run took over the claim or the
 * owner changed the role's posting (URL or title) while it was being fetched.
 */
async function recordCheck(job: Candidate, claimedAt: Date, outcome: PostingCheckResult, now: Date, timeZone: string): Promise<PostingMoveReason | null | "stale"> {
  return getDb().transaction(async (tx) => {
    const [current] = await tx.select({ ...candidateColumns, triagedAt: jobs.triagedAt }).from(jobs).where(eq(jobs.id, job.id)).for("no key update").limit(1);
    if (!current || current.postingCheckClaimedAt?.getTime() !== claimedAt.getTime() || current.url !== job.url || current.title !== job.title) return "stale";
    const seen = outcome === "open" ? { postingSeenOpenAt: now } : {};
    await tx.update(jobs).set({ postingCheckedAt: now, postingCheckResult: outcome, postingCheckClaimedAt: null, ...seen }).where(eq(jobs.id, job.id));
    const updated = { ...current, postingCheckedAt: now, postingCheckResult: outcome, postingCheckClaimedAt: null, ...seen };
    const reason = postingMoveReason(updated, now, timeZone, outcome);
    if (reason) await moveInTransaction(tx, updated, reason, now);
    return reason;
  });
}

/** Moves a role that was not fetched in this run (LinkedIn, or already checked today) when the 30-day rule applies. */
async function moveByAge(jobId: string, now: Date, timeZone: string) {
  return getDb().transaction(async (tx) => {
    const [current] = await tx.select({ ...candidateColumns, triagedAt: jobs.triagedAt }).from(jobs).where(eq(jobs.id, jobId)).for("no key update").limit(1);
    const reason = current ? postingMoveReason(current, now, timeZone) : null;
    if (current && reason) await moveInTransaction(tx, current, reason, now);
    return reason;
  });
}

async function runPool<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

function logFailure(message: string, error: unknown) {
  // Database errors can quote bound values (titles, IDs): log only their kind.
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code).slice(0, 12) : "";
  console.error(`${message}${code ? ` (${code})` : ""}`);
}

async function releaseClaim(jobId: string, claimedAt: Date) {
  await getDb().update(jobs).set({ postingCheckClaimedAt: null }).where(and(eq(jobs.id, jobId), eq(jobs.postingCheckClaimedAt, claimedAt)));
}

/**
 * Waits, within the invocation's limit, for checks any overlapping run still has in
 * flight. True only when a poll confirmed none remain; otherwise the search's hold
 * simply expires on its own.
 */
async function noChecksInFlight(deadline: number) {
  while (Date.now() < deadline) {
    const [row] = await getDb().select({ count: sql<number>`count(*)::int` }).from(jobs)
      .where(sql`${jobs.postingCheckClaimedAt} > ${new Date(Date.now() - POSTING_CHECK_CLAIM_MS).toISOString()}::timestamptz`);
    if (!row?.count) return Date.now() < deadline;
    const wait = Math.min(1_000, deadline - Date.now());
    if (wait <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return false;
}

/**
 * Lets a held search start now (see SEARCH_POSTING_CHECK_HOLD_MS in agent-tasks). Only
 * a search that has never been attempted is released, so a retry's backoff is kept.
 */
async function releaseSearch(taskId: string) {
  const now = new Date();
  await getDb().update(agentTasks).set({ availableAt: now, updatedAt: now }).where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, "queued"), eq(agentTasks.attemptCount, 0), gt(agentTasks.availableAt, now)));
}

/**
 * Re-checks the postings of roles waiting for a decision before a search, and moves
 * closed ones to Pipeline → Closed. It calls no model: the app fetches each page
 * itself with the same pinned, public-only fetch used when a role is saved.
 */
export async function recheckSavedPostings(options: Options = {}): Promise<PostingRecheckSummary> {
  const clock = options.now ?? (() => new Date());
  const check = options.check ?? checkPostingStillOpen;
  const budgetMs = options.budgetMs ?? RUN_BUDGET_MS;
  const summary: PostingRecheckSummary = { considered: 0, checked: 0, open: 0, closed: 0, unknown: 0, deferred: 0, moved: { posting_closed: 0, not_seen_open: 0 } };
  if (!hasDatabase()) return summary;
  const startedAt = options.startedAt ?? Date.now();
  try {
    const timeLeft = (reserve = 0) => Date.now() - startedAt <= budgetMs - reserve;
    const timeZone = await getAppTimeZone();
    const now = clock();
    const ageCutoff = new Date(now.getTime() - POSTING_NOT_SEEN_MOVE_DAYS * 86_400_000);
    // Only rows with something to do: a fetch due today, or a possible 30-day move.
    const candidates: Candidate[] = await getDb().select(candidateColumns).from(jobs)
      .where(and(
        inArray(jobs.status, [...POSTING_CHECK_STATUSES]),
        sql`((not ${linkedinSql} and ${checkedBeforeTodaySql(timeZone, now)})
          or (${jobs.postingBroughtBackAt} is null and ${sourceSql} <> 'manual' and coalesce(${jobs.postingSeenOpenAt}, ${jobs.discoveredAt}) <= ${ageCutoff.toISOString()}::timestamptz))`,
      ))
      .orderBy(sql`${jobs.postingCheckedAt} asc nulls first`, asc(jobs.discoveredAt))
      .limit(MAX_ROLES_PER_RUN);
    summary.considered = candidates.length;

    const due = candidates.filter((job) => postingCheckDue(job, now, timeZone));
    for (const job of candidates.filter((candidate) => !due.includes(candidate))) {
      if (!timeLeft()) { summary.deferred += 1; continue; }
      try {
        const reason = await moveByAge(job.id, clock(), timeZone);
        if (reason) summary.moved[reason] += 1;
      } catch (error) {
        logFailure("Posting age check failed for one role", error);
      }
    }

    await runPool(due, CONCURRENCY, async (job) => {
      if (!timeLeft(FETCH_TIMEOUT_MS)) { summary.deferred += 1; return; }
      let claimedAt: Date | null = null;
      try {
        claimedAt = await claimCheck(job, clock(), timeZone);
        if (!claimedAt) return;
        const outcome = await check({ url: job.url, expectedTitle: job.title, timeoutMs: FETCH_TIMEOUT_MS });
        const reason = await recordCheck(job, claimedAt, outcome, clock(), timeZone);
        claimedAt = null;
        if (reason === "stale") return;
        summary.checked += 1;
        summary[outcome] += 1;
        if (reason) summary.moved[reason] += 1;
      } catch (error) {
        // One failed role must not end the run early (and release the search) while others are mid-check.
        logFailure("Posting check failed for one role", error);
        if (claimedAt) await releaseClaim(job.id, claimedAt).catch(() => undefined);
      }
    });

    const moved = summary.moved.posting_closed + summary.moved.not_seen_open;
    if (summary.checked || moved) {
      const payload = { ...summary };
      const message = `Checked ${summary.checked} saved ${summary.checked === 1 ? "posting" : "postings"}${moved ? `; moved ${moved} to Closed` : ""}.`;
      await getDb().transaction(async (tx) => {
        await tx.insert(eventsOutbox).values({ type: "postings_checked", payload });
        await tx.insert(activityLog).values({ actor: "system", type: "postings_checked", payload, message });
      });
    }
    return summary;
  } finally {
    // Leave about 3 s of the 60 s limit for the release itself.
    if (options.searchTaskId && await noChecksInFlight(startedAt + budgetMs + FETCH_TIMEOUT_MS - 3_000).catch(() => false)) {
      await releaseSearch(options.searchTaskId);
    }
  }
}

/**
 * Runs the posting re-check after the response that queued a search has been sent,
 * so the owner does not wait for it, then lets the held search start. A failed
 * check leaves every role where it was; the search starts after its hold anyway.
 */
export function schedulePostingRecheck(searchTaskId?: string) {
  const startedAt = Date.now();
  const run = () => recheckSavedPostings({ searchTaskId, startedAt }).then(() => undefined, (error: unknown) => logFailure("Posting re-check failed", error));
  try {
    after(run);
  } catch {
    // Outside a request (scripts, tests): run it now without blocking the caller.
    void run();
  }
}
