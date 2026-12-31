import "server-only";

import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  activityLog,
  agentExecutionSettings,
  agentScheduleOccurrences,
  agentTasks,
  agentWorkerContacts,
  agentWorkerPauses,
  eventsOutbox,
  linkedinReadSessions,
  linkedinSearchDetails,
  linkedinSearchPages,
  linkedinSearchRuns,
  linkedinSnapshots,
  notificationPreferences,
  requests,
  searchSettings,
} from "@/db/schema";
import { settingsFromRow } from "@/lib/data";
import {
  getDueScheduleOccurrence,
  scheduleRunsOnDay,
  isFreshTerminalLinkedInDecision,
  OPT_IN_AGENT_TASK_KINDS,
  isSupersededAgentTaskCheckpoint,
  mergeWorkerCheckpoint,
  searchScopeKey,
  sha256OpaqueToken,
  stableJsonHash,
  type AgentTaskCheckpoint,
  type AgentTaskExecutor,
  type AgentTaskGrant,
  type AgentTaskKind,
  type AgentTaskPayload,
  type AgentTaskResult,
  type AgentWorkerExecutor,
  type SearchExecutionSnapshot,
} from "@/lib/agent-task-contract";
import { linkedinStageFinished } from "@/lib/agent-task-context";
import { WORKER_CONTACT_THROTTLE_MS } from "@/lib/assistant-status";
import { CANCELLED_BY_ASSISTANT } from "@/lib/owner-cancel";
import { CV_TAILORING_PURPOSE } from "@/lib/cv-tailoring";
import { lockRoleTailoring, roleTailoringBlocker } from "@/lib/cv-tailoring-store";
import { LINKEDIN_EARLY_LOOK_MODE, linkedinCoverageApplies, linkedinCoverageForTaskCompletion } from "@/lib/linkedin-scan";
import { DEFAULT_LINKEDIN_BROWSER_BUDGETS_USD, linkedinContinuation } from "@/lib/linkedin-continuation";
import { linkedinBrowserBudgetAvailable, retainLinkedinBrowserAttempts } from "@/lib/linkedin-browser-accounting";
import { linkedinFailureContinuation } from "@/lib/linkedin-failure-continuation";
import { cancelSigninCleanup, endLinkedinSignin, endSigninForTask, markLinkedinSignedOut, readLinkedinConnection, startSigninCleanup } from "@/lib/linkedin-connection-store";
import { linkedinReadable, linkedinSearchAdmission, linkedinSigninMode, payloadForRetry, requestedSearchSources, signinCleanupDeadline, sourcelessSearchMessage, sourcelessSearchPayload, staleSigninOutcome, type LinkedinSkip, type LinkedinSkipDetail } from "@/lib/linkedin-connection-state";
import { linkedinPacingSettings, linkedinReadDecision, localDay, paceFromTask, withStoredPace, withoutStoredPace, type LinkedinPace, type PacingInput, type ReadPurpose } from "@/lib/linkedin-pacing";
import { clearPlannedLinkedinRead, closeLinkedinSession, decideLinkedinRead, linkedinSessionFor, lockLinkedinReading, openLinkedinSession, ownerTimeZone, plannedLinkedinReadTime, readPacingInput, readingHoldsProfile } from "@/lib/linkedin-pacing-store";
import { linkedinSkippedLabel } from "@/lib/linkedin-search-labels";
import { lockEffectiveSearchPolicy } from "@/lib/search-settings-store";
import {
  queueAnswerNotification,
  queueFailedTaskNotification,
  queuePausedWorkerNotification,
  queueSearchNotification,
  queueWaitingTaskNotification,
} from "@/lib/notifications";
import { assertSearchReviewTaskDelivered, assertSearchReviewTaskRetryable, reviewWorkerText, searchReviewTaskResult } from "@/lib/search-review-store";
import { finishWatchlistForTask, freezeDueWatchlistSites, WATCHLIST_SOURCE } from "@/lib/watchlist-checks";
import { closeWebSearchReport, finishWebSearchForTask, webSearchAnswer, type WebSearchEnd } from "@/lib/web-search-store";
import { DEFAULT_TIME_ZONE, isValidTimeZone, zonedDateParts } from "@/lib/time";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";
import { SETUP_PLACE, SearchRefusedError, assertSearchExecutorSources, searchExecutorSourcesRefusal, supportedExecutor } from "@/lib/executor-options";

type Database = ReturnType<typeof getDb>;
export type AgentTaskTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type AgentTaskRecord = Omit<typeof agentTasks.$inferSelect, "claimTokenHash">;
export type AgentWorkerPauseRecord = typeof agentWorkerPauses.$inferSelect;
export const WORKER_PAUSE_REASONS = ["usage_limit", "login_required"] as const;
export type WorkerPauseReason = (typeof WORKER_PAUSE_REASONS)[number];
export type AgentExecutionSettingsRecord = typeof agentExecutionSettings.$inferSelect;
export type AgentTaskClaim = { task: AgentTaskRecord; claimToken: string };
/** The pause that blocked a claim, read in the same transaction as the decision. */
export type AgentTaskClaimDecision = { claim: AgentTaskClaim | null; pause: { reason: string; pausedAt: Date } | null };

export type EnqueueAgentTaskInput = {
  requestId?: string | null;
  snapshotId?: string | null;
  parentTaskId?: string | null;
  kind: AgentTaskKind;
  executor?: AgentTaskExecutor;
  dedupeKey: string;
  payload?: AgentTaskPayload;
  maxAttempts?: number;
  availableAt?: Date;
  scheduledFor?: Date | null;
  externalRef?: string | null;
};

export type SearchTaskInput = {
  purpose: "search_now" | "scheduled_search";
  text?: string;
  scopeKey?: string;
  dedupeKey?: string;
  scheduledFor?: Date;
  payload?: AgentTaskPayload;
  executor?: AgentTaskExecutor;
  /** The sources this search reads, when not all the configured ones. */
  sources?: string[];
  /** Not claimable before this time (never sooner than the posting re-check hold). */
  availableAt?: Date;
};

const ACTIVE_TASK_STATUSES = ["queued", "running", "waiting_for_user"] as const;

// A CV tailoring request whose proposal (or no-change reason) is already saved
// stays answered whatever later happens to the task, so the role and Home never
// show a proposal and a failure for the same run.
const SAVED_OUTCOME = sql`(${requests.payload}->>'outcome') is not null`;
function requestStatusUnlessSaved(status: "open" | "in_progress" | "failed") {
  return sql`case when ${SAVED_OUTCOME} then 'answered'::request_status else ${status}::request_status end`;
}
function requestErrorUnlessSaved(error: string | null) {
  return sql`case when ${SAVED_OUTCOME} then null else ${error}::text end`;
}
/** Whether the request's result is already saved. No problem is then reported for its task: the owner was told the result is ready. */
async function outcomeSaved(store: AgentTaskTransaction, requestId: string | null) {
  if (!requestId) return false;
  const [saved] = await store.select({ id: requests.id }).from(requests).where(and(eq(requests.id, requestId), SAVED_OUTCOME)).limit(1);
  return Boolean(saved);
}
/** Leaves a published outcome's timestamp alone, so a late lifecycle write cannot make an old result look newest. */
function requestUpdatedUnlessSaved(now: Date) {
  return sql`case when ${SAVED_OUTCOME} then ${requests.updatedAt} else ${now.toISOString()}::timestamptz end`;
}
/**
 * A new search waits up to this long for the app's posting re-check (src/lib/posting-checks.ts),
 * so it starts from the checked list. The re-check releases it as soon as it ends; if that
 * run never finishes, the search still starts after the hold.
 */
export const SEARCH_POSTING_CHECK_HOLD_MS = 60_000;
const DEFAULT_EXECUTION_SETTINGS = {
  id: WORKSPACE_ID,
  searchExecutor: "unassigned",
  evaluationExecutor: "unassigned",
  searchSources: [],
  maxPages: 10,
  maxDetailFetches: 30,
  maxDurationSeconds: 1200,
} as const;

