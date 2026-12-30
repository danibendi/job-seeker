import "server-only";

import { and, asc, desc, eq, gte, inArray, isNotNull, like, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  agentTasks,
  linkedinIngestReceipts,
  linkedinReadSessions,
  linkedinSearchDetails,
  linkedinSearchLanes,
  linkedinSearchPages,
  linkedinSearchRuns,
  linkedinSnapshots,
} from "@/db/schema";
import {
  LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS,
  LINKEDIN_DAILY_LOOKBACK_SECONDS,
  LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE,
  LINKEDIN_PROVIDER_PAGE_SIZE,
  LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP,
  LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED,
  linkedinScanPlanHash,
  normalizedLinkedinScanPlan,
  type LinkedinScanDetails,
  type LinkedinScanPage,
  type LinkedinScanPlan,
  type LinkedinScanStop,
  type LinkedinScanTrack,
} from "@/lib/linkedin-scan-contract";
import { stableJsonHash } from "@/lib/agent-task-contract";
import { lockEffectiveSearchPolicy } from "@/lib/search-settings-store";
import { markLinkedinSignedOut } from "@/lib/linkedin-connection-store";
import { LINKEDIN_CATCH_UP_MAX_SECONDS, linkedinCatchUpLookbackSeconds } from "@/lib/linkedin-connection-state";
import { linkedinFirstPassSeconds } from "@/lib/linkedin-pacing";
import { lockLinkedinReading, markSessionTrouble } from "@/lib/linkedin-pacing-store";
import { WorkerHttpError } from "@/lib/worker-auth";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Task = typeof agentTasks.$inferSelect;
type Run = typeof linkedinSearchRuns.$inferSelect;

/** Why a lane stopped for good: nothing a later reading does can take it further. */
const TERMINAL_LANE_STOPS: readonly string[] = ["source_cap", "pagination_unverified"];

/**
 * A look for new roles taken while the first pass is still unfinished. The
 * first pass now takes several sittings, so each one first reads what was
 * posted since it began; the task stays in the first pass.
 */
export const LINKEDIN_EARLY_LOOK_MODE = "early_look";

async function currentPolicyHash(tx: Tx) {
  return (await lockEffectiveSearchPolicy(tx)).policyHash;
}

function requireLinkedinSearchTask(task: Task) {
  if (task.kind !== "search" || !Array.isArray(task.payload.sources) || !task.payload.sources.includes("linkedin")) {
    throw new WorkerHttpError("LinkedIn scan coverage is not available for this task", 403);
  }
  if (typeof task.payload.candidateId !== "string" || !task.payload.candidateId) throw new WorkerHttpError("LinkedIn scan task has an invalid candidate", 403);
  // A planned LinkedIn reading has a scope key of its own for queueing; its scan
  // plan and first pass are the ones a Search now of all sources uses.
  const scopeKey = task.payload.linkedinScopeKey ?? task.payload.scopeKey;
  if (typeof scopeKey !== "string" || !scopeKey || scopeKey.length > 240) throw new WorkerHttpError("Search task has no valid scope key");
  return scopeKey;
}

async function currentRun(task: Task, track: LinkedinScanTrack, tx: Tx, lock = false) {
  const query = tx.select().from(linkedinSearchRuns).where(and(eq(linkedinSearchRuns.taskId, task.id), eq(linkedinSearchRuns.attempt, task.attemptCount), eq(linkedinSearchRuns.track, track))).limit(1);
  const rows = lock ? await query.for("update") : await query;
  return rows[0] ?? null;
}

async function refreshRunCompletion(runId: string, tx: Tx) {
  const [[laneCounts], [detailCounts], [run]] = await Promise.all([
    tx.select({ total: sql<number>`count(*)::int`, exhausted: sql<number>`count(*) filter (where ${linkedinSearchLanes.exhausted})::int` }).from(linkedinSearchLanes).where(eq(linkedinSearchLanes.runId, runId)),
    tx.select({ incomplete: sql<number>`count(*) filter (where ${linkedinSearchDetails.status} <> 'completed')::int` }).from(linkedinSearchDetails).where(eq(linkedinSearchDetails.runId, runId)),
    tx.select().from(linkedinSearchRuns).where(eq(linkedinSearchRuns.id, runId)).limit(1),
  ]);
  if (!run) throw new WorkerHttpError("LinkedIn scan run not found", 404);
  const collectionComplete = (laneCounts?.total ?? 0) > 0 && laneCounts?.total === laneCounts?.exhausted;
  const detailsComplete = (detailCounts?.incomplete ?? 0) === 0;
  const complete = collectionComplete && detailsComplete;
  const [updated] = await tx.update(linkedinSearchRuns).set({
    collectionComplete,
    detailsComplete,
    completedAt: complete ? (run.completedAt ?? new Date()) : null,
    updatedAt: new Date(),
  }).where(eq(linkedinSearchRuns.id, runId)).returning();
  return updated;
}

function laneWatermark(run: Run, lookbackSeconds: number | null) {
  if (lookbackSeconds === null) return null;
  return new Date(run.scanStartedAt.getTime() - Math.max(0, lookbackSeconds) * 1_000);
}

// LinkedIn's job numbers grow over time, so the longest and then the highest
// number is the newest posting. Unread roles are handed out newest first: when
// more wait than a reading can take, the recent ones are read and the old ones wait.
const newestJobFirst = [desc(sql`length(${linkedinSearchDetails.linkedinJobId})`), desc(linkedinSearchDetails.linkedinJobId)] as const;

