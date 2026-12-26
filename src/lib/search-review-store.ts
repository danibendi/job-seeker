import "server-only";
import { and, desc, eq, inArray, isNotNull, like, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { agentTasks, agentWorkerContacts, agentWorkerPauses, companies, feedback, jobStatusHistory, jobs, searchReviews, searchSettings, type JobStatus } from "@/db/schema";
import { isInterruptedTask } from "@/lib/assistant-status";
import { heldExecutors } from "@/lib/worker-pauses";
import { workerRegistry } from "@/lib/worker-auth";
import { settingsFromRow } from "@/lib/data";
import { lockSearchSettings } from "@/lib/search-settings-store";
import {
  ACTIVE_REVIEW_STATUSES,
  REVIEW_FIELD_LABELS,
  REVIEW_PENDING_STATUS as PENDING_STATUS,
  ReviewValidationError,
  UUID_PATTERN,
  buildReviewChanges,
  reviewProposalSchema,
  reviewQuestionsSchema,
  reviewTaskTarget,
  reviewableSettings,
  type ReviewAnswers,
  type ReviewChange,
  type ReviewQuestion,
  type SearchReviewPhase,
  type SearchReviewStatus,
} from "@/lib/search-review";
import { stableJsonHash } from "@/lib/agent-task-contract";
import { WorkerHttpError } from "@/lib/worker-auth";
import type { SearchSettingsValues } from "@/lib/settings";
import type { ReviewableSettings } from "@/lib/search-review";
import { WORKSPACE_ID } from "@/lib/workspace-values";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Store = Tx | ReturnType<typeof getDb>;
type TaskRow = typeof agentTasks.$inferSelect;
export type SearchReviewRow = typeof searchReviews.$inferSelect;

export { UUID_PATTERN };

/** Fingerprint of only the settings a review can change; other edits never make a proposal stale. */
export function reviewableHash(settings: SearchSettingsValues | ReviewableSettings) {
  return stableJsonHash("schedule" in settings ? reviewableSettings(settings) : settings);
}

export function reviewTaskDedupeKey(reviewId: string, phase: SearchReviewPhase) {
  return `search-review:${reviewId}:${phase}`;
}

export function storedQuestions(row: Pick<SearchReviewRow, "questions">): ReviewQuestion[] {
  const parsed = reviewQuestionsSchema.safeParse(row.questions ?? []);
  return parsed.success ? parsed.data : [];
}

export function storedChanges(row: Pick<SearchReviewRow, "changes">): ReviewChange[] {
  return Array.isArray(row.changes) ? row.changes as unknown as ReviewChange[] : [];
}

export function storedAnswers(row: Pick<SearchReviewRow, "answers">): ReviewAnswers | null {
  const value = row.answers as ReviewAnswers | null;
  return value && Array.isArray(value.answers) ? value : null;
}

// ---------------------------------------------------------------------------
// Task side: what a claimed search_review task may read and write.

function taskReviewTarget(task: TaskRow) {
  const target = reviewTaskTarget(task);
  if (!target) throw new WorkerHttpError("Capability is not available for this task kind", 403);
  return target;
}

async function lockTaskReview(task: TaskRow, tx: Tx) {
  const { reviewId, phase } = taskReviewTarget(task);
  const [review] = await tx.select().from(searchReviews).where(eq(searchReviews.id, reviewId)).for("update").limit(1);
  if (!review) throw new WorkerHttpError("Search review not found", 404);
  return { review, phase };
}

/**
 * The claim was checked against a time read before this transaction waited on
 * the task, review and settings rows. Check the lease again on the database
 * clock once they are held, so an attempt whose lease ran out meanwhile saves
 * nothing (the same safeguard as saving a CV tailoring proposal).
 */
async function assertLeaseStillLive(task: TaskRow, tx: Tx) {
  const [lease] = await tx.select({ live: sql<boolean>`${agentTasks.leaseExpiresAt} > clock_timestamp()` }).from(agentTasks).where(eq(agentTasks.id, task.id));
  if (!lease?.live) throw new WorkerHttpError("Task claim is invalid or expired", 403);
}

function issueMessage(error: unknown) {
  if (error instanceof ReviewValidationError) return error.message;
  if (error && typeof error === "object" && "issues" in error && Array.isArray((error as { issues: unknown[] }).issues)) {
    return (error as { issues: Array<{ path?: unknown[]; message?: string }> }).issues.slice(0, 5)
      .map((issue) => `${(issue.path ?? []).join(".") || "input"}: ${issue.message ?? "invalid"}`).join("; ");
  }
  return "The submitted value is invalid";
}

/** The questions phase writes 3–8 tap questions; it never changes settings. */
export async function submitSearchReviewQuestions(task: TaskRow, input: unknown, tx: Tx) {
  const { review, phase } = await lockTaskReview(task, tx);
  if (phase !== "questions") throw new WorkerHttpError("This task drafts the proposal; questions were already asked", 409);
  if (review.status !== PENDING_STATUS.questions) {
    if (review.questions) return { outcome: "already_submitted", question_count: storedQuestions(review).length };
    throw new WorkerHttpError("This search review is no longer waiting for questions", 409);
  }
  const parsed = reviewQuestionsSchema.safeParse(input);
  if (!parsed.success) throw new WorkerHttpError(`Questions were not saved: ${issueMessage(parsed.error)}`, 400);
  await tx.update(searchReviews).set({ questions: parsed.data, status: "questions", updatedAt: new Date() }).where(eq(searchReviews.id, review.id));
  await assertLeaseStillLive(task, tx);
  return { outcome: "saved", question_count: parsed.data.length };
}

/**
 * The proposal phase records each change with the value it would replace. It
 * locks the settings row so the stored fingerprint matches what it compared.
 */
export async function submitSearchReviewProposal(task: TaskRow, input: unknown, settingsFingerprint: string, tx: Tx) {
  const { review, phase } = await lockTaskReview(task, tx);
  if (phase !== "proposal") throw new WorkerHttpError("This task asks questions; submit the proposal after the owner answers", 409);
  if (review.status !== PENDING_STATUS.proposal) {
    if (review.changes) return { outcome: "already_submitted", change_count: storedChanges(review).length };
    throw new WorkerHttpError("This search review is no longer waiting for a proposal", 409);
  }
  const parsed = reviewProposalSchema.safeParse(input);
  if (!parsed.success) throw new WorkerHttpError(`Proposal was not saved: ${issueMessage(parsed.error)}`, 400);
  const settings = reviewableSettings(await lockSearchSettings(tx));
  // The proposal must be drafted from the settings it will replace; otherwise a
  // hand edit made while the assistant worked could be silently overwritten.
  if (settingsFingerprint !== reviewableHash(settings)) {
    throw new WorkerHttpError("Search settings changed after the context was loaded; reload get_task_context and draft the proposal again", 409);
  }
  let changes: ReviewChange[];
  try {
    changes = buildReviewChanges(settings, parsed.data);
  } catch (error) {
    throw new WorkerHttpError(`Proposal was not saved: ${issueMessage(error)}`, 400);
  }
  const status: SearchReviewStatus = changes.length ? "proposal" : "no_changes";
  await tx.update(searchReviews).set({
    changes, basedOnHash: reviewableHash(settings), status, updatedAt: new Date(), ...(changes.length ? {} : { closedAt: new Date() }),
  }).where(eq(searchReviews.id, review.id));
  await assertLeaseStillLive(task, tx);
  return { outcome: "saved", change_count: changes.length, unchanged_dropped: parsed.data.length - changes.length };
}

/** A search_review task may complete only after its phase's output is stored. */
export async function assertSearchReviewTaskDelivered(task: TaskRow, tx: Tx) {
  const { reviewId, phase } = taskReviewTarget(task);
  const [review] = await tx.select({ status: searchReviews.status, questions: searchReviews.questions, changes: searchReviews.changes })
    .from(searchReviews).where(eq(searchReviews.id, reviewId)).limit(1);
  const delivered = phase === "questions" ? Boolean(review?.questions) : Boolean(review?.changes);
  if (!delivered) {
    throw new WorkerHttpError(phase === "questions"
      ? "Search review questions must be saved with submit_search_review_questions before completion"
      : "The search review proposal must be saved with submit_search_review_proposal before completion", 409);
  }
}

/** Generic Retry (Activity, owner MCP) must not reopen a dismissed or finished review. */
export async function assertSearchReviewTaskRetryable(task: TaskRow, tx: Tx) {
  const { reviewId, phase } = taskReviewTarget(task);
  const [review] = await tx.select({ status: searchReviews.status }).from(searchReviews).where(eq(searchReviews.id, reviewId)).limit(1);
  if (review?.status !== PENDING_STATUS[phase]) throw new Error("This search review is closed, so its task cannot be retried; start a new review in Settings");
}

/** Ordered: the first matching pattern names the category. Each label is one the Codex adapter's fixed messages map to. */
const WORKER_TEXT_CATEGORIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/usage limit/i, "Usage limit reached"],
  [/sign-?in|log ?in|logged in/i, "Sign-in required"],
  [/lease expired/i, "Stopped responding"],
  [/timed? ?out|timeout|time limit/i, "Timed out"],
  [/rate.?limit/i, "Briefly rate limited"],
  [/task tools|connect|connection|network/i, "Could not connect"],
  [/model/i, "Model unavailable"],
  [/could not be started/i, "Could not start"],
  [/CLI version/i, "Worker needs an update"],
  [/cancel/i, "Cancelled"],
];