// Serializes one worker's claims with its pause and resume. Every path takes
// this lock before any row lock, so it cannot deadlock with task updates.
async function lockWorkerPauseState(tx: AgentTaskTransaction, workerId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`compass:worker-pause:${workerId}`}))`);
}

function publicTask(task: typeof agentTasks.$inferSelect): AgentTaskRecord {
  const { claimTokenHash, ...safe } = task;
  void claimTokenHash;
  return safe;
}

function throwRangeError(name: string, min: number, max: number): never {
  throw new Error(`${name} must be a whole number between ${min} and ${max}`);
}

function normalizeInteger(value: number, name: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) throwRangeError(name, min, max);
  return value;
}

async function inTransaction<T>(tx: AgentTaskTransaction | undefined, work: (store: AgentTaskTransaction) => Promise<T>) {
  if (tx) return work(tx);
  return getDb().transaction(work);
}

async function emitTaskEvent(
  tx: AgentTaskTransaction,
  actor: "owner" | "assistant" | "system",
  type: string,
  payload: Record<string, unknown>,
  message: string,
) {
  await tx.insert(eventsOutbox).values({ type, payload });
  await tx.insert(activityLog).values({ actor, type, payload, message });
}

async function readExecutionSettings(tx: AgentTaskTransaction): Promise<AgentExecutionSettingsRecord> {
  const [row] = await tx.select().from(agentExecutionSettings).where(eq(agentExecutionSettings.id, WORKSPACE_ID)).limit(1);
  if (!row) return { ...DEFAULT_EXECUTION_SETTINGS, searchSources: [...DEFAULT_EXECUTION_SETTINGS.searchSources], updatedAt: new Date(0) };
  // A stored executor this installation no longer offers runs on the default one.
  return { ...row, searchExecutor: supportedExecutor(row.searchExecutor), evaluationExecutor: supportedExecutor(row.evaluationExecutor) };
}

export async function getAgentExecutionSettings(tx?: AgentTaskTransaction) {
  return inTransaction(tx, readExecutionSettings);
}

export async function updateAgentExecutionSettings(
  patch: Partial<Pick<AgentExecutionSettingsRecord, "searchExecutor" | "evaluationExecutor" | "searchSources" | "maxPages" | "maxDetailFetches" | "maxDurationSeconds">>,
  tx?: AgentTaskTransaction,
) {
  return inTransaction(tx, async (store) => {
    const current = await readExecutionSettings(store);
    const searchSources = patch.searchSources
      ? [...new Set(patch.searchSources.map((source) => source.trim()).filter(Boolean))].slice(0, 20)
      : current.searchSources;
    const next = {
      searchExecutor: patch.searchExecutor ?? current.searchExecutor,
      evaluationExecutor: patch.evaluationExecutor ?? current.evaluationExecutor,
      searchSources,
      maxPages: patch.maxPages === undefined ? current.maxPages : normalizeInteger(patch.maxPages, "maxPages", 1, 1_000),
      maxDetailFetches: patch.maxDetailFetches === undefined ? current.maxDetailFetches : normalizeInteger(patch.maxDetailFetches, "maxDetailFetches", 0, 10_000),
      maxDurationSeconds: patch.maxDurationSeconds === undefined ? current.maxDurationSeconds : normalizeInteger(patch.maxDurationSeconds, "maxDurationSeconds", 1, 86_400),
      updatedAt: new Date(),
    };
    const [saved] = await store.insert(agentExecutionSettings).values({ id: WORKSPACE_ID, ...next }).onConflictDoUpdate({
      target: agentExecutionSettings.id,
      set: next,
    }).returning();
    return saved;
  });
}

async function enqueueAgentTaskInTransaction(tx: AgentTaskTransaction, input: EnqueueAgentTaskInput) {
  const maxAttempts = normalizeInteger(input.maxAttempts ?? 3, "maxAttempts", 1, 100);
  const [created] = await tx.insert(agentTasks).values({
    requestId: input.requestId ?? null,
    snapshotId: input.snapshotId ?? null,
    parentTaskId: input.parentTaskId ?? null,
    kind: input.kind,
    executor: input.executor ?? "unassigned",
    dedupeKey: input.dedupeKey,
    payload: input.payload ?? {},
    maxAttempts,
    availableAt: input.availableAt ?? new Date(),
    scheduledFor: input.scheduledFor ?? null,
    externalRef: input.externalRef ?? null,
  }).onConflictDoNothing({ target: agentTasks.dedupeKey }).returning();
  if (created) return { task: publicTask(created), created: true };
  const [existing] = await tx.select().from(agentTasks).where(eq(agentTasks.dedupeKey, input.dedupeKey)).limit(1);
  if (!existing) throw new Error("Task could not be enqueued");
  return { task: publicTask(existing), created: false };
}

export async function enqueueAgentTask(input: EnqueueAgentTaskInput, tx?: AgentTaskTransaction) {
  return inTransaction(tx, (store) => enqueueAgentTaskInTransaction(store, input));
}

export async function enqueueSearchTask(input: SearchTaskInput, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const [settingsRow, execution, workspace] = await Promise.all([
      store.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1).then((rows) => rows[0]),
      readExecutionSettings(store),
      getWorkspace(store),
    ]);
    assertSearchSourcesConfigured(execution.searchSources);
    const sources = input.sources ?? execution.searchSources;
    assertSearchSourcesConfigured(sources);
    const search = settingsFromRow(settingsRow);
    const executor = input.executor ?? execution.searchExecutor;
    assertSearchExecutorSources(executor, sources);
    const scopeKey = input.scopeKey ?? searchScopeKey(search, execution.searchSources);
    await store.execute(sql`select pg_advisory_xact_lock(hashtext(${`owner:agent-search:${scopeKey}`}))`);

    const [active] = await store.select().from(agentTasks).where(and(
      eq(agentTasks.kind, "search"),
      inArray(agentTasks.status, [...ACTIVE_TASK_STATUSES]),
      sql`${agentTasks.payload}->>'scopeKey' = ${scopeKey}`,
    )).orderBy(asc(agentTasks.createdAt)).limit(1);
    if (active) {
      const [request] = active.requestId
        ? await store.select().from(requests).where(eq(requests.id, active.requestId)).limit(1)
        : [];
      return { task: publicTask(active), request: request ?? null, created: false, coalesced: true };
    }

    const snapshot: SearchExecutionSnapshot = {
      candidateId: workspace.candidateId,
      purpose: input.purpose,
      scopeKey,
      searchSettings: search as unknown as Record<string, unknown>,
      sources,
      budgets: {
        maxPages: execution.maxPages,
        maxDetailFetches: execution.maxDetailFetches,
        maxDurationSeconds: execution.maxDurationSeconds,
      },
      execution: {
        executor,
        sources,
        maxPages: execution.maxPages,
        maxDetailFetches: execution.maxDetailFetches,
        maxDurationSeconds: execution.maxDurationSeconds,
      },
    };
    // The due Watchlist sites are frozen with the search, so a retry checks the same sites.
    const watchlist = sources.includes(WATCHLIST_SOURCE) ? { watchlist: await freezeDueWatchlistSites(store) } : {};
    const payload = { ...(input.payload ?? {}), ...snapshot, ...watchlist,
      browserBudgetsUsd: { ...DEFAULT_LINKEDIN_BROWSER_BUDGETS_USD }, browserSpendUsd: 0 };
    const [request] = await store.insert(requests).values({
      text: input.text ?? (input.purpose === "search_now" ? "Run a job search now" : "Run the scheduled job search"),
      purpose: input.purpose,
      payload,
    }).returning();
    const enqueued = await enqueueAgentTaskInTransaction(store, {
      requestId: request.id,
      kind: "search",
      executor,
      dedupeKey: input.dedupeKey ?? `${input.purpose}:${randomUUID()}`,
      payload,
      scheduledFor: input.scheduledFor,
      availableAt: new Date(Math.max(Date.now() + SEARCH_POSTING_CHECK_HOLD_MS, input.availableAt?.getTime() ?? 0)),
    });
    await emitTaskEvent(
      store,
      input.purpose === "search_now" ? "owner" : "system",
      "search_requested",
      { request_id: request.id, task_id: enqueued.task.id, purpose: input.purpose, scope_key: scopeKey },
      input.purpose === "search_now" ? "Queued a job search." : input.payload?.linkedinSitting === true ? "Queued a LinkedIn reading." : "Queued the scheduled job search.",
    );
    return { ...enqueued, request, coalesced: false };
  });
}

const NO_SEARCH_SOURCE = `Enable at least one search source in ${SETUP_PLACE} first`;

export function assertSearchSourcesConfigured(sources: readonly string[]) {
  if (!sources.length) throw new SearchRefusedError(NO_SEARCH_SOURCE);
}

/**
 * The task a failed request from before tasks gets when the owner retries it.
 * It is queued under today's Setup, whose search assistant may now be the direct
 * model API (a stored assistant this installation no longer offers falls back to
 * the first one listed). A search that worker cannot run is refused with the
 * reason, as queueing a new search is, instead of being queued for it. That
 * worker runs `public` alone, so for it a Setup with no source is refused too;
 * a question is not a search and is queued whatever the sources are.
 */
export function legacyRequestTask(
  request: { id: string; purpose: string; payload: Record<string, unknown> },
  execution: Pick<AgentExecutionSettingsRecord, "searchExecutor" | "searchSources" | "maxPages" | "maxDetailFetches" | "maxDurationSeconds">,
  candidateId: string,
): { refusal: string } | { input: EnqueueAgentTaskInput } {
  const kind = request.purpose === "question" ? "question" : "search";
  const refusal = kind !== "search" ? null
    : execution.searchExecutor === "api" && execution.searchSources.length === 0 ? NO_SEARCH_SOURCE
    : searchExecutorSourcesRefusal(execution.searchExecutor, execution.searchSources);
  if (refusal) return { refusal };
  return { input: {
    requestId: request.id, kind, executor: execution.searchExecutor, dedupeKey: `legacy-request:${request.id}`,
    payload: { ...request.payload, candidateId, sources: execution.searchSources, budgets: { maxPages: execution.maxPages, maxDetailFetches: execution.maxDetailFetches, maxDurationSeconds: execution.maxDurationSeconds } },
  } };
}

export async function enqueueQuestionTask(input: {
  text: string;
  jobId?: string | null;
  payload?: AgentTaskPayload;
  dedupeKey?: string;
  executor?: AgentTaskExecutor;
}, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const dedupeKey = input.dedupeKey ?? `question:${randomUUID()}`;
    await store.execute(sql`select pg_advisory_xact_lock(hashtext(${`owner:agent-task:${dedupeKey}`}))`);
    const [existing] = await store.select().from(agentTasks).where(eq(agentTasks.dedupeKey, dedupeKey)).limit(1);
    if (existing) {
      const [request] = existing.requestId ? await store.select().from(requests).where(eq(requests.id, existing.requestId)).limit(1) : [];
      return { task: publicTask(existing), request: request ?? null, created: false };
    }
    const [request] = await store.insert(requests).values({ text: input.text, jobId: input.jobId ?? null, purpose: "question", payload: input.payload ?? {} }).returning();
    const enqueued = await enqueueAgentTaskInTransaction(store, { requestId: request.id, kind: "question", executor: input.executor ?? "unassigned", dedupeKey, payload: input.payload });
    await emitTaskEvent(store, "owner", "request_created", { request_id: request.id, task_id: enqueued.task.id, text: input.text, job_id: input.jobId ?? null }, "Queued a question for an agent.");
    return { ...enqueued, request };
  });
}

/**
 * Queues one CV tailoring run for a role. The request row carries the role and the
 * waiting, failed and retry states; the task's payload names the CV to copy.
 */
export async function enqueueCvTailoringTask(input: {
  text: string;
  jobId: string;
  cvVariantId: string;
  payload?: AgentTaskPayload;
  executor?: AgentTaskExecutor;
}, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const payload = { ...(input.payload ?? {}), jobId: input.jobId, cvVariantId: input.cvVariantId };
    const [request] = await store.insert(requests).values({ text: input.text, jobId: input.jobId, purpose: CV_TAILORING_PURPOSE, payload }).returning();
    const enqueued = await enqueueAgentTaskInTransaction(store, { requestId: request.id, kind: "cv_tailor", executor: input.executor ?? "unassigned", dedupeKey: `cv-tailor:${request.id}`, payload });
    await emitTaskEvent(store, "owner", "request_created", { request_id: request.id, task_id: enqueued.task.id, text: input.text, job_id: input.jobId, purpose: CV_TAILORING_PURPOSE }, "Asked for CV changes for this role.");
    return { ...enqueued, request };
  });
}

/** The outcome the task tool recorded for a CV tailoring attempt, if any. */
export function cvTailoringOutcome(checkpoint: AgentTaskCheckpoint) {
  const value = jsonRecord(jsonRecord(checkpoint._server).cvTailoring);
  if (value.outcome === "proposed" && typeof value.tailoringId === "string") return { outcome: "proposed" as const, tailoringId: value.tailoringId, summary: typeof value.summary === "string" ? value.summary : "" };
  if (value.outcome === "no_changes" && typeof value.reason === "string") return { outcome: "no_changes" as const, reason: value.reason };
  return null;
}

export async function enqueueLinkedInEvaluationTask(input: {
  snapshotId: string;
  parentTaskId?: string | null;
  payload?: AgentTaskPayload;
  dedupeKey?: string;
  executor?: AgentTaskExecutor;
}, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const [execution, workspace] = await Promise.all([readExecutionSettings(store), getWorkspace(store)]);
    return enqueueAgentTaskInTransaction(store, {
      snapshotId: input.snapshotId,
      parentTaskId: input.parentTaskId,
      kind: "linkedin_evaluate",
      executor: input.executor ?? execution.evaluationExecutor,
      dedupeKey: input.dedupeKey ?? `linkedin-evaluate:${input.snapshotId}`,
      payload: { candidateId: workspace.candidateId, snapshotId: input.snapshotId, ...(input.payload ?? {}) },
    });
  });
}

/**
 * Ends the LinkedIn reading of a task attempt, if it has one: on the worker's
 * report, a failure, a wait, a cancellation or an expired lease. It takes the
 * reading lock before it writes anything. A reading whose record says it
 * stopped at a sign-in (a check, a sign-out, another account) signs the
 * connection out here, exactly as the worker's own word of it would have: that
 * word may never have arrived, and then this report is all there is.
 */
async function endLinkedinReading(
  tx: AgentTaskTransaction,
  task: Pick<typeof agentTasks.$inferSelect, "id" | "kind" | "attemptCount" | "payload">,
  outcome: Parameters<typeof closeLinkedinSession>[2],
  now: Date,
) {
  // A task that was given no reading takes no lock.
  if (task.kind !== "search" || !(await linkedinSessionFor(tx, task))) return null;
  await lockLinkedinReading(tx);
  const checkpoint = jsonRecord(outcome.checkpoint);
  const stageFinished = linkedinStageFinished({ ...task, checkpoint }) && !!checkpoint.public_search_remaining_budget;
  const settled = await closeLinkedinSession(tx, task, { ...outcome, stageFinished }, now);
  if (settled?.stopReason === "authentication_required") {
    const account = jsonRecord(task.payload.linkedinAccount);
    // Only the connection this reading was admitted with; a no-op when the worker's own word already signed it out.
    await markLinkedinSignedOut(tx, task.id, typeof account.connectedAt === "string" ? account.connectedAt : null, now);
  }
  return settled;
}

async function expireLeases(tx: AgentTaskTransaction, now: Date) {
  const expired = await tx.select().from(agentTasks).where(and(
    eq(agentTasks.status, "running"),
    lte(agentTasks.leaseExpiresAt, now),
  )).for("update", { skipLocked: true });
  // An expired search may end a reading and an expired sign-in ends its
  // session; both write the connection row. The reading lock comes first, as
  // in every transaction that does, so this one cannot hold the row while it
  // waits for the lock a planner holds.
  if (expired.some((task) => task.kind === "search" || task.kind === "linkedin_signin")) await lockLinkedinReading(tx);
  for (const task of expired) {
    // A LinkedIn reading that broke off is not started again by itself: it
    // counted as that sitting, and the app decides when LinkedIn is read next.
    const failed = task.attemptCount >= task.maxAttempts || await linkedinOnlySitting(tx, task);
    await endLinkedinReading(tx, task, { checkpoint: task.checkpoint, fallbackStop: "lease_expired" }, now);
    await tx.update(agentTasks).set({
      status: failed ? "failed" : "queued",
      claimedBy: null,
      claimTokenHash: null,
      leaseExpiresAt: null,
      availableAt: now,
      lastError: "Worker lease expired",
      updatedAt: now,
      completedAt: failed ? now : null,
    }).where(and(eq(agentTasks.id, task.id), eq(agentTasks.status, "running")));
    if (task.requestId) {
      await tx.update(requests).set(failed
        ? { status: requestStatusUnlessSaved("failed"), errorMd: requestErrorUnlessSaved("Worker lease expired"), updatedAt: requestUpdatedUnlessSaved(now) }
        : { status: requestStatusUnlessSaved("open"), errorMd: null, updatedAt: requestUpdatedUnlessSaved(now) }
      ).where(eq(requests.id, task.requestId));
    }
    await emitTaskEvent(tx, "system", failed ? "agent_task_failed" : "agent_task_retry_queued", { task_id: task.id, reason: "lease_expired" }, failed ? "An agent task failed after its final lease expired." : "Requeued an agent task after its worker lease expired.");
    if (failed) await finishWatchlistForTask(tx, task, now);
    if (failed) await finishWebSearchForTask(tx, task, now);
    if (failed && !(await outcomeSaved(tx, task.requestId))) await queueFailedTaskNotification(tx, task, "The worker stopped responding before it finished.");
    await endSigninForTask(tx, task, "failed", now);
  }
}

async function claimTask(store: AgentTaskTransaction, candidate: typeof agentTasks.$inferSelect, input: ClaimInput, leaseSeconds: number, changes: Partial<typeof agentTasks.$inferInsert> = {}): Promise<AgentTaskClaim | null> {
  const claimToken = randomBytes(32).toString("base64url");
  const grantedAt = input.now ?? new Date();
  const leaseExpiresAt = new Date(grantedAt.getTime() + leaseSeconds * 1_000);
  // The reading record of the attempt before stays on that reading's own row;
  // the worker that takes the task up again is not handed it, so it cannot
  // send it back as its own.
  const checkpoint = candidate.kind === "search" ? withoutStoredPace(changes.checkpoint ?? candidate.checkpoint) : changes.checkpoint;
  const [claimed] = await store.update(agentTasks).set({
    ...changes,
    ...(checkpoint ? { checkpoint } : {}),
    executor: candidate.executor,
    externalRef: null,
    status: "running",
    startedAt: grantedAt,
    attemptCount: candidate.attemptCount + 1,
    claimedBy: input.workerId,
    claimTokenHash: sha256OpaqueToken(claimToken),
    leaseExpiresAt,
    lastError: null,
    updatedAt: grantedAt,
  }).where(and(eq(agentTasks.id, candidate.id), eq(agentTasks.status, "queued"))).returning();
  if (!claimed) return null;
  if (claimed.requestId) await store.update(requests).set({ status: requestStatusUnlessSaved("in_progress"), errorMd: null, updatedAt: requestUpdatedUnlessSaved(grantedAt) }).where(eq(requests.id, claimed.requestId));
  await emitTaskEvent(store, input.executor === "hermes" ? "assistant" : "system", "agent_task_started", { task_id: claimed.id, kind: claimed.kind, executor: claimed.executor, attempt: claimed.attemptCount }, `Started ${claimed.kind.replaceAll("_", " ")} task.`);
  return { task: publicTask(claimed), claimToken };
}

/**
 * A LinkedIn sign-in is claimed before any other queued work, and only by a
 * worker that names the kind (so an older worker never receives one). It opens
 * no model, so a worker paused for its model provider can still take it.
 */
async function claimLinkedinSignin(store: AgentTaskTransaction, input: ClaimInput, leaseSeconds: number, now: Date): Promise<AgentTaskClaim | null> {
  if (!input.kinds?.includes("linkedin_signin")) return null;
  const candidates = await store.select().from(agentTasks).where(and(
    eq(agentTasks.status, "queued"),
    eq(agentTasks.kind, "linkedin_signin"),
    eq(agentTasks.executor, input.executor),
    lte(agentTasks.availableAt, now),
  )).orderBy(asc(agentTasks.createdAt)).limit(5).for("update", { skipLocked: true });
  if (!candidates.length) return null;
  // A sign-in and a reading use the same browser profile, so both are decided
  // under one lock, and the connection is read only once it is held.
  await lockLinkedinReading(store);
  const connection = await readLinkedinConnection(store);
  const profileInUse = await readingHoldsProfile(store, now);
  for (const candidate of candidates) {
    const stale = connection?.signinTaskId === candidate.id
      ? staleSigninOutcome(connection, candidate, now)
      : "cancelled";
    if (stale) {
      // Replaced by a newer request, or no worker opened it within its window.
      await store.update(agentTasks).set({ status: "cancelled", lastError: stale === "expired" ? "No worker opened the LinkedIn sign-in in time" : "Replaced by a newer LinkedIn sign-in", completedAt: now, updatedAt: now })
        .where(and(eq(agentTasks.id, candidate.id), eq(agentTasks.status, "queued")));
      await endLinkedinSignin(store, candidate.id, stale, now);
      continue;
    }
    // The sign-in waits while a reading is running, or while the browser of
    // one that ended without its worker's report may still be closing.
    if (profileInUse) return null;
    // A reading can stop the connection while this request waits in the queue.
    const mode = linkedinSigninMode(connection);
    const claimed = await claimTask(store, candidate, input, leaseSeconds, { payload: { ...candidate.payload, mode } });
    if (claimed) {
      const window = candidate.payload.windowSeconds;
      const windowSeconds = typeof window === "number" && Number.isInteger(window) && window > 0 && window <= 1_800 ? window : 1_800;
      // From the grant time the worker sees as startedAt, which bounds its allocation.
      const grantedAt = claimed.task.startedAt ?? now;
      await startSigninCleanup(store, candidate.id, signinCleanupDeadline(grantedAt, windowSeconds), grantedAt);
    }
    return claimed;
  }
  return null;
}

/** A planned reading is the daily one the app starts itself; Search now is the owner's own act. */
function readPurpose(payload: Record<string, unknown>): ReadPurpose {
  return payload.purpose === "search_now" ? "search_now" : "planned";
}

/** A search that reads LinkedIn and nothing else, with a sitting recorded for its current attempt. */
async function linkedinOnlySitting(tx: AgentTaskTransaction, task: typeof agentTasks.$inferSelect) {
  if (task.kind !== "search" || !Array.isArray(task.payload.sources) || task.payload.sources.length !== 1 || task.payload.sources[0] !== "linkedin") return false;
  return (await linkedinSessionFor(tx, task)) !== null;
}

/** A planned reading that waited this long past the start drawn for it is not started any more. */
const LINKEDIN_READ_STALE_MS = 2 * 60 * 60_000;

/**
 * A planned reading is checked again when a worker takes it. Since it was
 * queued, the schedule or LinkedIn as a source may have been switched off, or
 * it may have waited (for a worker that was down) into a day the schedule does
 * not run, or hours past the start drawn for it. Such a reading is dropped
 * quietly; the next tick plans a new one when one is due.
 */
async function plannedReadingNoLongerDue(store: AgentTaskTransaction, candidate: typeof agentTasks.$inferSelect, now: Date) {
  if (candidate.payload.linkedinSitting !== true) return false;
  const [settingsRow] = await store.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1);
  const execution = await readExecutionSettings(store);
  const { schedule } = settingsFromRow(settingsRow);
  if (!schedule.enabled || !execution.searchSources.includes("linkedin")) return true;
  if (!scheduleRunsOnDay(schedule, localDay(now, await ownerTimeZone(store)))) return true;
  return Boolean(candidate.scheduledFor && now.getTime() - candidate.scheduledFor.getTime() > LINKEDIN_READ_STALE_MS);
}

type SourcelessSearch = { reason: LinkedinSkip; detail: LinkedinSkipDetail | null; timeZone: string };
type AdmittedSearch = { payload: Record<string, unknown>; noSource: SourcelessSearch | null; sitting: { purpose: ReadPurpose; pace: LinkedinPace; grantedAt: Date } | null };

/**
 * Searches use LinkedIn only while the owner's account is connected, and only
 * as much and as often as the reading rules allow (src/lib/linkedin-pacing.ts).
 * A search claimed while LinkedIn may not be read runs its other sources and
 * opens no hosted browser; one with no other source is cancelled. A search that
 * may read LinkedIn is told how much in `linkedinPace`.
 */
async function admitSearchSources(store: AgentTaskTransaction, candidate: typeof agentTasks.$inferSelect, payload: Record<string, unknown>, clock: () => Date): Promise<AdmittedSearch> {
  if (candidate.kind !== "search") return { payload, noSource: null, sitting: null };
  // Start from the sources the search asked for, so a retry after the owner
  // reconnects reads LinkedIn again.
  const requested = requestedSearchSources(payload);
  if (!requested.includes("linkedin")) return { payload, noSource: null, sitting: null };
  // A reading and a sign-in use the same browser profile, so both are decided
  // under one lock. The connection is read only once it is held, and that one
  // read decides the sources, the reading rules and the budget check.
  await lockLinkedinReading(store);
  // The clock is read once the lock is held: the reading's time, and the end
  // of the owner's waking hours, count from the moment it is granted, not from
  // before a wait.
  const now = clock();
  const noLongerDue = await plannedReadingNoLongerDue(store, candidate, now);
  // LinkedIn is read only while it is one of the installation's search
  // sources, whatever a search asked for when it was queued: taking LinkedIn
  // out of the sources stops queued and retried searches reading it too.
  const sourceOff = !(await readExecutionSettings(store)).searchSources.includes("linkedin");
  const connection = await readLinkedinConnection(store);
  const admission = linkedinSearchAdmission(requested, connection);
  const { linkedinSkipped: _skipped, linkedinSkippedDetail: _detail, linkedinAccount: _account, linkedinPace: _pace, ...rest } = payload;
  void _skipped; void _detail; void _account; void _pace;
  const execution = rest.execution && typeof rest.execution === "object" && !Array.isArray(rest.execution)
    ? rest.execution as Record<string, unknown> : null;
  const forSources = (sources: string[]) => ({
    ...rest, requestedSources: requested, sources, ...(execution ? { execution: { ...execution, sources } } : {}),
  });
  if (candidate.attemptCount && requested.length > 1) {
    // Retrying the public stage cannot spend a second reading. A sign-in
    // stop is different: after reconnecting the listing must catch up.
    const [last] = await store.select().from(linkedinReadSessions).where(eq(linkedinReadSessions.taskId, candidate.id))
      .orderBy(desc(linkedinReadSessions.attempt)).limit(1);
    if (last?.stageFinished && last.stopReason !== "authentication_required") {
      const sources = requested.filter((source) => source !== "linkedin");
      return { payload: { ...forSources(sources), linkedinCompletedAttempt: last.attempt }, noSource: null, sitting: null };
    }
  }
  let skipped: LinkedinSkip | null = noLongerDue ? "plan_changed" : sourceOff ? "source_off" : admission.skipped;
  let detail: LinkedinSkipDetail | null = null;
  let sitting: AdmittedSearch["sitting"] = null;
  let timeZone = DEFAULT_TIME_ZONE;
  if (!skipped && connection) {
    const purpose = readPurpose(payload);
    const { decision, input } = await decideLinkedinRead(store, connection, purpose, now);
    timeZone = input.timeZone;
    if (decision.allowed) sitting = { purpose, pace: decision.pace, grantedAt: now };
    else {
      skipped = decision.reason;
      detail = decision.reason === "resting" ? { until: decision.until, cause: decision.cause }
        : decision.reason === "read_recently" ? { hours: decision.hours } : null;
    }
  }
  const sources = skipped ? requested.filter((source) => source !== "linkedin") : admission.sources;
  const base = forSources(sources);
  if (!skipped && sitting) {
    return { payload: { ...base, linkedinAccount: { expectedName: admission.expectedName, connectedAt: admission.connectedAt }, linkedinPace: sitting.pace }, noSource: null, sitting };
  }
  const reason = skipped ?? "not_connected";
  return {
    payload: { ...base, linkedinSkipped: reason, ...(detail ? { linkedinSkippedDetail: detail } : {}) },
    noSource: sources.length ? null : { reason, detail, timeZone },
    sitting: null,
  };
}

/** What the owner is told when a search is cancelled because LinkedIn was all it had to read. */
function sourcelessMessage(skipped: SourcelessSearch) {
  if (skipped.reason === "signed_out" || skipped.reason === "not_connected") return sourcelessSearchMessage(skipped.reason);
  return linkedinSkippedLabel(skipped.reason, skipped.detail, skipped.timeZone) ?? "LinkedIn skipped.";
}

/**
 * A search left with no source once LinkedIn is skipped is cancelled with that
 * reason; it opens no browser. Its payload keeps the reason and the sources it
 * asked for, so Activity says why and a retry reads LinkedIn once it may. A
 * reading the app planned itself asks nothing of the owner, so its request is
 * closed rather than shown as failed.
 */
async function cancelSourcelessSearch(store: AgentTaskTransaction, candidate: typeof agentTasks.$inferSelect, skipped: SourcelessSearch, now: Date) {
  const message = sourcelessMessage(skipped);
  await store.update(agentTasks).set({ status: "cancelled", payload: sourcelessSearchPayload(candidate.payload, skipped.reason, skipped.detail), lastError: message, completedAt: now, updatedAt: now })
    .where(and(eq(agentTasks.id, candidate.id), eq(agentTasks.status, "queued")));
  if (candidate.requestId && candidate.payload.linkedinSitting === true) {
    await store.update(requests).set({ status: "dismissed", errorMd: message, updatedAt: now }).where(eq(requests.id, candidate.requestId));
  } else if (candidate.requestId) await store.update(requests).set({ status: requestStatusUnlessSaved("failed"), errorMd: requestErrorUnlessSaved(message), updatedAt: requestUpdatedUnlessSaved(now) }).where(eq(requests.id, candidate.requestId));
  await emitTaskEvent(store, "system", "agent_task_cancelled", { task_id: candidate.id, reason: `linkedin_${skipped.reason}` }, message);
}

type ClaimInput = {
  workerId: string;
  executor: AgentWorkerExecutor;
  kinds?: AgentTaskKind[];
  leaseSeconds?: number;
  now?: Date;
};

export async function claimAgentTask(input: ClaimInput, tx?: AgentTaskTransaction): Promise<AgentTaskClaim | null> {
  return (await decideAgentTaskClaim(input, tx)).claim;
}

export const WORKER_CONTACT_TIMEOUT_MS = 1_500;

function sanitizedContactErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Za-z_]{1,32}$/.test(code)) return code;
    const cause = (error as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && /^[0-9A-Za-z_]{1,32}$/.test(causeCode)) return causeCode;
    }
  }
  return "unavailable";
}

/**
 * Best-effort, bounded recording of authenticated worker contact.
 * Runs in its own short transaction outside any caller transaction so contact
 * row locks or storage errors never block or fail worker operations.
 */
export async function recordWorkerContact(
  workerId: string,
  executor: AgentWorkerExecutor,
  now = new Date(),
  options: { timeoutMs?: number; db?: ReturnType<typeof getDb> } = {},
): Promise<boolean> {
  const timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? WORKER_CONTACT_TIMEOUT_MS, 5_000));
  const cutoff = new Date(now.getTime() - WORKER_CONTACT_THROTTLE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let operation: Promise<boolean>;
  try {
    const store = options.db ?? getDb();
    operation = store.transaction(async (tx) => {
      const timeoutSetting = String(timeoutMs);
      await tx.execute(sql`select set_config('statement_timeout', ${timeoutSetting}, true), set_config('lock_timeout', ${timeoutSetting}, true)`);
      // Lock-free read first so frequent calls inside the 60s throttle window
      // do not take a row lock on agent_worker_contacts.
      const [existing] = await tx
        .select({ executor: agentWorkerContacts.executor, lastSeenAt: agentWorkerContacts.lastSeenAt })
        .from(agentWorkerContacts)
        .where(eq(agentWorkerContacts.workerId, workerId))
        .limit(1);
      if (existing && existing.executor === executor && existing.lastSeenAt.getTime() > cutoff.getTime()) {
        return true;
      }
      await tx.insert(agentWorkerContacts).values({ workerId, executor, lastSeenAt: now }).onConflictDoUpdate({
        target: agentWorkerContacts.workerId,
        set: { executor, lastSeenAt: now },
        where: or(lte(agentWorkerContacts.lastSeenAt, cutoff), ne(agentWorkerContacts.executor, executor)),
      });
      return true;
    });
  } catch (error) {
    console.warn("[worker-contact] failed to record authenticated worker contact", {
      executor,
      code: sanitizedContactErrorCode(error),
    });
    return false;
  }
  // Attach a catch handler so a rejected operation after timeout never becomes unhandled.
  operation.catch(() => undefined);
  try {
    return await Promise.race([
      operation,
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(() => reject({ code: "timeout" }), timeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn("[worker-contact] failed to record authenticated worker contact", {
      executor,
      code: sanitizedContactErrorCode(error),
    });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function decideAgentTaskClaim(input: ClaimInput, tx?: AgentTaskTransaction): Promise<AgentTaskClaimDecision> {
  // Record contact in its own short, best-effort transaction before the claim
  // transaction takes the pause lock, so contact locks/errors cannot block or abort claims.
  if (!tx) await recordWorkerContact(input.workerId, input.executor, input.now ?? new Date());
  return inTransaction(tx, async (store) => {
    const leaseSeconds = normalizeInteger(input.leaseSeconds ?? 300, "leaseSeconds", 1, 86_400);
    // A paused worker receives nothing until the owner resumes it, so queued
    // work keeps waiting for the same executor instead of failing in turn.
    // The lock makes a concurrent claim with the same credential wait for a
    // pause that is being written.
    await lockWorkerPauseState(store, input.workerId);
    // Read the clock after the lock wait, so contention cannot use up the lease.
    const now = input.now ?? new Date();
    await expireLeases(store, now);
    const signin = await claimLinkedinSignin(store, input, leaseSeconds, now);
    if (signin) return { claim: signin, pause: null };
    const [pause] = await store.select({ reason: agentWorkerPauses.reason, pausedAt: agentWorkerPauses.pausedAt }).from(agentWorkerPauses)
      .where(eq(agentWorkerPauses.workerId, input.workerId)).limit(1);
    if (pause) return { claim: null, pause };
    let candidate: typeof agentTasks.$inferSelect | undefined;
    let retainedBrowserUsage: ReturnType<typeof retainLinkedinBrowserAttempts>;
    let sitting: AdmittedSearch["sitting"] = null;
    // Isolate an unsafe search retry without starving unrelated runnable work.
    while (true) {
      [candidate] = await store.select().from(agentTasks).where(and(
        eq(agentTasks.status, "queued"),
        lte(agentTasks.availableAt, now),
        eq(agentTasks.executor, input.executor),
        ne(agentTasks.kind, "linkedin_signin"),
        input.kinds ? inArray(agentTasks.kind, input.kinds) : notInArray(agentTasks.kind, [...OPT_IN_AGENT_TASK_KINDS]),
      )).orderBy(asc(agentTasks.availableAt), asc(agentTasks.createdAt)).limit(1).for("update", { skipLocked: true });
      if (!candidate) return { claim: null, pause: null };
      const holdForAccounting = async (error: unknown) => {
        const message = error instanceof Error ? error.message : "LinkedIn browser accounting needs verification";
        await store.update(agentTasks).set({ status: "waiting_for_user", lastError: message, updatedAt: now })
          .where(eq(agentTasks.id, candidate!.id));
        if (candidate!.requestId) await store.update(requests).set({ status: requestStatusUnlessSaved("open"), errorMd: requestErrorUnlessSaved(message), updatedAt: requestUpdatedUnlessSaved(now) })
          .where(eq(requests.id, candidate!.requestId));
        await emitTaskEvent(store, "system", "agent_task_waiting_for_user", { task_id: candidate!.id, kind: candidate!.kind }, message);
        if (!(await outcomeSaved(store, candidate!.requestId))) await queueWaitingTaskNotification(store, candidate!, message, false);
      };
      try {
        // Receipts are always verified here; the LinkedIn spend ceiling applies
        // only when this claim admits LinkedIn (checked after admission).
        retainedBrowserUsage = retainLinkedinBrowserAttempts(candidate, { enforceBudget: false });
      } catch (error) {
        await holdForAccounting(error);
        continue;
      }
      const admitted = await admitSearchSources(store, candidate, retainedBrowserUsage.payload, () => input.now ?? new Date());
      sitting = admitted.sitting;
      if (admitted.noSource) {
        await cancelSourcelessSearch(store, candidate, admitted.noSource, now);
        continue;
      }
      if (Array.isArray(admitted.payload.sources) && admitted.payload.sources.includes("linkedin")) {
        try {
          retainLinkedinBrowserAttempts(candidate);
        } catch (error) {
          await holdForAccounting(error);
          continue;
        }
      }
      retainedBrowserUsage = { ...retainedBrowserUsage, payload: admitted.payload };
      break;
    }
    const claim = await claimTask(store, candidate, input, leaseSeconds, retainedBrowserUsage);
    // The sitting is on the record from the moment the worker holds the task.
    if (claim && sitting) await openLinkedinSession(store, claim.task, sitting.purpose, sitting.pace, sitting.grantedAt);
    return { claim, pause: null };
  });
}

function activeGrantWhere(taskId: string, grant: AgentTaskGrant, now: Date) {
  return and(
    eq(agentTasks.id, taskId),
    eq(agentTasks.status, "running"),
    eq(agentTasks.claimedBy, grant.workerId),
    eq(agentTasks.claimTokenHash, sha256OpaqueToken(grant.claimToken)),
    gt(agentTasks.leaseExpiresAt, now),
  );
}

export async function renewAgentTaskLease(taskId: string, grant: AgentTaskGrant, leaseSeconds = 300, now = new Date(), tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    normalizeInteger(leaseSeconds, "leaseSeconds", 1, 86_400);
    // Lock first, then check on the database clock: a renewal that waited behind a completion
    // refused for its expired lease would otherwise revive that lease with its earlier time.
    const [current] = await store.select().from(agentTasks).where(activeGrantWhere(taskId, grant, now)).limit(1).for("update");
    if (!current) throw new Error("Task claim is invalid or expired");
    await assertLeaseStillLive(store, current);
    const [updated] = await store.update(agentTasks).set({ leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1_000), updatedAt: now }).where(activeGrantWhere(taskId, grant, now)).returning();
    if (!updated) throw new Error("Task claim is invalid or expired");
    return publicTask(updated);
  });
}

export async function updateAgentTaskProgress(taskId: string, grant: AgentTaskGrant, checkpoint: AgentTaskCheckpoint, now = new Date(), tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const [current] = await store.select().from(agentTasks).where(activeGrantWhere(taskId, grant, now)).limit(1).for("update");
    if (!current) throw new Error("Task claim is invalid or expired");
    // A reading's record is kept only in its reduced form, stamped with this attempt.
    if (current.kind === "search") checkpoint = withStoredPace(checkpoint, current.attemptCount);
    const mergedCheckpoint = mergeWorkerCheckpoint(current.checkpoint, current.kind === "search_review" ? reviewCheckpoint(checkpoint) : checkpoint);
    const [updated] = await store.update(agentTasks).set({ checkpoint: mergedCheckpoint, updatedAt: now }).where(activeGrantWhere(taskId, grant, now)).returning();
    if (!updated) throw new Error("Task claim is invalid or expired");
    // A search with other sources reports its LinkedIn stage's record here, before
    // the public stage starts: the sitting ends now, not when the whole search does.
    // Only what this call sent counts, never a record an earlier attempt left.
    if (updated.kind === "search" && paceFromTask(null, checkpoint, updated.attemptCount)) await endLinkedinReading(store, updated, { checkpoint, fallbackStop: "not_reported" }, now);
    return publicTask(updated);
  });
}

/** A search review needs no resumable worker state; keep only a fixed status category. */
function reviewCheckpoint(checkpoint: AgentTaskCheckpoint): AgentTaskCheckpoint {
  return typeof checkpoint.message === "string" ? { message: reviewWorkerText(checkpoint.message) } : {};
}

const RESPONSE_KEYS = ["responseMd", "summaryMd", "response", "summary"] as const;

/** What a finished task answered, in the text its request shows as the answer. */
export function requestResponse(result: AgentTaskResult) {
  for (const key of RESPONSE_KEYS) {
    if (typeof result[key] === "string" && result[key].trim()) return result[key];
  }
  return null;
}

/** A finished search's result as it is kept: its reading in reduced form, its answer without the web searches it made, and no word on what those covered, which the app decides itself. */
async function storedSearchResult(store: AgentTaskTransaction, task: Pick<typeof agentTasks.$inferSelect, "id" | "attemptCount">, sent: AgentTaskResult, webSearch: WebSearchEnd | undefined): Promise<AgentTaskResult> {
  const answer = await webSearchAnswer(store, task, webSearch);
  const result: AgentTaskResult = { ...withStoredPace(sent, task.attemptCount) };
  delete result.web_search_coverage;
  for (const key of RESPONSE_KEYS) if (typeof result[key] === "string") result[key] = answer(result[key]);
  const publicWeb = jsonRecord(result.public_web);
  if (typeof publicWeb.summary === "string") result.public_web = { ...publicWeb, summary: answer(publicWeb.summary) };
  return result;
}

export function isPartialSearchResult(result: AgentTaskResult | null | undefined) {
  if (!result) return false;
  return result.status === "partial" || [result.linkedin_coverage, result.web_search_coverage].some((coverage) => jsonRecord(coverage).complete === false);
}

export async function completeAgentTask(taskId: string, grant: AgentTaskGrant, result: AgentTaskResult, now = new Date(), tx?: AgentTaskTransaction, webSearch?: WebSearchEnd) {
  return inTransaction(tx, async (store) => {
    const grantHash = sha256OpaqueToken(grant.claimToken);
    const [current] = await store.select().from(agentTasks).where(activeGrantWhere(taskId, grant, now)).limit(1).for("update");
    if (!current) {
      const [existing] = await store.select().from(agentTasks).where(and(
        eq(agentTasks.id, taskId),
        eq(agentTasks.status, "succeeded"),
        eq(agentTasks.claimedBy, grant.workerId),
        eq(agentTasks.claimTokenHash, grantHash),
      )).limit(1);
      if (!existing) throw new Error("Task claim is invalid or expired");
      if (existing.kind === "search_review") {
        // The stored result is server-written, so compare the worker's original request instead.
        if (jsonRecord(existing.checkpoint._server).completionRequestHash !== stableJsonHash(result)) throw new Error("Task was already completed with a different result");
        return { task: publicTask(existing), replayed: true };
      }
      const replayResult = existing.kind === "search"
        ? {
            // Stored in its reduced form, so the same reduction is compared.
            ...await storedSearchResult(store, existing, result, webSearch),
            evaluation_pending: existing.result?.evaluation_pending ?? 0,
            evaluation_failed: existing.result?.evaluation_failed ?? 0,
            ...(existing.result && Object.hasOwn(existing.result, "linkedin_coverage") ? { linkedin_coverage: existing.result.linkedin_coverage } : {}),
            ...(existing.result && Object.hasOwn(existing.result, "linkedin_continuation") ? { linkedin_continuation: existing.result.linkedin_continuation } : {}),
            ...(existing.result && Object.hasOwn(existing.result, "watchlist_coverage") ? { watchlist_coverage: existing.result.watchlist_coverage } : {}),
            ...(existing.result && Object.hasOwn(existing.result, "web_search_coverage") ? { web_search_coverage: existing.result.web_search_coverage } : {}),
          }
        : existing.kind === "cv_tailor" ? { ...result, cv_tailoring: existing.result?.cv_tailoring } : result;
      if (existing.resultHash !== stableJsonHash(replayResult)) throw new Error("Task was already completed with a different result");
      return { task: publicTask(existing), replayed: true };
    }

    // A reading's record is kept only in its reduced form, stamped with this
    // attempt: nothing else a worker wrote into it reaches the task record.
    if (current.kind === "search") result = await storedSearchResult(store, current, result, webSearch);

    if (current.kind === "linkedin_evaluate") {
      if (!current.snapshotId) throw new Error("LinkedIn evaluation task has no snapshot");
      const [snapshot] = await store.select({ state: linkedinSnapshots.state, completedAt: linkedinSnapshots.completedAt })
        .from(linkedinSnapshots).where(eq(linkedinSnapshots.id, current.snapshotId)).limit(1);
      if (!snapshot || !isFreshTerminalLinkedInDecision(snapshot.state, snapshot.completedAt, current.createdAt)) {
        throw new Error("LinkedIn snapshot needs a fresh terminal evaluation before task completion");
      }
    }

    // finish_linkedin_signin records the outcome first. A completion without
    // one is a failed sign-in, never a success.
    if (current.kind === "linkedin_signin") {
      const connection = await readLinkedinConnection(store);
      if (connection?.signinTaskId !== current.id || connection.signinOutcome === null) {
        const task = await failAgentTask(taskId, grant, "The worker finished without reporting the LinkedIn sign-in.", { retryable: false, now }, store);
        await assertLeaseStillLive(store, current);
        return { task, replayed: false };
      }
    }
    if (current.kind === "search_review") await assertSearchReviewTaskDelivered(current, store);

    // Review tasks keep a server-written summary so CV text or answers repeated
    // by the model never reach task records or events.
    let storedResult: AgentTaskResult = current.kind === "search_review" ? await searchReviewTaskResult(current, result, store) : result;
    let tailoring: ReturnType<typeof cvTailoringOutcome> = null;
    if (current.kind === "cv_tailor") {
      tailoring = cvTailoringOutcome(current.checkpoint);
      // A run that ends without saving has produced nothing the owner can review.
      // Record it as a failed attempt now rather than leaving the lease to expire.
      if (!tailoring) {
        const task = await failAgentTask(taskId, grant, "The assistant finished without saving CV changes.", { retryable: true, now }, store);
        await assertLeaseStillLive(store, current);
        return { task, replayed: false };
      }
      storedResult = { ...result, cv_tailoring: tailoring };
    }
    if (current.kind === "search") {
      // The search settings row before the task's scan runs, the order a
      // reading's scan state takes them in, so neither waits on the other.
      const policy = linkedinCoverageApplies(current) ? await lockEffectiveSearchPolicy(store) : null;
      const [[counts], coverage] = await Promise.all([
        store.select({
          pending: sql<number>`count(*) filter (where ${agentTasks.status} in ('queued', 'running', 'waiting_for_user'))::int`,
          failed: sql<number>`count(*) filter (where ${agentTasks.status} in ('failed', 'cancelled'))::int`,
        }).from(agentTasks).where(and(eq(agentTasks.parentTaskId, current.id), eq(agentTasks.kind, "linkedin_evaluate"))),
        linkedinCoverageForTaskCompletion(current, store),
      ]);
      // The app, not the worker, says which Watchlist sites this search covered.
      const watchlistCoverage = await finishWatchlistForTask(store, current, now);
      // The same for its public web searches; the assistant's own claims do not count.
      await closeWebSearchReport(store, current, webSearch, now);
      const webSearchCoverage = await finishWebSearchForTask(store, current, now, "completed");
      storedResult = { ...result, evaluation_pending: counts?.pending ?? 0, evaluation_failed: counts?.failed ?? 0, ...(coverage ? { linkedin_coverage: coverage } : {}), ...(watchlistCoverage ? { watchlist_coverage: watchlistCoverage } : {}), ...(webSearchCoverage ? { web_search_coverage: webSearchCoverage } : {}) };
      if (coverage && policy) {
        const continuation = linkedinContinuation({ result, coverage, payload: current.payload, currentPolicyHash: policy.policyHash });
        // What a sitting left unread waits for the next one; no follow-up task is queued.
        if (continuation) storedResult = { ...storedResult, linkedin_continuation: continuation };
      }
    }
    const resultHash = stableJsonHash(storedResult);
    const [updated] = await store.update(agentTasks).set({
      status: "succeeded",
      ...(current.kind === "search_review" ? { checkpoint: { ...current.checkpoint, _server: { ...jsonRecord(current.checkpoint._server), completionRequestHash: stableJsonHash(result) } } } : {}),
      result: storedResult,
      resultHash,
      lastError: null,
      completedAt: now,
      updatedAt: now,
    }).where(activeGrantWhere(taskId, grant, now)).returning();
    if (!updated) throw new Error("Task claim is invalid or expired");
    await endLinkedinReading(store, updated, { result, checkpoint: updated.checkpoint, fallbackStop: "not_reported" }, now);
    const continuing = (storedResult.linkedin_continuation as { resume?: boolean } | undefined)?.resume === true;
    if (updated.requestId && tailoring) {
      // save_cv_tailoring already published the outcome to the request; leave its timestamps alone.
    } else if (updated.requestId) await store.update(requests).set({ status: continuing ? "in_progress" : "answered", responseMd: requestResponse(storedResult), errorMd: null, answeredAt: continuing ? null : now, updatedAt: now }).where(eq(requests.id, updated.requestId));
    const partialSearch = updated.kind === "search" && isPartialSearchResult(storedResult);
    await emitTaskEvent(
      store,
      updated.executor === "hermes" ? "assistant" : "system",
      "agent_task_succeeded",
      { task_id: updated.id, kind: updated.kind, request_id: updated.requestId, ...(partialSearch ? { partial: true } : {}) },
      continuing ? "Search chunk completed; collection will continue from its saved position." : partialSearch ? "Search finished with incomplete coverage." : `Completed ${updated.kind.replaceAll("_", " ")} task.`,
    );
    if (!continuing && updated.kind === "search" && updated.requestId) await queueSearchNotification(store, updated.requestId, now);
    if (updated.kind === "question" && updated.requestId) await queueAnswerNotification(store, updated.requestId);
    await assertLeaseStillLive(store, current);
    return { task: publicTask(updated), replayed: false };
  });
}

/**
 * Any step of a completion can wait on a row lock (a Watchlist site, the search policy, the
 * request), while its updates compare the lease with the time read on entry. So the last step
 * before a completion returns, after its last write, checks the lease once more on the database
 * clock: an attempt whose lease ran out meanwhile completes nothing, as the error rolls the
 * transaction back. The task row is locked from the first read, so its lease cannot have moved.
 */
async function assertLeaseStillLive(store: AgentTaskTransaction, current: { id: string; leaseExpiresAt: Date | null }) {
  const leaseExpiresAt = current.leaseExpiresAt?.toISOString() ?? null;
  const [lease] = await store.select({ live: sql<boolean>`coalesce(${leaseExpiresAt}::timestamptz > clock_timestamp(), false)` })
    .from(agentTasks).where(eq(agentTasks.id, current.id));
  if (!lease?.live) throw new Error("Task claim is invalid or expired");
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const SAFE_TRANSIENT_BROWSER_METHODS = new Set([
  "Target.getTargets", "Target.createTarget", "Target.attachToTarget", "Target.closeTarget",
  "Page.enable", "Page.navigate", "Network.enable", "Network.setExtraHTTPHeaders",
  "Emulation.setLocaleOverride", "Fetch.enable", "Fetch.failRequest", "Fetch.continueRequest",
  "Runtime.evaluate",
]);

function safeTransientBrowserFailure(result: Record<string, unknown>) {
  const usage = jsonRecord(result.browser_usage);
  const browserFailure = jsonRecord(usage.browserFailure);
  const resourceBlocking = jsonRecord(usage.resourceBlocking);
  const blockingFailure = jsonRecord(resourceBlocking.failure);
  const hasBrowserFailure = Object.keys(browserFailure).length > 0;
  const hasBlockingFailure = Object.keys(blockingFailure).length > 0;
  const safeBrowserFailure = !hasBrowserFailure || (
    Object.keys(browserFailure).length === 2
    && typeof browserFailure.method === "string"
    && SAFE_TRANSIENT_BROWSER_METHODS.has(browserFailure.method)
    && ["timeout", "connection_closed"].includes(String(browserFailure.category))
  );
  const safeBlockingFailure = !hasBlockingFailure || (
    Object.keys(blockingFailure).length === 3
    && ["Fetch.failRequest", "Fetch.continueRequest"].includes(String(blockingFailure.method))
    && ["timeout", "connection_closed"].includes(String(blockingFailure.category))
    && blockingFailure.cdpCode === null
  );
  return (hasBrowserFailure || hasBlockingFailure) && safeBrowserFailure && safeBlockingFailure;
}

function hasAuthenticationStop(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (Array.isArray(value)) return value.some((item) => hasAuthenticationStop(item, depth + 1));
  const record = jsonRecord(value);
  if (["block_reason", "stop_reason", "reason"].some((key) => record[key] === "authentication_required")) return true;
  if (["stops", "gaps"].some((key) => hasAuthenticationStop(record[key], depth + 1))) return true;
  return Object.values(jsonRecord(record.tracks)).some((track) => hasAuthenticationStop(track, depth + 1));
}

function linkedinBrowserFailureResult(task: typeof agentTasks.$inferSelect, checkpoint: AgentTaskCheckpoint) {
  if (task.kind !== "search" || !Array.isArray(task.payload.sources) || !task.payload.sources.includes("linkedin")) return null;
  const collection = jsonRecord(checkpoint.linkedin_collection);
  const result = jsonRecord(checkpoint.linkedin_collection_result);
  const stops = Array.isArray(collection.stops) ? collection.stops.map(jsonRecord) : [];
  if (collection.attempt !== task.attemptCount || collection.collected !== false
    || result.gap_recorded !== true || result.block_reason !== "browser_unavailable"
    || result.provider_blocked !== true
    || !stops.some((stop) => stop.reason === "browser_unavailable")
    || hasAuthenticationStop(collection) || hasAuthenticationStop(result)) return null;
  return result;
}

function recoveryCount(checkpoint: AgentTaskCheckpoint) {
  const recovery = jsonRecord(jsonRecord(checkpoint._server).linkedinFailureRecovery);
  if (Object.keys(recovery).length === 0) return 0;
  return recovery.schemaVersion === 1
    && Number.isSafeInteger(recovery.consecutiveNoProgress)
    && Number(recovery.consecutiveNoProgress) >= 0
    ? Number(recovery.consecutiveNoProgress) : null;
}

async function serverVerifiedLinkedinProgress(taskId: string, startedAt: Date, tx: AgentTaskTransaction) {
  const [[pages], [details]] = await Promise.all([
    tx.select({ count: sql<number>`count(distinct ${linkedinSearchPages.id})::int` })
      .from(linkedinSearchPages)
      .innerJoin(linkedinSearchRuns, eq(linkedinSearchPages.runId, linkedinSearchRuns.id))
      .where(and(eq(linkedinSearchRuns.taskId, taskId), gt(linkedinSearchPages.createdAt, startedAt))),
    tx.select({ count: sql<number>`count(distinct ${linkedinSearchDetails.linkedinJobId})::int` })
      .from(linkedinSearchDetails)
      .innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id))
      .where(and(eq(linkedinSearchRuns.taskId, taskId), eq(linkedinSearchDetails.status, "completed"),
        gt(linkedinSearchDetails.completedAt, startedAt))),
  ]);
  return { pages: pages?.count ?? 0, details: details?.count ?? 0 };
}

async function linkedinFailureRecovery(
  current: typeof agentTasks.$inferSelect,
  checkpoint: AgentTaskCheckpoint,
  now: Date,
  tx: AgentTaskTransaction,
) {
  const result = linkedinBrowserFailureResult(current, checkpoint);
  if (!result || !safeTransientBrowserFailure(result) || !current.startedAt) return null;
  const previousConsecutiveNoProgress = recoveryCount(checkpoint);
  if (previousConsecutiveNoProgress === null) return null;
  const policy = await lockEffectiveSearchPolicy(tx);
  const runs = await tx.select({
    policyHash: linkedinSearchRuns.policyHash,
    track: linkedinSearchRuns.track,
    mode: linkedinSearchRuns.mode,
  }).from(linkedinSearchRuns).where(and(eq(linkedinSearchRuns.taskId, current.id), eq(linkedinSearchRuns.attempt, current.attemptCount))).for("update");
  if (!runs.length || runs.some((run) => run.policyHash !== policy.policyHash
    || (run.track === "backfill" ? run.mode !== "bootstrap_30d" : run.mode !== "daily_1d" && run.mode !== LINKEDIN_EARLY_LOOK_MODE))) return null;
  // An early look for new roles during the first pass leaves the task in the first pass.
  const activePhase = runs.some((run) => run.track === "fresh" && run.mode === "daily_1d") ? "daily_1d" : "bootstrap_30d";
  const activeTrack = activePhase === "daily_1d" ? "fresh" : "backfill";
  const collection = jsonRecord(checkpoint.linkedin_collection);
  const stops = Array.isArray(collection.stops) ? collection.stops.map(jsonRecord) : [];
  if (result.active_phase !== activePhase || collection.activePhase !== activePhase
    || !stops.some((stop) => stop.track === activeTrack && stop.reason === "browser_unavailable")) return null;
  const oldLedger = jsonRecord(checkpoint._server).linkedinBrowserAttempts;
  const oldSessionCount = Array.isArray(oldLedger) ? oldLedger.length : 0;
  let retained: ReturnType<typeof retainLinkedinBrowserAttempts>;
  try {
    retained = retainLinkedinBrowserAttempts({ ...current, checkpoint, result: null }, { enforceBudget: false });
  } catch {
    return null;
  }
  const newLedger = jsonRecord(retained.checkpoint._server).linkedinBrowserAttempts;
  const usage = jsonRecord(result.browser_usage);
  if (!Array.isArray(newLedger) || newLedger.length !== oldSessionCount + 1) return null;
  const newest = jsonRecord(newLedger.at(-1));
  const newestUsage = jsonRecord(newest.browser_usage);
  if (newest.attempt !== current.attemptCount || newestUsage.id !== usage.id) return null;
  const progress = await serverVerifiedLinkedinProgress(current.id, current.startedAt, tx);
  const decision = linkedinFailureContinuation({
    attemptCount: current.attemptCount,
    maxAttempts: current.maxAttempts,
    previousConsecutiveNoProgress,
    newPageReceipts: progress.pages,
    newCompletedDetails: progress.details,
    totalSessions: newLedger.length,
  });
  const server = jsonRecord(retained.checkpoint._server);
  const budgetAvailable = linkedinBrowserBudgetAvailable(retained.payload, activePhase);
  return {
    ...decision,
    ...(budgetAvailable ? {} : {
      retry: false,
      extended: false,
      delaySeconds: 0,
      reason: "browser_budget" as const,
    }),
    payload: retained.payload,
    checkpoint: { ...retained.checkpoint, _server: { ...server, linkedinFailureRecovery: decision.state } },
    availableAt: new Date(now.getTime() + (budgetAvailable ? decision.delaySeconds : 0) * 1000),
  };
}

export async function failAgentTask(taskId: string, grant: AgentTaskGrant, error: string, options: { retryable?: boolean; availableAt?: Date; now?: Date; checkpoint?: AgentTaskCheckpoint; webSearch?: WebSearchEnd } = {}, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const now = options.now ?? new Date();
    const [current] = await store.select().from(agentTasks).where(activeGrantWhere(taskId, grant, now)).limit(1).for("update");
    if (!current) throw new Error("Task claim is invalid or expired");
    if (current.kind === "search_review") {
      error = reviewWorkerText(error);
      options = { ...options, checkpoint: {} };
    }
    if (current.kind === "search") error = (await webSearchAnswer(store, current, options.webSearch))(error);
    let retry = options.retryable !== false && current.attemptCount < current.maxAttempts;
    // A reading's record is kept only in its reduced form, stamped with this attempt.
    const sent = current.kind === "search" ? withStoredPace(options.checkpoint ?? {}, current.attemptCount) : options.checkpoint ?? {};
    let checkpoint = mergeWorkerCheckpoint(current.checkpoint, sent);
    let payload = current.payload;
    let maxAttempts = current.maxAttempts;
    let availableAt = options.availableAt ?? now;
    const browserFailure = linkedinBrowserFailureResult(current, checkpoint);
    if (browserFailure && options.retryable === true) {
      const recovery = await linkedinFailureRecovery(current, checkpoint, now, store);
      retry = recovery?.retry === true;
      if (recovery) {
        checkpoint = recovery.checkpoint;
        payload = recovery.payload;
        availableAt = options.availableAt && options.availableAt > recovery.availableAt
          ? options.availableAt : recovery.availableAt;
        if (recovery.extended) maxAttempts = Math.max(maxAttempts, current.attemptCount + 1);
      }
    }
    // A LinkedIn reading that broke off is not started again by itself: it
    // counted as that sitting, and the app decides when LinkedIn is read next.
    // A search with other sources is tried again, and its next claim leaves
    // LinkedIn out unless the reading rules allow another sitting.
    if (retry && await linkedinOnlySitting(store, current)) {
      retry = false;
      maxAttempts = current.maxAttempts;
    }
    await endLinkedinReading(store, current, { checkpoint, fallbackStop: "not_reported" }, now);
    const [updated] = await store.update(agentTasks).set({
      status: retry ? "queued" : "failed",
      payload,
      checkpoint,
      maxAttempts,
      claimedBy: null,
      claimTokenHash: null,
      leaseExpiresAt: null,
      availableAt,
      lastError: error,
      completedAt: retry ? null : now,
      updatedAt: now,
    }).where(activeGrantWhere(taskId, grant, now)).returning();
    if (!updated) throw new Error("Task claim is invalid or expired");
    await closeWebSearchReport(store, updated, options.webSearch, now);
    // A search that stops for good leaves its unchecked Watchlist sites and web searches marked as such.
    if (!retry) await finishWatchlistForTask(store, updated, now);
    if (!retry) await finishWebSearchForTask(store, updated, now);
    if (!retry) await endSigninForTask(store, updated, "failed", now);
    if (updated.requestId) await store.update(requests).set(retry
      ? { status: requestStatusUnlessSaved("open"), errorMd: null, updatedAt: requestUpdatedUnlessSaved(now) }
      : { status: requestStatusUnlessSaved("failed"), errorMd: requestErrorUnlessSaved(error), updatedAt: requestUpdatedUnlessSaved(now) }
    ).where(eq(requests.id, updated.requestId));
    const recovery = jsonRecord(jsonRecord(checkpoint._server).linkedinFailureRecovery);
    await emitTaskEvent(store, updated.executor === "hermes" ? "assistant" : "system", retry ? "agent_task_retry_queued" : "agent_task_failed", {
      task_id: updated.id, kind: updated.kind, error, retry,
      ...(recovery.schemaVersion === 1 ? { linkedin_failure_recovery: {
        consecutive_no_progress: recovery.consecutiveNoProgress,
        total_sessions: recovery.totalSessions,
      } } : {}),
    }, retry ? `Queued ${updated.kind.replaceAll("_", " ")} task for another attempt.` : `${updated.kind.replaceAll("_", " ")} task failed.`);
    if (!retry && !(await outcomeSaved(store, updated.requestId))) await queueFailedTaskNotification(store, updated, error);
    // As for a completion: an attempt whose lease ran out while this waited on a lock settles no report.
    if (current.kind === "search") await assertLeaseStillLive(store, current);
    return publicTask(updated);
  });
}

export async function waitAgentTaskForUser(taskId: string, grant: AgentTaskGrant, checkpoint: AgentTaskCheckpoint, nowOverride?: Date, tx?: AgentTaskTransaction, options: { pauseWorker?: WorkerPauseReason; webSearch?: WebSearchEnd } = {}) {
  return inTransaction(tx, async (store) => {
    if (options.pauseWorker) await lockWorkerPauseState(store, grant.workerId);
    const [current] = await store.select().from(agentTasks).where(activeGrantWhere(taskId, grant, nowOverride ?? new Date())).limit(1).for("update");
    if (!current) throw new Error("Task claim is invalid or expired");
    // Both locks can wait, and PostgreSQL rechecks a released row against the
    // time read before the wait. Check the lease again once both are held, so a
    // grant that expired meanwhile cannot hold the task or pause the worker.
    const now = nowOverride ?? new Date();
    if (!current.leaseExpiresAt || current.leaseExpiresAt <= now) throw new Error("Task claim is invalid or expired");
    // A reading's record is kept only in its reduced form, stamped with this attempt.
    if (current.kind === "search") {
      checkpoint = withStoredPace(checkpoint, current.attemptCount);
      if (typeof checkpoint.message === "string") checkpoint = { ...checkpoint, message: (await webSearchAnswer(store, current, options.webSearch))(checkpoint.message) };
    }
    const mergedCheckpoint = mergeWorkerCheckpoint(current.checkpoint, current.kind === "search_review" ? reviewCheckpoint(checkpoint) : checkpoint);
    const [updated] = await store.update(agentTasks).set({
      status: "waiting_for_user",
      checkpoint: mergedCheckpoint,
      claimedBy: null,
      claimTokenHash: null,
      leaseExpiresAt: null,
      updatedAt: now,
    }).where(activeGrantWhere(taskId, grant, now)).returning();
    if (!updated) throw new Error("Task claim is invalid or expired");
    await closeWebSearchReport(store, updated, options.webSearch, now);
    await endSigninForTask(store, updated, "failed", now);
    await endLinkedinReading(store, updated, { checkpoint: mergedCheckpoint, fallbackStop: "not_reported" }, now);
    if (updated.requestId) await store.update(requests).set({ status: requestStatusUnlessSaved("open"), updatedAt: requestUpdatedUnlessSaved(now) }).where(eq(requests.id, updated.requestId));
    await emitTaskEvent(store, updated.executor === "hermes" ? "assistant" : "system", "agent_task_waiting_for_user", { task_id: updated.id, kind: updated.kind }, `${updated.kind.replaceAll("_", " ")} task needs input.`);
    if (options.pauseWorker) {
      // Same transaction as the held task: the worker's next claim already sees it.
      await store.insert(agentWorkerPauses).values({ workerId: grant.workerId, executor: updated.executor, reason: options.pauseWorker, taskId: updated.id, pausedAt: now })
        .onConflictDoUpdate({ target: agentWorkerPauses.workerId, set: { executor: updated.executor, reason: options.pauseWorker, taskId: updated.id, pausedAt: now } });
      await emitTaskEvent(store, "system", "agent_worker_paused", { worker_id: grant.workerId, executor: updated.executor, reason: options.pauseWorker, task_id: updated.id },
        `Paused the ${executorLabel(updated.executor)} worker: ${pauseReasonLabel(options.pauseWorker)}. It takes no new tasks until you resume it.`);
      // The pause is the problem to report; the task it holds is part of it.
      await queuePausedWorkerNotification(store, { workerId: grant.workerId, reason: options.pauseWorker, pausedAt: now });
    } else {
      const { message } = mergedCheckpoint as Record<string, unknown>;
      if (!(await outcomeSaved(store, updated.requestId))) await queueWaitingTaskNotification(store, updated, typeof message === "string" ? message : "", hasAuthenticationStop(mergedCheckpoint));
    }
    // As for a completion: an attempt whose lease ran out while this waited on a lock settles nothing.
    if (current.kind === "search") await assertLeaseStillLive(store, current);
    return publicTask(updated);
  });
}

function executorLabel(executor: string) {
  return executor === "api" ? "API" : executor === "codex" ? "Codex" : executor === "hermes" ? "Hermes" : "agent";
}

export function pauseReasonLabel(reason: string) {
  return reason === "usage_limit" ? "its subscription usage limit was reached"
    : reason === "login_required" ? "its sign-in is missing or expired"
      : "it needs attention";
}

export async function listAgentWorkerPauses(tx?: AgentTaskTransaction) {
  return inTransaction(tx, (store) => store.select().from(agentWorkerPauses).orderBy(asc(agentWorkerPauses.pausedAt)));
}

export async function resumeAgentWorker(workerId: string, tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    await lockWorkerPauseState(store, workerId);
    const [removed] = await store.delete(agentWorkerPauses).where(eq(agentWorkerPauses.workerId, workerId)).returning();
    if (!removed) throw new Error("This worker is not paused");
    await emitTaskEvent(store, "owner", "agent_worker_resumed", { worker_id: removed.workerId, executor: removed.executor, reason: removed.reason },
      `Resumed the ${executorLabel(removed.executor)} worker. Retry any task it left waiting.`);
    return removed;
  });
}

/** PostgreSQL errors carry a SQLSTATE code; the app's own refusals do not. */
function isDatabaseError(error: unknown) {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code ?? (error as { cause?: { code?: unknown } }).cause?.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}

/**
 * The job seeker's Resume after a subscription usage limit: in one
 * transaction, lift every usage-limit pause and requeue the task each pause
 * held, so the held work runs without a separate retry. A missing sign-in is
 * not lifted here; only the operator can fix it. A held task that can no
 * longer be retried (already requeued, cancelled, superseded, its request
 * dismissed, or refused by retry checks such as LinkedIn browser accounting)
 * stays held for the operator; the other pauses are still lifted.
 */
export async function resumeAfterUsageLimit(now = new Date(), tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const pauses = await store.select({ workerId: agentWorkerPauses.workerId }).from(agentWorkerPauses).where(eq(agentWorkerPauses.reason, "usage_limit"));
    // Take every worker lock first, in one stable order, so two Resume
    // requests cannot each hold one worker and wait for the other.
    const workerIds = [...new Set(pauses.map((pause) => pause.workerId))].sort();
    for (const workerId of workerIds) await lockWorkerPauseState(store, workerId);
    const resumed: Array<{ workerId: string; retriedTaskId: string | null }> = [];
    for (const workerId of workerIds) {
      // Recheck under the lock: the pause may have been lifted or changed reason meanwhile.
      const [removed] = await store.delete(agentWorkerPauses)
        .where(and(eq(agentWorkerPauses.workerId, workerId), eq(agentWorkerPauses.reason, "usage_limit")))
        .returning();
      if (!removed) continue;
      let retriedTaskId: string | null = null;
      if (removed.taskId) {
        const [held] = await store.select().from(agentTasks).where(eq(agentTasks.id, removed.taskId)).limit(1).for("update");
        const [request] = held?.requestId
          ? await store.select({ status: requests.status }).from(requests).where(eq(requests.id, held.requestId)).limit(1)
          : [];
        if (held && held.status === "waiting_for_user" && !isSupersededAgentTaskCheckpoint(held.checkpoint, held.id) && request?.status !== "dismissed") {
          try {
            // A savepoint: a refused retry leaves this task held without undoing the other resumes.
            retriedTaskId = (await store.transaction((savepoint) => retryAgentTask(held.id, now, savepoint))).id;
          } catch (error) {
            // Retry rules refuse with a plain Error (for example unconfirmed
            // LinkedIn browser usage): leave that task held. A database error
            // (lock timeout, lost connection) undoes the whole Resume instead.
            if (isDatabaseError(error)) throw error;
            retriedTaskId = null;
          }
        }
      }
      await emitTaskEvent(store, "owner", "agent_worker_resumed", { worker_id: removed.workerId, executor: removed.executor, reason: removed.reason, retried_task_id: retriedTaskId },
        retriedTaskId
          ? `Resumed the ${executorLabel(removed.executor)} worker after its usage limit and requeued its held task.`
          : `Resumed the ${executorLabel(removed.executor)} worker after its usage limit.`);
      resumed.push({ workerId: removed.workerId, retriedTaskId });
    }
    if (!resumed.length) throw new Error("The assistant is not paused at its usage limit");
    return resumed;
  });
}

export async function cancelAgentTask(taskId: string, reason = CANCELLED_BY_ASSISTANT, now = new Date(), tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const [before] = await store.select({ id: agentTasks.id, kind: agentTasks.kind, status: agentTasks.status, startedAt: agentTasks.startedAt, leaseExpiresAt: agentTasks.leaseExpiresAt, attemptCount: agentTasks.attemptCount, checkpoint: agentTasks.checkpoint, payload: agentTasks.payload })
      .from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1).for("update");
    const [updated] = await store.update(agentTasks).set({ status: "cancelled", claimedBy: null, claimTokenHash: null, leaseExpiresAt: null, lastError: reason, completedAt: now, updatedAt: now }).where(and(eq(agentTasks.id, taskId), inArray(agentTasks.status, [...ACTIVE_TASK_STATUSES]))).returning();
    if (!updated) throw new Error("Only an active task can be cancelled");
    await finishWatchlistForTask(store, updated, now);
    await finishWebSearchForTask(store, updated, now);
    await endSigninForTask(store, updated, "cancelled", now);
    if (before) await cancelSigninCleanup(store, before, now);
    // A reading the owner cancels still counted: its worker may have opened pages.
    if (before?.status === "running") await endLinkedinReading(store, before, { checkpoint: before.checkpoint, fallbackStop: "cancelled" }, now);
    if (updated.requestId) await store.update(requests).set({ status: requestStatusUnlessSaved("failed"), errorMd: requestErrorUnlessSaved(reason), updatedAt: requestUpdatedUnlessSaved(now) }).where(eq(requests.id, updated.requestId));
    await emitTaskEvent(store, "owner", "agent_task_cancelled", { task_id: updated.id, reason }, `Cancelled ${updated.kind.replaceAll("_", " ")} task.`);
    // The job seeker's timeline leaves out task bookkeeping, but it says a search was queued, so it also says it was stopped.
    if (updated.kind === "search") await store.insert(activityLog).values({ actor: "owner", type: "search_cancelled", payload: { task_id: updated.id }, message: "Cancelled a job search." });
    return publicTask(updated);
  });
}

export async function retryAgentTask(taskId: string, now = new Date(), tx?: AgentTaskTransaction) {
  return inTransaction(tx, async (store) => {
    const retryableStatuses = ["failed", "waiting_for_user", "cancelled"] as const;
    const [current] = await store.select().from(agentTasks).where(and(
      eq(agentTasks.id, taskId),
      inArray(agentTasks.status, [...retryableStatuses]),
    )).limit(1).for("update");
    if (!current) throw new Error("Only a failed, cancelled or waiting task can be retried");
    if (current.kind === "search_review") await assertSearchReviewTaskRetryable(current, store);
    if (current.kind === "linkedin_signin") throw new Error("Start a new LinkedIn sign-in from Settings → Search");
    // CV tailoring obeys one run per role whichever screen retries it. Lock order
    // matches the worker's save: task row, then role lock, then request row.
    if (current.kind === "cv_tailor" && typeof current.payload.jobId === "string") {
      await lockRoleTailoring(store, current.payload.jobId);
      const blocker = await roleTailoringBlocker(store, current.payload.jobId, { requestId: current.requestId });
      if (blocker) throw new Error(`${blocker}; this run cannot be retried`);
    }
    if (isSupersededAgentTaskCheckpoint(current.checkpoint, current.id)) {
      throw new Error("This task was superseded and cannot be retried; start a new search under the current settings");
    }
    if (current.kind !== "cv_tailor" && current.requestId) {
      // An old "Tailor my CV" request ran as a question. Retrying that question
      // would bypass tailoring; the request's own Retry starts a tailoring run.
      const [request] = await store.select({ purpose: requests.purpose }).from(requests).where(eq(requests.id, current.requestId)).limit(1);
      if (request?.purpose === CV_TAILORING_PURPOSE) throw new Error("This task was superseded by CV tailoring; retry the request from the role or Home");
    }
    // Receipts are verified here; the spend ceiling is checked at the next claim,
    // and only if that claim admits LinkedIn (a signed-out retry runs public sources).
    const retainedBrowserUsage = retainLinkedinBrowserAttempts(current, { enforceBudget: false });
    // The previous attempt's status line (for example why it waited) no longer
    // describes a requeued task. Durable resumable state is kept.
    const { message: previousMessage, ...retainedCheckpoint } = retainedBrowserUsage.checkpoint;
    void previousMessage;
    const [updated] = await store.update(agentTasks).set({
      // Why an earlier attempt left LinkedIn out is dropped too: the next claim reads the connection again.
      payload: payloadForRetry(retainedBrowserUsage.payload),
      checkpoint: retainedCheckpoint,
      status: "queued",
      maxAttempts: sql`${agentTasks.attemptCount} + 3`,
      claimedBy: null,
      claimTokenHash: null,
      leaseExpiresAt: null,
      availableAt: now,
      lastError: null,
      completedAt: null,
      updatedAt: now,
    }).where(and(
      eq(agentTasks.id, current.id),
      eq(agentTasks.status, current.status),
      eq(agentTasks.attemptCount, current.attemptCount),
    )).returning();
    if (!updated) throw new Error("Task changed before it could be retried");
    if (updated.requestId) {
      // A dismissed request closes the retry route; the guarded update also loses a race with dismissal.
      const [reopened] = await store.update(requests).set({ status: requestStatusUnlessSaved("open"), errorMd: null, updatedAt: requestUpdatedUnlessSaved(now) })
        .where(and(eq(requests.id, updated.requestId), ne(requests.status, "dismissed"))).returning({ id: requests.id });
      if (!reopened) throw new Error("This request was dismissed, so its task cannot be retried");
    }
    await emitTaskEvent(store, "owner", "agent_task_retried", { task_id: updated.id }, `Retried ${updated.kind.replaceAll("_", " ")} task.`);
    return publicTask(updated);
  });
}

export async function runScheduledSearchTick(now = new Date(), tx?: AgentTaskTransaction): Promise<{
  due: boolean;
  created: boolean;
  coalesced: boolean;
  occurrenceKey?: string;
  task?: AgentTaskRecord;
}> {
  return inTransaction(tx, async (store) => {
    const [[settingsRow], [preference]] = await Promise.all([
      store.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1),
      store.select({ timeZone: notificationPreferences.timeZone }).from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1),
    ]);
    const settings = settingsFromRow(settingsRow);
    const timeZone = preference?.timeZone && isValidTimeZone(preference.timeZone) ? preference.timeZone : DEFAULT_TIME_ZONE;
    const occurrence = getDueScheduleOccurrence(settings.schedule, timeZone, now);
    if (!occurrence) return { due: false, created: false, coalesced: false };

    await store.execute(sql`select pg_advisory_xact_lock(hashtext(${occurrence.occurrenceKey}))`);
    const [consumed] = await store.select().from(agentScheduleOccurrences).where(eq(agentScheduleOccurrences.occurrenceKey, occurrence.occurrenceKey)).limit(1);
    if (consumed) {
      const [task] = await store.select().from(agentTasks).where(eq(agentTasks.id, consumed.taskId)).limit(1);
      return { due: true, created: false, coalesced: false, occurrenceKey: occurrence.occurrenceKey, task: task ? publicTask(task) : undefined };
    }

    // LinkedIn is not read at the scheduled time: it has its own start, at a
    // different time each day (runLinkedinReadTick). The scope key still names
    // every configured source, so a Search now joins this search as before.
    const execution = await readExecutionSettings(store);
    const sources = execution.searchSources.filter((source) => source !== "linkedin");
    if (execution.searchSources.length && !sources.length) {
      return { due: true, created: false, coalesced: false, occurrenceKey: occurrence.occurrenceKey };
    }
    const queued = await enqueueSearchTask({
      purpose: "scheduled_search",
      scheduledFor: now,
      dedupeKey: occurrence.occurrenceKey,
      payload: { scheduleOccurrence: occurrence },
      sources,
    }, store);
    await store.insert(agentScheduleOccurrences).values({ occurrenceKey: occurrence.occurrenceKey, localDate: occurrence.localDate, taskId: queued.task.id });
    await emitTaskEvent(store, "system", "scheduled_search_occurrence", { occurrence_key: occurrence.occurrenceKey, task_id: queued.task.id, coalesced: queued.coalesced, scheduled_local_time: occurrence.scheduledLocalTime }, queued.coalesced ? "The scheduled search joined an active search." : "Recorded today’s scheduled search.");
    return { due: true, created: queued.created, coalesced: queued.coalesced, occurrenceKey: occurrence.occurrenceKey, task: queued.task };
  });
}

/** A planned reading is queued this long before its drawn start, so the start is the drawn minute and not the scheduler's own. */
const LINKEDIN_READ_QUEUE_AHEAD_MS = 20 * 60_000;

export type LinkedinReadTick = { state: "off" | "not_connected" | "queued" | "planned"; created: boolean };

/**
 * Plans the day's LinkedIn reading, on each scheduler tick. LinkedIn is read
 * on the days the owner's search schedule runs, but not at its time: each
 * reading starts at a time drawn at random inside her waking hours, so no two
 * days start alike. The drawn time is kept until it is used. Whether the
 * reading may happen at all is decided again when a worker claims it.
 * `random` returns a number from 0 up to 1.
 */
export async function runLinkedinReadTick(now = new Date(), random: () => number = Math.random, tx?: AgentTaskTransaction): Promise<LinkedinReadTick> {
  return inTransaction(tx, async (store) => {
    const [settingsRow] = await store.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1);
    const execution = await readExecutionSettings(store);
    const search = settingsFromRow(settingsRow);
    if (!search.schedule.enabled || !execution.searchSources.includes("linkedin")) return { state: "off", created: false };
    await lockLinkedinReading(store);
    const connection = await readLinkedinConnection(store);
    if (!connection || !linkedinReadable(connection)) {
      // Nothing is planned while she is signed out, or while her sign-in is one
      // from before readings were paced; the next sign-in draws a new start.
      await clearPlannedLinkedinRead(store, now);
      return { state: "not_connected", created: false };
    }
    const [waiting] = await store.select({ id: agentTasks.id }).from(agentTasks).where(and(
      eq(agentTasks.kind, "search"),
      inArray(agentTasks.status, [...ACTIVE_TASK_STATUSES]),
      sql`${agentTasks.payload}->>'linkedinSitting' = 'true'`,
    )).limit(1);
    if (waiting) return { state: "queued", created: false };

    const pacing = linkedinPacingSettings();
    const input = await readPacingInput(store, connection, now);
    const dayAllowed = (day: string) => scheduleRunsOnDay(search.schedule, day);
    let slot = await plannedLinkedinReadTime(store, connection, input, { random, dayAllowed, settings: pacing });
    if (slot.getTime() - now.getTime() > LINKEDIN_READ_QUEUE_AHEAD_MS) return { state: "planned", created: false };
    // A reading is queued only if the rules would allow it at its start, so a
    // start they refuse is never queued for a worker to turn down.
    const refusedAt = (start: Date) => {
      const at = start > now ? start : now;
      const sameDay = localDay(at, input.timeZone) === localDay(now, input.timeZone);
      const then: PacingInput = sameDay ? { ...input, now: at }
        : { ...input, now: at, today: [], lastBeforeToday: input.today.at(-1) ?? input.lastBeforeToday ?? null };
      const decision = linkedinReadDecision(pacing, then, "planned");
      return decision.allowed ? null : decision.reason;
    };
    // A start that came and went with no tick to use it (the scheduler was
    // down), or that the rules no longer allow, is drawn again.
    const local = zonedDateParts(slot, input.timeZone);
    const stale = now.getTime() - slot.getTime() > LINKEDIN_READ_STALE_MS || !dayAllowed(local.date);
    const refused = stale ? null : refusedAt(slot);
    // The browser profile is in use (a reading, a sign-in, or a browser that
    // may still be closing): the same start is looked at again at the next tick.
    if (refused === "busy") return { state: "planned", created: false };
    if (stale || refused) {
      slot = await plannedLinkedinReadTime(store, connection, input, { random, dayAllowed, settings: pacing, redraw: true });
      if (slot.getTime() - now.getTime() > LINKEDIN_READ_QUEUE_AHEAD_MS || refusedAt(slot)) return { state: "planned", created: false };
    }
    const fullScope = searchScopeKey(search, execution.searchSources);
    const queued = await enqueueSearchTask({
      purpose: "scheduled_search",
      text: "Read new LinkedIn roles",
      scheduledFor: slot,
      availableAt: slot,
      dedupeKey: `owner:linkedin-reading:${slot.toISOString()}`,
      sources: ["linkedin"],
      // Its own scope, so it never joins or blocks a search of the other sources;
      // the LinkedIn scan plan stays the one a Search now uses.
      scopeKey: `${fullScope}:linkedin`,
      payload: { linkedinSitting: true, linkedinScopeKey: fullScope },
    }, store);
    await clearPlannedLinkedinRead(store, now);
    return { state: "queued", created: queued.created };
  });
}