async function renderState(run: Run, tx: Tx) {
  const compatible = and(eq(linkedinSearchRuns.scopeKey, run.scopeKey), eq(linkedinSearchRuns.planHash, run.planHash));
  const [lanes, pendingRows, backlogRows, [backlogCounts], [trackBacklogCounts], [trackUnavailableCounts], [detailCounts], currentPageRows, touchRows] = await Promise.all([
    tx.select().from(linkedinSearchLanes).where(eq(linkedinSearchLanes.runId, run.id)),
    tx.select({ jobId: linkedinSearchDetails.linkedinJobId }).from(linkedinSearchDetails).where(and(eq(linkedinSearchDetails.runId, run.id), eq(linkedinSearchDetails.status, "pending"))).orderBy(...newestJobFirst).limit(LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED + 1),
    tx.select({ jobId: linkedinSearchDetails.linkedinJobId }).from(linkedinSearchDetails).innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id)).where(and(compatible, ne(linkedinSearchRuns.id, run.id), eq(linkedinSearchDetails.status, "pending"))).groupBy(linkedinSearchDetails.linkedinJobId).orderBy(...newestJobFirst).limit(LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED + 1),
    tx.select({ pending: sql<number>`count(distinct ${linkedinSearchDetails.linkedinJobId})::int` }).from(linkedinSearchDetails).innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id)).where(and(compatible, ne(linkedinSearchRuns.id, run.id), eq(linkedinSearchDetails.status, "pending"))),
    tx.select({ pending: sql<number>`count(distinct ${linkedinSearchDetails.linkedinJobId})::int` }).from(linkedinSearchDetails).innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id)).where(and(compatible, ne(linkedinSearchRuns.id, run.id), eq(linkedinSearchRuns.track, run.track), eq(linkedinSearchDetails.status, "pending"))),
    tx.select({ unavailable: sql<number>`count(distinct ${linkedinSearchDetails.linkedinJobId})::int` }).from(linkedinSearchDetails).innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id)).where(and(compatible, eq(linkedinSearchRuns.track, run.track), eq(linkedinSearchDetails.status, "unavailable"))),
    tx.select({
      pending: sql<number>`count(*) filter (where ${linkedinSearchDetails.status} = 'pending')::int`,
      completed: sql<number>`count(*) filter (where ${linkedinSearchDetails.status} = 'completed')::int`,
      unavailable: sql<number>`count(*) filter (where ${linkedinSearchDetails.status} = 'unavailable')::int`,
    }).from(linkedinSearchDetails).where(eq(linkedinSearchDetails.runId, run.id)),
    tx.select({ laneId: linkedinSearchPages.laneId }).from(linkedinSearchPages).where(eq(linkedinSearchPages.runId, run.id)).groupBy(linkedinSearchPages.laneId),
    tx.select({ laneKey: linkedinSearchLanes.laneKey, touchedAt: sql<Date>`max(${linkedinSearchPages.createdAt})`.mapWith(linkedinSearchPages.createdAt) }).from(linkedinSearchPages)
      .innerJoin(linkedinSearchLanes, eq(linkedinSearchPages.laneId, linkedinSearchLanes.id))
      .innerJoin(linkedinSearchRuns, eq(linkedinSearchPages.runId, linkedinSearchRuns.id))
      .where(and(compatible, eq(linkedinSearchRuns.track, run.track)))
      .groupBy(linkedinSearchLanes.laneKey),
  ]);
  const pending = pendingRows.slice(0, LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED).map((row) => row.jobId);
  const backlog = backlogRows.slice(0, LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED).map((row) => row.jobId);
  const touched = new Set(currentPageRows.map((row) => row.laneId));
  const lastTouched = new Map(touchRows.map((row) => [row.laneKey, row.touchedAt]));
  const elapsedSeconds = Math.max(0, Math.ceil((Date.now() - run.scanStartedAt.getTime()) / 1_000));
  const orderedLanes = [...lanes].sort((left, right) => {
    const leftTime = lastTouched.get(left.laneKey)?.getTime() ?? 0;
    const rightTime = lastTouched.get(right.laneKey)?.getTime() ?? 0;
    return leftTime - rightTime || left.laneKey.localeCompare(right.laneKey);
  });
  const laneStates = orderedLanes.map((lane) => {
    const adjustedLookback = lane.lookbackSeconds === null ? null : lane.lookbackSeconds + elapsedSeconds;
    return {
      lane_key: lane.laneKey,
      query: lane.query,
      search_url: lane.searchUrl,
      lookback_seconds_at_start: lane.lookbackSeconds,
      lookback_seconds: adjustedLookback,
      apply_linkedin_time_filter: adjustedLookback ? `r${adjustedLookback}` : null,
      observation_watermark_started_at: laneWatermark(run, lane.lookbackSeconds)?.toISOString() ?? null,
      touched_in_run: touched.has(lane.id),
      next_page: lane.nextPage,
      next_cursor: lane.nextCursor,
      last_page_job_ids: lane.lastPageJobIds,
      exhausted: lane.exhausted,
      stop_reason: lane.stopReason,
    };
  });
  const trackDetailsComplete = run.detailsComplete && (trackBacklogCounts?.pending ?? 0) === 0;
  const compatibleDetailsComplete = run.detailsComplete && (backlogCounts?.pending ?? 0) === 0;
  const complete = run.collectionComplete && trackDetailsComplete;
  const settlementBlocked = ["authentication_required", "configuration_required", "browser_unavailable", "pagination_unverified", "detail_unavailable"].includes(run.stopReason ?? "");
  const settled = lanes.length > 0
    && lanes.every((lane) => lane.exhausted || lane.stopReason === "source_cap")
    && (detailCounts?.pending ?? 0) === 0
    && (trackBacklogCounts?.pending ?? 0) === 0
    && (trackUnavailableCounts?.unavailable ?? 0) === 0
    && !settlementBlocked;
  // Whether a later reading could still do anything for this track: a lane
  // that is neither read to its end nor stopped for good, or a description
  // still waiting. A lane at the provider's cap or with unverified paging, and
  // a description that could not be read, are gaps that stay; they are no work.
  const actionable = lanes.some((lane) => !lane.exhausted && !TERMINAL_LANE_STOPS.includes(lane.stopReason ?? ""))
    || (detailCounts?.pending ?? 0) > 0
    || (trackBacklogCounts?.pending ?? 0) > 0;
  const lookbackSeconds = run.lookbackSeconds === null ? null : run.lookbackSeconds + elapsedSeconds;
  const gaps = [
    ...(run.stopReason ? [{ kind: "run_stopped", reason: run.stopReason }] : []),
    ...laneStates.filter((lane) => !lane.exhausted).map((lane) => ({ kind: "lane_not_exhausted", lane_key: lane.lane_key, next_page: lane.next_page, touched_in_run: lane.touched_in_run, ...(lane.stop_reason ? { reason: lane.stop_reason } : {}) })),
    ...((detailCounts?.pending ?? 0) ? [{ kind: "pending_details", count: detailCounts?.pending ?? 0 }] : []),
    ...((detailCounts?.unavailable ?? 0) ? [{ kind: "detail_unavailable", count: detailCounts?.unavailable ?? 0 }] : []),
    ...((backlogCounts?.pending ?? 0) ? [{ kind: "compatible_pending_detail_backlog", count: backlogCounts?.pending ?? 0 }] : []),
  ];
  return {
    schema_version: 1,
    track: run.track,
    plan_hash: run.planHash,
    policy_hash: run.policyHash,
    scope_key: run.scopeKey,
    mode: run.mode,
    scan_started_at: run.scanStartedAt.toISOString(),
    lookback_seconds_at_start: run.lookbackSeconds,
    lookback_seconds: lookbackSeconds,
    apply_linkedin_time_filter: lookbackSeconds ? `r${lookbackSeconds}` : null,
    collection_complete: run.collectionComplete,
    details_complete: trackDetailsComplete,
    run_details_complete: run.detailsComplete,
    compatible_details_complete: compatibleDetailsComplete,
    complete,
    settled,
    actionable,
    settlement_scope: "provider_visible_results",
    completeness_scope: "observed_lane_traversal",
    source_snapshot_guaranteed: false,
    coverage_limitation: "LinkedIn offset results can change during traversal; finished pages do not prove all matching jobs were observed. Untouched lanes and budget stops remain explicit gaps.",
    provider_limits: {
      page_size: LINKEDIN_PROVIDER_PAGE_SIZE,
      max_pages_per_lane: LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE,
      visible_result_cap_per_lane: LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP,
    },
    watermark_started_at: null,
    stop_reason: run.stopReason,
    gaps,
    lanes: laneStates,
    pending_detail_job_ids: pending,
    pending_detail_count: detailCounts?.pending ?? 0,
    pending_detail_ids_truncated: pendingRows.length > LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED,
    backlog_pending_detail_job_ids: backlog,
    backlog_pending_detail_count: backlogCounts?.pending ?? 0,
    track_backlog_pending_detail_count: trackBacklogCounts?.pending ?? 0,
    backlog_pending_ids_truncated: backlogRows.length > LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED,
    completed_detail_count: detailCounts?.completed ?? 0,
    unavailable_detail_count: detailCounts?.unavailable ?? 0,
  };
}