/**
 * Worker-supplied text for a review task could repeat CV text or answers, so
 * only a fixed category is kept in task records and events. A stored category
 * passes through here again when it is shown, so each label maps to itself.
 */
export function reviewWorkerText(text: unknown) {
  const value = typeof text === "string" ? text : "";
  const category = WORKER_TEXT_CATEGORIES.find(([, label]) => label === value) ?? WORKER_TEXT_CATEGORIES.find(([pattern]) => pattern.test(value));
  return category?.[1] ?? "Something went wrong";
}

const RUN_TEXT_KEYS = ["cli_version", "model", "reasoning_effort", "web_search", "outcome", "failure_category", "adapter"] as const;
const RUN_COUNT_KEYS = ["usage", "tool_calls"] as const;

/** Keeps only bounded run facts (versions, model, counts), never free text a model could fill. */
function safeRunRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const run = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of RUN_TEXT_KEYS) if (typeof run[key] === "string" && /^[\w.:+-]{1,60}$/.test(run[key] as string)) out[key] = run[key];
  if (typeof run.elapsed_seconds === "number" && Number.isFinite(run.elapsed_seconds)) out.elapsed_seconds = run.elapsed_seconds;
  for (const key of RUN_COUNT_KEYS) {
    const counts = run[key];
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
    const kept = Object.fromEntries(Object.entries(counts as Record<string, unknown>)
      .filter(([name, count]) => /^[\w.:-]{1,80}$/.test(name) && typeof count === "number" && Number.isFinite(count)).slice(0, 40));
    if (Object.keys(kept).length) out[key] = kept;
  }
  return Object.keys(out).length ? out : null;
}