async function priorCompatibleRun(run: Run, tx: Tx) {
  const [prior] = await tx.select().from(linkedinSearchRuns).where(and(
    eq(linkedinSearchRuns.scopeKey, run.scopeKey),
    eq(linkedinSearchRuns.planHash, run.planHash),
    eq(linkedinSearchRuns.track, run.track),
    ne(linkedinSearchRuns.id, run.id),
  )).orderBy(desc(linkedinSearchRuns.createdAt)).limit(1);
  return prior ?? null;
}

/**
 * Whether the first pass is still being read: it is neither settled nor left
 * with nothing a reading could do. A first pass that ended with a gap that
 * stays (a lane whose paging could not be verified, a description that could
 * not be read) is over: its gaps stay on its record, and new roles are read as
 * daily reads from then on.
 */
async function firstPassUnderWay(run: Run, tx: Tx) {
  const state = await renderState(await refreshRunCompletion(run.id, tx), tx);
  return !state.settled && state.actionable;
}

async function copyRunFrontier(run: Run, prior: Run, normalizedPlan: ReturnType<typeof normalizedLinkedinScanPlan>, tx: Tx) {
  const priorLanes = await tx.select().from(linkedinSearchLanes).where(eq(linkedinSearchLanes.runId, prior.id));
  const priorByKey = new Map(priorLanes.map((lane) => [lane.laneKey, lane]));
  await tx.insert(linkedinSearchLanes).values(normalizedPlan.lanes.map((lane) => {
    const frontier = priorByKey.get(lane.laneKey);
    if (!frontier) throw new WorkerHttpError("Stored LinkedIn frontier does not match the frozen scan plan");
    return { runId: run.id, ...lane, lookbackSeconds: frontier.lookbackSeconds, nextPage: frontier.nextPage, nextCursor: frontier.nextCursor, lastPageJobIds: frontier.lastPageJobIds, exhausted: frontier.exhausted, exhaustedAt: frontier.exhaustedAt, stopReason: frontier.stopReason, stoppedAt: frontier.stoppedAt };
  }));
  const incompleteDetails = await tx.select({ linkedinJobId: linkedinSearchDetails.linkedinJobId, status: linkedinSearchDetails.status }).from(linkedinSearchDetails).where(and(
    eq(linkedinSearchDetails.runId, prior.id),
    inArray(linkedinSearchDetails.status, ["pending", "unavailable"]),
  ));
  if (incompleteDetails.length) await tx.insert(linkedinSearchDetails).values(incompleteDetails.map((row) => ({ runId: run.id, linkedinJobId: row.linkedinJobId, status: row.status })));
  const [updated] = await tx.update(linkedinSearchRuns).set({ scanStartedAt: prior.scanStartedAt, lookbackSeconds: prior.lookbackSeconds }).where(eq(linkedinSearchRuns.id, run.id)).returning();
  return updated;
}

async function stoppedBySignOut(run: Run, tx: Tx) {
  if (run.stopReason === "authentication_required") return true;
  const [lane] = await tx.select({ id: linkedinSearchLanes.id }).from(linkedinSearchLanes)
    .where(and(eq(linkedinSearchLanes.runId, run.id), eq(linkedinSearchLanes.stopReason, "authentication_required"))).limit(1);
  if (lane) return true;
  // The stop may be named only on the reading. A new attempt already
  // has its own open row, so never look up the latest attempt by task ID.
  // A sign-in stop during a later first pass also invalidates this cursor.
  const [reading] = await tx.select({ id: linkedinReadSessions.id }).from(linkedinReadSessions)
    .where(and(eq(linkedinReadSessions.stopReason, "authentication_required"), or(
      and(eq(linkedinReadSessions.taskId, run.taskId), eq(linkedinReadSessions.attempt, run.attempt)),
      gte(linkedinReadSessions.startedAt, run.scanStartedAt),
    ))).limit(1);
  return Boolean(reading);
}

/**
 * Start of the most recent finished read of this plan in the last 30 days: a
 * daily read or the bootstrap whose every lane was read to its end (or to the
 * provider's cap) without a sign-in, configuration or browser stop. Pending
 * descriptions do not count against it; they stay in the compatible backlog.
 */
async function lastFinishedReadStart(run: Run, tx: Tx) {
  const since = new Date(run.scanStartedAt.getTime() - LINKEDIN_CATCH_UP_MAX_SECONDS * 1_000);
  const [finished] = await tx.select({ scanStartedAt: linkedinSearchRuns.scanStartedAt }).from(linkedinSearchRuns).where(and(
    eq(linkedinSearchRuns.scopeKey, run.scopeKey),
    eq(linkedinSearchRuns.planHash, run.planHash),
    ne(linkedinSearchRuns.id, run.id),
    gte(linkedinSearchRuns.scanStartedAt, since),
    sql`coalesce(${linkedinSearchRuns.stopReason}, '') not in ('authentication_required', 'configuration_required', 'browser_unavailable')`,
    sql`not exists (select 1 from ${linkedinReadSessions} where ${linkedinReadSessions.taskId} = ${linkedinSearchRuns.taskId}
      and ${linkedinReadSessions.attempt} = ${linkedinSearchRuns.attempt} and ${linkedinReadSessions.stopReason} = 'authentication_required')`,
    sql`exists (select 1 from ${linkedinSearchLanes} where ${linkedinSearchLanes.runId} = ${linkedinSearchRuns.id})`,
    sql`not exists (select 1 from ${linkedinSearchLanes} where ${linkedinSearchLanes.runId} = ${linkedinSearchRuns.id} and not ${linkedinSearchLanes.exhausted} and coalesce(${linkedinSearchLanes.stopReason}, '') <> 'source_cap')`,
  )).orderBy(desc(linkedinSearchRuns.scanStartedAt)).limit(1);
  return finished?.scanStartedAt ?? null;
}

/**
 * Whether a read still has result pages to open: a lane that is neither read
 * to its end nor closed for good (the provider's cap, or a page that could not
 * be verified, which the next listing's wider look-back covers again).
 */
async function listingUnfinished(run: Run, tx: Tx) {
  const [lane] = await tx.select({ id: linkedinSearchLanes.id }).from(linkedinSearchLanes).where(and(
    eq(linkedinSearchLanes.runId, run.id),
    eq(linkedinSearchLanes.exhausted, false),
    sql`coalesce(${linkedinSearchLanes.stopReason}, '') not in ('source_cap', 'pagination_unverified')`,
  )).limit(1);
  return Boolean(lane);
}

/** When the first pass of this plan began. Every later run of it keeps that start. */
async function firstPassStart(run: Run, tx: Tx) {
  const [first] = await tx.select({ scanStartedAt: linkedinSearchRuns.scanStartedAt }).from(linkedinSearchRuns).where(and(
    eq(linkedinSearchRuns.scopeKey, run.scopeKey),
    eq(linkedinSearchRuns.planHash, run.planHash),
    eq(linkedinSearchRuns.track, "backfill"),
  )).orderBy(asc(linkedinSearchRuns.scanStartedAt)).limit(1);
  return first?.scanStartedAt ?? null;
}