/** The stored completion result: a server-written summary plus the adapter's bounded run record. */
export async function searchReviewTaskResult(task: TaskRow, result: Record<string, unknown>, tx: Tx) {
  const { reviewId, phase } = taskReviewTarget(task);
  const [review] = await tx.select({ questions: searchReviews.questions, changes: searchReviews.changes }).from(searchReviews).where(eq(searchReviews.id, reviewId)).limit(1);
  const count = phase === "questions" ? storedQuestions(review ?? { questions: null }).length : storedChanges(review ?? { changes: null }).length;
  const summary = phase === "questions" ? `Saved ${count} search review questions.` : count ? `Saved ${count} proposed search setting ${count === 1 ? "change" : "changes"}.` : "Proposed no setting changes.";
  const run = safeRunRecord(result.worker_run);
  return { summary, ...(run ? { worker_run: run } : {}) };
}

/**
 * Context sections for a review task: the review itself and recent job
 * decisions. The caller asks this first, before it reads any CV, strategy or
 * feedback: a closed review is refused here, and an attempt recovered after
 * its output was stored gets only the marker that tells it to complete.
 */
export async function searchReviewTaskContext(task: TaskRow, settings: SearchSettingsValues, tx: Tx) {
  const { reviewId, phase } = taskReviewTarget(task);
  const [review] = await tx.select().from(searchReviews).where(eq(searchReviews.id, reviewId)).limit(1);
  if (!review) throw new WorkerHttpError("Search review not found", 404);
  const saved = phase === "questions" ? Boolean(review.questions) : Boolean(review.changes);
  if (saved && review.status !== PENDING_STATUS[phase]) return { outputSaved: true as const, request: { kind: "search_review", phase, outputSaved: true } };
  if (review.status !== PENDING_STATUS[phase]) throw new WorkerHttpError("This search review is closed", 409);
  // A posting check moves roles to Closed by itself (`isPostingMoved`), which is no decision of the owner's.
  // Such a role is listed only for what the owner had decided before the move, with that status and its time.
  const postingMoved = sql<boolean>`(${jobs.status} = 'archived' and ${jobs.postingMovedReason} is not null and ${jobs.postingMovedAt} >= ${jobs.statusChangedAt})`;
  const move = tx.select({ fromStatus: jobStatusHistory.fromStatus, createdAt: jobStatusHistory.createdAt }).from(jobStatusHistory)
    .where(and(eq(jobStatusHistory.jobId, jobs.id), eq(jobStatusHistory.toStatus, "archived"), eq(jobStatusHistory.actor, "system")))
    .orderBy(desc(jobStatusHistory.createdAt)).limit(1).as("posting_move");
  const ownStatus = sql<JobStatus>`case when ${postingMoved} then coalesce(${move.fromStatus}, 'sourced') else ${jobs.status} end`;
  const decidedAt = sql<Date>`case when ${postingMoved} then coalesce(greatest(
      (select max(earlier.created_at) from ${jobStatusHistory} earlier
        where earlier.job_id = ${jobs.id} and earlier.to_status = ${move.fromStatus} and earlier.created_at < ${move.createdAt}),
      ${jobs.triagedAt}), ${jobs.discoveredAt}) else ${jobs.statusChangedAt} end`.mapWith(jobs.statusChangedAt);
  const decided = await tx.select({
    id: jobs.id, title: jobs.title, company: companies.name, status: ownStatus, fitScore: jobs.fitScore,
    location: jobs.location, workMode: jobs.workMode, statusChangedAt: decidedAt, postingClosed: postingMoved,
  }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).leftJoinLateral(move, sql`true`)
    .where(or(isNotNull(jobs.triagedAt), ne(ownStatus, "sourced")))
    .orderBy(desc(decidedAt)).limit(60);
  const reasons = decided.length
    ? await tx.select({ jobId: feedback.jobId, verdict: feedback.verdict, reasons: feedback.reasons }).from(feedback)
      .where(inArray(feedback.jobId, decided.map((job) => job.id))).orderBy(desc(feedback.createdAt))
    : [];
  const relatedJobs = decided.map(({ id, postingClosed, ...job }) => ({
    job: { id, ...job, ...(postingClosed ? { postingClosed: true } : {}) },
    feedback: reasons.filter((row) => row.jobId === id).map(({ verdict, reasons: why }) => ({ verdict, reasons: why })),
  }));
  return {
    outputSaved: false as const,
    request: {
      kind: "search_review",
      phase,
      ownerNote: review.noteMd ?? null,
      ...(phase === "proposal" ? { questions: storedQuestions(review), answers: storedAnswers(review) } : {}),
      changeableSettings: Object.entries(REVIEW_FIELD_LABELS).map(([field, label]) => ({ field, label })),
      // Same settings object the context returns, so the fingerprint always describes what the worker read.
      ...(phase === "proposal" ? { settingsFingerprint: reviewableHash(settings) } : {}),
    },
    relatedJobs,
  };
}