async function createFreshLanes(run: Run, normalizedPlan: ReturnType<typeof normalizedLinkedinScanPlan>, tx: Tx) {
  const prior = await priorCompatibleRun(run, tx);
  // A listing that was broken off resumes where it stopped. A finished one is
  // never copied, even with roles still unread (they wait in the backlog): a
  // reading opens few job pages, so waiting for the backlog to empty would keep
  // new roles from ever being listed. After a sign-out, finished lanes would
  // miss the days signed out, so every lane starts again and catches up.
  if (prior && (await listingUnfinished(prior, tx)) && !(await stoppedBySignOut(prior, tx))) return copyRunFrontier(run, prior, normalizedPlan, tx);
  // With no finished read yet, new roles are those posted since the first pass began.
  const lookbackSeconds = linkedinCatchUpLookbackSeconds(run.scanStartedAt, (await lastFinishedReadStart(run, tx)) ?? (await firstPassStart(run, tx)));
  await tx.insert(linkedinSearchLanes).values(normalizedPlan.lanes.map((lane) => ({ runId: run.id, ...lane, lookbackSeconds })));
  if (lookbackSeconds === run.lookbackSeconds) return run;
  const [updated] = await tx.update(linkedinSearchRuns).set({ lookbackSeconds }).where(eq(linkedinSearchRuns.id, run.id)).returning();
  return updated;
}

async function createBackfillLanes(run: Run, normalizedPlan: ReturnType<typeof normalizedLinkedinScanPlan>, tx: Tx) {
  const prior = await priorCompatibleRun(run, tx);
  if (prior) return copyRunFrontier(run, prior, normalizedPlan, tx);
  // How far back the first pass looks is an installation setting (14 days unless
  // set otherwise, 1 to 30). A first pass already begun keeps the length it started with.
  await tx.insert(linkedinSearchLanes).values(normalizedPlan.lanes.map((lane) => ({ runId: run.id, ...lane, lookbackSeconds: run.lookbackSeconds ?? LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS })));
  return run;
}

export async function getOrCreateLinkedinScanState(task: Task, input: LinkedinScanPlan, tx: Tx) {
  const scopeKey = requireLinkedinSearchTask(task);
  const policyHash = await currentPolicyHash(tx);
  if (input.policy_hash !== policyHash) throw new WorkerHttpError("Search policy changed; reload task context and rebuild the scan plan");
  const normalizedPlan = normalizedLinkedinScanPlan(input);
  const planHash = linkedinScanPlanHash(scopeKey, policyHash, input);
  const existing = await currentRun(task, input.track, tx, true);
  if (existing) {
    if (existing.planHash !== planHash) throw new WorkerHttpError("This task already has a different frozen LinkedIn scan plan for this track");
    return renderState(await refreshRunCompletion(existing.id, tx), tx);
  }
  const sibling = await tx.select({ planHash: linkedinSearchRuns.planHash }).from(linkedinSearchRuns).where(and(eq(linkedinSearchRuns.taskId, task.id), eq(linkedinSearchRuns.attempt, task.attemptCount))).limit(1);
  if (sibling[0] && sibling[0].planHash !== planHash) throw new WorkerHttpError("Fresh and backfill tracks must share one frozen LinkedIn scan plan");
  let freshMode = "daily_1d";
  if (input.track === "fresh") {
    const [bootstrap] = await tx.select().from(linkedinSearchRuns).where(and(
      eq(linkedinSearchRuns.scopeKey, scopeKey),
      eq(linkedinSearchRuns.planHash, planHash),
      eq(linkedinSearchRuns.track, "backfill"),
    )).orderBy(desc(linkedinSearchRuns.createdAt)).limit(1);
    if (!bootstrap) throw new WorkerHttpError("Start the compatible first LinkedIn pass before looking for new roles", 409);
    // While the first pass is still being read this is an early look for new roles, not the daily read.
    if (await firstPassUnderWay(bootstrap, tx)) freshMode = LINKEDIN_EARLY_LOOK_MODE;
  }

  const taskStartedAt = task.startedAt ?? new Date();
  const [inserted] = await tx.insert(linkedinSearchRuns).values({
    taskId: task.id,
    attempt: task.attemptCount,
    track: input.track,
    scopeKey,
    planHash,
    policyHash,
    mode: input.track === "fresh" ? freshMode : "bootstrap_30d",
    scanStartedAt: taskStartedAt,
    lookbackSeconds: input.track === "fresh" ? LINKEDIN_DAILY_LOOKBACK_SECONDS : Math.min(LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS, linkedinFirstPassSeconds()),
  }).returning();
  const run = input.track === "fresh"
    ? await createFreshLanes(inserted, normalizedPlan, tx)
    : await createBackfillLanes(inserted, normalizedPlan, tx);
  return renderState(await refreshRunCompletion(run.id, tx), tx);
}

async function requireRun(task: Task, track: LinkedinScanTrack, planHash: string, tx: Tx) {
  const scopeKey = requireLinkedinSearchTask(task);
  const run = await currentRun(task, track, tx, true);
  if (!run) throw new WorkerHttpError("Initialize this LinkedIn scan track before recording progress");
  if (run.planHash !== planHash || run.scopeKey !== scopeKey) throw new WorkerHttpError("LinkedIn scan plan hash does not match this task");
  return run;
}

async function requireDurableObservations(candidateId: string, jobIds: string[], tx: Tx) {
  if (!jobIds.length) return;
  const rows = await tx.select({ jobId: linkedinSnapshots.linkedinJobId }).from(linkedinSnapshots).where(and(
    eq(linkedinSnapshots.candidateId, candidateId),
    inArray(linkedinSnapshots.linkedinJobId, jobIds),
  ));
  const stored = new Set(rows.map((row) => row.jobId));
  const missing = jobIds.filter((id) => !stored.has(id));
  if (missing.length) throw new WorkerHttpError("Page progress cannot outrun durable LinkedIn observations");
}

async function requireTaskObservations(taskId: string, jobIds: string[], tx: Tx) {
  if (!jobIds.length) return;
  const receipts = await tx.select({ acceptedJobIds: linkedinIngestReceipts.acceptedJobIds }).from(linkedinIngestReceipts).where(like(linkedinIngestReceipts.collectorRunKey, `task:${taskId}:%`));
  const accepted = new Set(receipts.flatMap((receipt) => receipt.acceptedJobIds));
  if (jobIds.some((id) => !accepted.has(id))) throw new WorkerHttpError("Incomplete-page pending IDs require durable observations from this task");
  const [task] = await tx.select({ candidateId: sql<string>`${agentTasks.payload}->>'candidateId'` }).from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1);
  if (!task?.candidateId) throw new WorkerHttpError("Search task has no candidate identity");
  await requireDurableObservations(task.candidateId, jobIds, tx);
}

export async function recordLinkedinScanPage(task: Task, input: LinkedinScanPage, tx: Tx) {
  const run = await requireRun(task, input.track, input.plan_hash, tx);
  const [lane] = await tx.select().from(linkedinSearchLanes).where(and(eq(linkedinSearchLanes.runId, run.id), eq(linkedinSearchLanes.laneKey, input.lane_key))).for("update").limit(1);
  if (!lane) throw new WorkerHttpError("LinkedIn scan lane not found", 404);
  const canonical = { page: input.page, sourceCursor: input.source_cursor ?? null, nextCursor: input.next_cursor ?? null, jobIds: [...input.job_ids].sort(), pendingDetailJobIds: [...input.pending_detail_job_ids].sort(), exhausted: input.exhausted };
  const payloadHash = stableJsonHash(canonical);
  const [receipt] = await tx.select().from(linkedinSearchPages).where(and(eq(linkedinSearchPages.laneId, lane.id), eq(linkedinSearchPages.pageNumber, input.page))).limit(1);
  if (receipt) {
    if (receipt.payloadHash !== payloadHash) throw new WorkerHttpError("This scan page was already recorded with different evidence");
    return { idempotent_replay: true, state: await renderState(await refreshRunCompletion(run.id, tx), tx) };
  }
  if (lane.exhausted) throw new WorkerHttpError("LinkedIn scan lane is already exhausted");
  if (input.page !== lane.nextPage || (input.source_cursor ?? null) !== lane.nextCursor) throw new WorkerHttpError("LinkedIn scan page does not match the durable frontier");
  const previousIds = [...lane.lastPageJobIds].sort();
  if (canonical.jobIds.length && stableJsonHash(canonical.jobIds) === stableJsonHash(previousIds)) throw new WorkerHttpError("LinkedIn returned the same job IDs again; the lane is not proven exhausted");
  await requireDurableObservations(String(task.payload.candidateId), input.job_ids, tx);
  await tx.insert(linkedinSearchPages).values({ runId: run.id, laneId: lane.id, pageNumber: input.page, payloadHash, jobIds: canonical.jobIds, sourceCursor: canonical.sourceCursor, nextCursor: canonical.nextCursor, exhausted: input.exhausted });
  if (canonical.pendingDetailJobIds.length) await tx.insert(linkedinSearchDetails).values(canonical.pendingDetailJobIds.map((linkedinJobId) => ({ runId: run.id, linkedinJobId }))).onConflictDoNothing({ target: [linkedinSearchDetails.runId, linkedinSearchDetails.linkedinJobId] });
  const now = new Date();
  await tx.update(linkedinSearchLanes).set({ nextPage: input.page + 1, nextCursor: canonical.nextCursor, lastPageJobIds: canonical.jobIds, exhausted: input.exhausted, exhaustedAt: input.exhausted ? now : null, stopReason: null, stoppedAt: null, updatedAt: now }).where(eq(linkedinSearchLanes.id, lane.id));
  await tx.update(linkedinSearchRuns).set({ stopReason: null, stoppedAt: null, updatedAt: now }).where(eq(linkedinSearchRuns.id, run.id));
  return { idempotent_replay: false, state: await renderState(await refreshRunCompletion(run.id, tx), tx) };
}

function hasFullSnapshot(snapshot: { title: string; company: string | null; canonicalUrl: string; jobId: string; snapshotEvidence: Record<string, unknown> | null }) {
  const description = snapshot.snapshotEvidence?.description;
  if (!snapshot.title.trim() || !snapshot.company?.trim() || typeof description !== "string" || !description.trim() || description.length > 100_000) return false;
  try {
    const parsed = new URL(snapshot.canonicalUrl);
    return parsed.protocol === "https:" && ["linkedin.com", "www.linkedin.com"].includes(parsed.hostname.toLowerCase()) && new RegExp(`^/jobs/view/${snapshot.jobId}/?$`).test(parsed.pathname);
  } catch {
    return false;
  }
}