// ---------------------------------------------------------------------------
// Owner side: what the Settings card, the review page and Home show.

export type ReviewDisplay =
  | "preparing_questions" | "questions" | "drafting" | "proposal" | "failed" | "paused" | "interrupted"
  | "applied" | "stale" | "no_changes" | "undone" | "dismissed";

export type SearchReviewView = {
  id: string;
  status: SearchReviewStatus;
  display: ReviewDisplay;
  phase: SearchReviewPhase;
  createdAt: Date;
  appliedAt: Date | null;
  questions: ReviewQuestion[];
  answers: ReviewAnswers | null;
  changes: ReviewChange[];
  appliedCount: number;
  undoAvailable: boolean;
  taskStartedAt: Date | null;
  failureReason: string | null;
  pauseReason: string | null;
  /** The pause is a usage limit, the one kind Activity's Resume lifts. */
  pausedAtUsageLimit: boolean;
};

export function reviewFailureReason(lastError: string | null, status: string) {
  return status === "cancelled" && !lastError ? "Cancelled" : reviewWorkerText(lastError);
}

function pauseLabel(reason: string) {
  return reason === "usage_limit" ? "Usage limit reached" : reason === "login_required" ? "Sign-in required" : "Needs attention";
}

async function buildViews(store: Store, rows: SearchReviewRow[]): Promise<SearchReviewView[]> {
  if (!rows.length) return [];
  const [tasks, pauses, contacts, [settingsRow]] = await Promise.all([
    store.select().from(agentTasks).where(and(eq(agentTasks.kind, "search_review"), or(...rows.map((row) => like(agentTasks.dedupeKey, `search-review:${row.id}:%`))))),
    store.select().from(agentWorkerPauses),
    store.select().from(agentWorkerContacts),
    store.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1),
  ]);
  const currentHash = reviewableHash(settingsFromRow(settingsRow));
  // Queued work is held only when no online, unpaused worker of its executor can claim it.
  let held: string[] = [];
  try { held = heldExecutors(pauses, workerRegistry(), contacts); } catch { held = []; }
  const now = new Date();
  return rows.map((row) => {
    const status = row.status as SearchReviewStatus;
    const phase: SearchReviewPhase = ["questions_pending", "questions"].includes(status) ? "questions" : "proposal";
    const task = tasks.find((candidate) => candidate.dedupeKey === reviewTaskDedupeKey(row.id, phase)) ?? null;
    let display: ReviewDisplay;
    let failureReason: string | null = null;
    let pauseReason: string | null = null;
    let pausedAtUsageLimit = false;
    if (status === "questions_pending" || status === "proposal_pending") {
      const pause = task && (pauses.find((candidate) => candidate.taskId === task.id && task.status === "waiting_for_user")
        ?? (task.status === "queued" && held.includes(task.executor) ? pauses.find((candidate) => candidate.executor === task.executor) : undefined));
      if (pause) {
        display = "paused";
        pauseReason = pauseLabel(pause.reason);
        pausedAtUsageLimit = pause.reason === "usage_limit";
      } else if (!task || ["waiting_for_user", "failed", "cancelled"].includes(task.status)) {
        display = "failed";
        failureReason = reviewFailureReason(task?.lastError ?? (typeof task?.checkpoint.message === "string" ? task.checkpoint.message : null), task?.status ?? "failed");
      } else if (isInterruptedTask(task, now)) {
        // The worker's lease ran out; nothing happens until a worker claims again.
        display = "interrupted";
      } else {
        display = status === "questions_pending" ? "preparing_questions" : "drafting";
      }
    } else {
      display = status as ReviewDisplay;
    }
    const appliedCount = Array.isArray(row.appliedChangeIds) ? row.appliedChangeIds.length : 0;
    return {
      id: row.id,
      status,
      display,
      phase,
      createdAt: row.createdAt,
      appliedAt: row.appliedAt,
      questions: storedQuestions(row),
      answers: storedAnswers(row),
      changes: storedChanges(row),
      appliedCount,
      undoAvailable: status === "applied" && Boolean(row.previousSettings) && row.appliedHash === currentHash,
      // A retried task waits with its earlier start time; show when it was queued again instead.
      taskStartedAt: task ? (task.status === "running" ? task.startedAt : task.updatedAt) ?? task.createdAt : null,
      failureReason,
      pauseReason,
      pausedAtUsageLimit,
    };
  });
}

export async function getSearchReviewView(id: string, store: Store = getDb()) {
  if (!UUID_PATTERN.test(id)) return null;
  const [row] = await store.select().from(searchReviews).where(eq(searchReviews.id, id)).limit(1);
  if (!row) return null;
  return (await buildViews(store, [row]))[0];
}

export async function getActiveSearchReview(store: Store = getDb()) {
  const [row] = await store.select().from(searchReviews).where(inArray(searchReviews.status, [...ACTIVE_REVIEW_STATUSES]))
    .orderBy(desc(searchReviews.createdAt)).limit(1);
  return row ?? null;
}

/** The open review, if any; otherwise the latest review that was applied and can still be undone. */
export async function getSettingsReviewState(store: Store = getDb()) {
  const active = await getActiveSearchReview(store);
  const [latest] = await store.select().from(searchReviews).where(eq(searchReviews.status, "applied"))
    .orderBy(desc(searchReviews.appliedAt)).limit(1);
  const [activeView, view] = await buildViews(store, [active, latest].filter((row): row is SearchReviewRow => Boolean(row)))
    .then((views) => active ? views : [null, ...views]);
  return { active: activeView ?? null, lastApplied: view?.undoAvailable ? view : null };
}