export async function recordLinkedinScanDetails(task: Task, input: LinkedinScanDetails, tx: Tx) {
  const run = await requireRun(task, input.track, input.plan_hash, tx);
  const compatibleRows = await tx.select({ id: linkedinSearchDetails.id, runId: linkedinSearchDetails.runId, jobId: linkedinSearchDetails.linkedinJobId }).from(linkedinSearchDetails)
    .innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id))
    .where(and(eq(linkedinSearchRuns.scopeKey, run.scopeKey), eq(linkedinSearchRuns.planHash, run.planHash), eq(linkedinSearchDetails.status, "pending"), inArray(linkedinSearchDetails.linkedinJobId, input.job_ids))).for("update");
  const authorizedIds = new Set(compatibleRows.map((row) => row.jobId));
  if (input.job_ids.some((id) => !authorizedIds.has(id))) throw new WorkerHttpError("Detail completion includes a job outside this compatible scan backlog");
  const receipts = await tx.select({ snapshotReadyJobIds: linkedinIngestReceipts.snapshotReadyJobIds }).from(linkedinIngestReceipts).where(like(linkedinIngestReceipts.collectorRunKey, `task:${task.id}:%`));
  const acceptedThisTask = new Set(receipts.flatMap((receipt) => receipt.snapshotReadyJobIds));
  const snapshots = await tx.select({ jobId: linkedinSnapshots.linkedinJobId, canonicalUrl: linkedinSnapshots.canonicalUrl, title: linkedinSnapshots.title, company: linkedinSnapshots.company, state: linkedinSnapshots.state, snapshotEvidence: linkedinSnapshots.snapshotEvidence, collectorRunKey: linkedinSnapshots.collectorRunKey, evaluatedPolicyHash: linkedinSnapshots.evaluatedPolicyHash, completedAt: linkedinSnapshots.completedAt }).from(linkedinSnapshots).where(and(
    eq(linkedinSnapshots.candidateId, String(task.payload.candidateId)),
    inArray(linkedinSnapshots.linkedinJobId, input.job_ids),
    isNotNull(linkedinSnapshots.snapshotEvidence),
  ));
  const persisted = new Set(snapshots.filter((snapshot) => {
    if (!hasFullSnapshot(snapshot)) return false;
    const currentTaskEvidence = acceptedThisTask.has(snapshot.jobId) && snapshot.collectorRunKey.startsWith(`task:${task.id}:`);
    // A role turned down under the current settings is not opened again. Only a
    // change of settings (a new policy) makes it worth reading once more.
    const rejectedNeedsRefresh = snapshot.state === "rejected" && (snapshot.evaluatedPolicyHash !== run.policyHash || !snapshot.completedAt);
    const alreadyCurrent = !["discovered_compact", "failed_transient"].includes(snapshot.state) && !rejectedNeedsRefresh;
    return currentTaskEvidence || alreadyCurrent;
  }).map((snapshot) => snapshot.jobId));
  if (input.job_ids.some((id) => !persisted.has(id))) throw new WorkerHttpError("Detail completion requires a durable full snapshot that no longer needs fetching");
  const detailRowIds = compatibleRows.map((row) => row.id);
  const affectedRunIds = [...new Set(compatibleRows.map((row) => row.runId))];
  const now = new Date();
  await tx.update(linkedinSearchDetails).set({ status: "completed", completedAt: now, updatedAt: now }).where(inArray(linkedinSearchDetails.id, detailRowIds));
  for (const runId of affectedRunIds) await refreshRunCompletion(runId, tx);
  await tx.update(linkedinSearchRuns).set({ stopReason: null, stoppedAt: null, updatedAt: now }).where(eq(linkedinSearchRuns.id, run.id));
  return { acknowledged_run_count: affectedRunIds.length, state: await renderState(await refreshRunCompletion(run.id, tx), tx) };
}

export async function recordLinkedinScanStop(task: Task, input: LinkedinScanStop, tx: Tx) {
  const run = await requireRun(task, input.track, input.plan_hash, tx);
  const now = new Date();
  // Trouble is put on the reading's record the moment the worker says it, so
  // the rest that follows does not depend on anything it reports later. The
  // reading is marked whichever connection it belonged to.
  if (input.reason === "authentication_required" || input.reason === "source_backoff") {
    // The reading lock first, before the reading's row and the connection row (see lockLinkedinReading).
    await lockLinkedinReading(tx);
    await markSessionTrouble(tx, task, input.reason, input.trouble ?? null, now);
  }
  // LinkedIn showed no signed-in account, a challenge or another account.
  if (input.reason === "authentication_required") {
    const account = task.payload.linkedinAccount && typeof task.payload.linkedinAccount === "object" && !Array.isArray(task.payload.linkedinAccount)
      ? task.payload.linkedinAccount as Record<string, unknown> : {};
    await markLinkedinSignedOut(tx, task.id, typeof account.connectedAt === "string" ? account.connectedAt : null, now);
  }
  if (input.detail_job_id) {
    const rows = await tx.select({ id: linkedinSearchDetails.id }).from(linkedinSearchDetails)
      .innerJoin(linkedinSearchRuns, eq(linkedinSearchDetails.runId, linkedinSearchRuns.id))
      .where(and(
        eq(linkedinSearchRuns.scopeKey, run.scopeKey),
        eq(linkedinSearchRuns.planHash, run.planHash),
        eq(linkedinSearchDetails.linkedinJobId, input.detail_job_id),
        eq(linkedinSearchDetails.status, "pending"),
      )).for("update");
    if (!rows.length) throw new WorkerHttpError("Unavailable detail evidence is not pending in this compatible scan backlog");
    await tx.update(linkedinSearchDetails).set({ status: "unavailable", updatedAt: now }).where(inArray(linkedinSearchDetails.id, rows.map((row) => row.id)));
    // A detail may come from an older compatible backlog rather than this run's
    // own pages. Mirror the terminal gap into the active run so its completion
    // state and any copied continuation frontier cannot lose that evidence.
    await tx.insert(linkedinSearchDetails).values({
      runId: run.id,
      linkedinJobId: input.detail_job_id,
      status: "unavailable",
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [linkedinSearchDetails.runId, linkedinSearchDetails.linkedinJobId],
      set: { status: "unavailable", completedAt: null, updatedAt: now },
    });
    await tx.update(linkedinSearchRuns).set({
      stopReason: sql`case when ${linkedinSearchRuns.stopReason} = 'authentication_required' then ${linkedinSearchRuns.stopReason} else ${input.reason} end`,
      stoppedAt: now, updatedAt: now,
    }).where(eq(linkedinSearchRuns.id, run.id));
  } else if (input.lane_key) {
    await requireTaskObservations(task.id, input.pending_detail_job_ids, tx);
    const [lane] = await tx.update(linkedinSearchLanes).set({ stopReason: input.reason, stoppedAt: now, updatedAt: now }).where(and(eq(linkedinSearchLanes.runId, run.id), eq(linkedinSearchLanes.laneKey, input.lane_key), eq(linkedinSearchLanes.exhausted, false))).returning();
    if (!lane) throw new WorkerHttpError("Only an unfinished LinkedIn lane can be stopped");
    if (input.pending_detail_job_ids.length) await tx.insert(linkedinSearchDetails).values(input.pending_detail_job_ids.map((linkedinJobId) => ({ runId: run.id, linkedinJobId }))).onConflictDoNothing({ target: [linkedinSearchDetails.runId, linkedinSearchDetails.linkedinJobId] });
  } else {
    await tx.update(linkedinSearchRuns).set({
      stopReason: sql`case when ${linkedinSearchRuns.stopReason} = 'authentication_required' then ${linkedinSearchRuns.stopReason} else ${input.reason} end`,
      stoppedAt: now, updatedAt: now,
    }).where(eq(linkedinSearchRuns.id, run.id));
  }
  const refreshed = await currentRun(task, input.track, tx);
  if (!refreshed) throw new WorkerHttpError("LinkedIn scan run not found", 404);
  return { state: await renderState(await refreshRunCompletion(refreshed.id, tx), tx) };
}

function priorLinkedinAttempt(task: Task) {
  const completed = task.payload.linkedinCompletedAttempt;
  return typeof completed === "number" && completed > 0 && completed < task.attemptCount ? completed : null;
}

/** Whether a finishing search reports LinkedIn coverage: it reads LinkedIn now, or an earlier attempt did. */
export function linkedinCoverageApplies(task: Task) {
  return task.kind === "search" && Array.isArray(task.payload.sources)
    && (priorLinkedinAttempt(task) !== null || task.payload.sources.includes("linkedin"));
}

/**
 * The coverage a finishing search reports. It locks the task's scan runs: the
 * caller holds the search settings row already (`lockEffectiveSearchPolicy`),
 * which every transaction takes before scan runs.
 */
export async function linkedinCoverageForTaskCompletion(task: Task, tx: Tx) {
  if (!linkedinCoverageApplies(task)) return null;
  const prior = priorLinkedinAttempt(task);
  const runs = await tx.select().from(linkedinSearchRuns).where(and(
    eq(linkedinSearchRuns.taskId, task.id), eq(linkedinSearchRuns.attempt, prior ?? task.attemptCount),
  )).for("update");
  if (!runs.length) {
    return { schema_version: 3, phase: null, phase_settled: false, fresh: null, backfill: null, fresh_observation_complete: false, fresh_details_complete: false, historical_backfill_complete: false, historical_backfill_settled: false, complete: false, completeness_scope: "observed_lane_traversal", source_snapshot_guaranteed: false, coverage_limitation: "LinkedIn offset results can change during traversal; finished pages do not prove all matching jobs were observed.", gaps: [{ kind: "scan_not_started" }] };
  }
  const states = new Map<string, Awaited<ReturnType<typeof renderState>>>();
  for (const run of runs) states.set(run.track, await renderState(await refreshRunCompletion(run.id, tx), tx));
  // A task that began in the first pass stays in it, even if it also took an early look for new roles.
  const dailyRead = runs.some((run) => run.track === "fresh" && run.mode === "daily_1d");
  const fresh = states.get("fresh") ?? null;
  const backfill = states.get("backfill") ?? null;
  const freshObservationComplete = fresh?.collection_complete === true;
  const freshDetailsComplete = fresh?.details_complete === true;
  const historicalBackfillComplete = backfill?.complete === true;
  const historicalBackfillSettled = backfill?.settled === true;
  const phase = dailyRead ? "daily_1d" : "bootstrap_30d";
  const phaseSettled = (dailyRead ? fresh : backfill)?.settled === true;
  const gaps = [
    ...(fresh ? fresh.gaps.map((gap) => ({ track: "fresh", ...gap })) : []),
    ...(!backfill ? [{ track: "backfill", kind: "scan_not_started" }] : backfill.gaps.map((gap) => ({ track: "backfill", ...gap }))),
  ];
  return {
    schema_version: 3,
    phase,
    phase_settled: phaseSettled,
    fresh,
    backfill,
    fresh_observation_complete: freshObservationComplete,
    fresh_details_complete: freshDetailsComplete,
    historical_backfill_complete: historicalBackfillComplete,
    historical_backfill_settled: historicalBackfillSettled,
    // Every track this task read counts: an early look that left result pages
    // or descriptions unread is unfinished work, whatever the first pass did.
    complete: historicalBackfillComplete && (!fresh || (freshObservationComplete && freshDetailsComplete)),
    completeness_scope: "observed_lane_traversal",
    source_snapshot_guaranteed: false,
    coverage_limitation: "LinkedIn offset results can change during traversal; finished pages do not prove all matching jobs were observed. Phase completeness requires enough budget to exhaust every lane and ingest every pending description within the provider's visible result cap.",
    gaps,
  };
}
