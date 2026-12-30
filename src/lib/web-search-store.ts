import "server-only";

import { and, asc, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { activityLog, agentTasks, jobs, watchlistRoles, webSearchPairs, webSearchRuns, webSearchVacancies } from "@/db/schema";
import type { AgentTaskGrant } from "@/lib/agent-task-contract";
import { makeDedupeKey } from "@/lib/format";
import { loadEffectiveSearchPolicy, lockEffectiveSearchPolicy, type EffectiveSearchPolicySnapshot } from "@/lib/search-settings-store";
import { activeGrant, requireLiveLease, searchJobIds } from "@/lib/watchlist-checks";
import {
  NO_WEB_SEARCH_EVIDENCE, WEB_SEARCH_RESERVE_SECONDS, countWebVacancies, failedWebCalls, orderWebSearchPairs, pageLinkHash, searchWordsHash,
  vacancyIdentityHash, webSearchGapReason, webSearchPairStates, webSearchTargets, webSearchesUsed, type WebSearchHistory,
} from "@/lib/web-search-plan";
import {
  SKIP_REASONS, VACANCIES_PER_SEARCH, WEB_SEARCH_LIMIT, checkedPairs, webSearchComplete, webSearchSkipLabel,
  type WebSearchEvidence, type WebSearchGapReason, type WebSearchReport, type WebSearchSkip,
} from "@/lib/web-search-report";
import { WorkerHttpError } from "@/lib/worker-auth";

type Database = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type TaskRow = typeof agentTasks.$inferSelect;
type RunRow = typeof webSearchRuns.$inferSelect;
type PairRow = typeof webSearchPairs.$inferSelect;

/** Earlier searches looked at to decide which pairs come first. */
const HISTORY_RUNS = 30;
/** Pages remembered for one search; far above any limit on postings opened. */
const MAX_PAGES = 2_000;

function searchesTheWeb(task: Pick<TaskRow, "kind" | "payload">) {
  return task.kind === "search" && Array.isArray(task.payload.sources) && task.payload.sources.includes("public");
}

/** What trusted worker code reports about its assistant's web use. Never written by the assistant. */
export const webSearchUpdateSchema = z.object({
  /** start: before the assistant runs; progress: what it did since; stop: the worker ended it. */
  event: z.enum(["start", "progress", "stop"]),
  time_limit_seconds: z.number().int().min(0).max(86_400).optional(),
  max_searches: z.number().int().min(0).max(1_000).optional(),
  max_postings: z.number().int().min(0).max(10_000).optional(),
  /** Finished live searches, numbered within this attempt, so a repeated report changes nothing. */
  searches: z.array(z.object({ n: z.number().int().min(1).max(10_000), query: z.string().max(4_000) })).max(200).default([]),
  pages: z.array(z.string().min(1).max(4_000)).max(200).default([]),
  /** Web calls in this attempt that ended without a result, counted from its start. */
  failed_calls: z.number().int().min(0).max(10_000).default(0),
  /** The assistant program used the web without saying what for. */
  unreadable: z.boolean().optional(),
  stopped: z.enum(["time_limit", "search_limit", "posting_limit"]).optional(),
});
export type WebSearchUpdate = z.infer<typeof webSearchUpdateSchema>;

async function loadRun(tx: Tx, taskId: string) {
  const [run] = await tx.select().from(webSearchRuns).where(eq(webSearchRuns.taskId, taskId)).limit(1).for("update");
  return run ?? null;
}

async function readRun(tx: Tx, taskId: string) {
  const [run] = await tx.select().from(webSearchRuns).where(eq(webSearchRuns.taskId, taskId)).limit(1);
  return run ?? null;
}

async function loadPairs(tx: Tx, taskId: string) {
  return tx.select().from(webSearchPairs).where(eq(webSearchPairs.taskId, taskId)).orderBy(asc(webSearchPairs.runOrder));
}

/** Finished searches before this one, newest first, back to the last change of preferences. */
async function loadHistory(tx: Tx, taskId: string, policyHash: string): Promise<WebSearchHistory[]> {
  const runs = await tx.select({ taskId: webSearchRuns.taskId, policyHash: webSearchRuns.policyHash, finishedAt: webSearchRuns.finishedAt }).from(webSearchRuns)
    .where(and(ne(webSearchRuns.taskId, taskId), isNotNull(webSearchRuns.finishedAt))).orderBy(desc(webSearchRuns.finishedAt), desc(webSearchRuns.taskId)).limit(HISTORY_RUNS);
  const changed = runs.findIndex((run) => run.policyHash !== policyHash);
  const same = changed === -1 ? runs : runs.slice(0, changed);
  if (!same.length) return [];
  const pairs = await tx.select({ taskId: webSearchPairs.taskId, pairIndex: webSearchPairs.pairIndex, state: webSearchPairs.state, recordedAt: webSearchPairs.recordedAt })
    .from(webSearchPairs).where(inArray(webSearchPairs.taskId, same.map((run) => run.taskId)));
  return same.map((run) => ({ finishedAt: run.finishedAt!, pairs: pairs.filter((pair) => pair.taskId === run.taskId) }));
}

/** Writes the plan for the current preferences, replacing one made under others. Searches already used stay used. */
async function writePlan(tx: Tx, taskId: string, policy: EffectiveSearchPolicySnapshot, run: { searchLimit: number }, now: Date) {
  const { targets, skipped } = webSearchTargets(policy.effectivePolicy);
  const history = await loadHistory(tx, taskId, policy.policyHash);
  const order = orderWebSearchPairs(targets.length, history, run.searchLimit);
  await tx.delete(webSearchPairs).where(eq(webSearchPairs.taskId, taskId));
  await tx.update(webSearchRuns).set({ policyHash: policy.policyHash, skipped, previousRunAt: history[0]?.finishedAt ?? null, stopReason: null, updatedAt: now }).where(eq(webSearchRuns.taskId, taskId));
  if (order.length) {
    await tx.insert(webSearchPairs).values(order.map(({ pairIndex, missed, runOrder, planned }) => ({ taskId, pairIndex, missed, runOrder, planned, ...targets[pairIndex] })));
  }
  return skipped;
}

async function startWebSearch(tx: Tx, task: TaskRow, input: WebSearchUpdate, now: Date) {
  const policy = await loadEffectiveSearchPolicy(tx);
  const values = {
    searchLimit: Math.min(WEB_SEARCH_LIMIT, input.max_searches ?? WEB_SEARCH_LIMIT),
    postingLimit: input.max_postings ?? null,
    deadlineAt: new Date(now.getTime() + (input.time_limit_seconds ?? 0) * 1_000),
    // A search tried again opens its report again; what it already covered stays.
    stopReason: null, report: null, finishedAt: null, updatedAt: now,
  };
  const previous = await loadRun(tx, task.id);
  await tx.insert(webSearchRuns).values({ taskId: task.id, policyHash: policy.policyHash, evidence: NO_WEB_SEARCH_EVIDENCE, ...values })
    .onConflictDoUpdate({ target: webSearchRuns.taskId, set: values });
  const skipped = previous && previous.policyHash === policy.policyHash
    ? previous.skipped as WebSearchSkip | null
    : await writePlan(tx, task.id, policy, values, now);
  if (skipped) return { state: "skipped" as const, reason: skipped, message: `Web search skipped: ${webSearchSkipLabel(skipped).toLowerCase()}.` };
  const pairs = await loadPairs(tx, task.id);
  const used = webSearchesUsed(pairs, previous?.evidence ?? NO_WEB_SEARCH_EVIDENCE);
  return { state: "planned" as const, searches: pairs.length, searches_left: Math.max(0, values.searchLimit - used) };
}

function mergeEvidence(current: WebSearchEvidence, input: WebSearchUpdate, attempt: number): WebSearchEvidence {
  const searches = { ...current.searches };
  for (const { n, query } of input.searches) {
    const hash = searchWordsHash(query);
    if (hash) searches[`${attempt}:${n}`] = hash;
  }
  return {
    searches,
    pages: [...new Set([...current.pages, ...input.pages.map(pageLinkHash)])].slice(0, MAX_PAGES),
    failed: { ...current.failed, [attempt]: Math.max(current.failed[attempt] ?? 0, input.failed_calls) },
    ...(input.unreadable || current.unreadable ? { unreadable: true } : {}),
  };
}

/**
 * The worker's side of the plan: it starts it before the assistant does
 * anything, and then says which live searches and pages it saw. Fenced by the
 * attempt's lease like every other worker write. Search words and addresses
 * are hashed here and never stored or logged.
 */
export async function updateWebSearch(taskId: string, grant: AgentTaskGrant, input: WebSearchUpdate) {
  return getDb().transaction(async (tx) => {
    const [task] = await tx.select().from(agentTasks).where(activeGrant(taskId, grant, new Date())).limit(1).for("update");
    if (!task) throw new WorkerHttpError("Task claim is invalid or expired", 403);
    if (!searchesTheWeb(task)) return { state: "off" as const };
    const now = new Date();
    if (input.event === "start") {
      const started = await startWebSearch(tx, task, input, now);
      await requireLiveLease(tx, task.id);
      return started;
    }
    const run = await loadRun(tx, task.id);
    if (!run) throw new WorkerHttpError("This search has no web search plan to report on", 409);
    const evidence = mergeEvidence(run.evidence, input, task.attemptCount);
    await tx.update(webSearchRuns).set({ evidence, ...(input.stopped ? { stopReason: input.stopped } : {}), updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
    await requireLiveLease(tx, task.id);
    return { state: run.skipped ? "skipped" as const : "planned" as const, searches_left: Math.max(0, run.searchLimit - webSearchesUsed(await loadPairs(tx, task.id), evidence)) };
  });
}

/** Jobs this search verifiably saved, and those of them that belong to a Watchlist site. */
async function savedJobs(tx: Tx, task: Pick<TaskRow, "id">) {
  const created = await tx.select({ jobId: activityLog.jobId }).from(activityLog)
    .where(and(eq(activityLog.type, "job_discovered"), sql`${activityLog.payload}->>'task_id' = ${task.id}`));
  const createdJobIds = new Set(created.flatMap((row) => row.jobId ? [row.jobId] : []));
  const watchlist = createdJobIds.size
    ? await tx.select({ jobId: watchlistRoles.jobId }).from(watchlistRoles).where(and(eq(watchlistRoles.decision, "saved"), eq(watchlistRoles.decidedByTaskId, task.id), inArray(watchlistRoles.jobId, [...createdJobIds])))
    : [];
  return { createdJobIds, watchlistJobIds: new Set(watchlist.flatMap((row) => row.jobId ? [row.jobId] : [])) };
}

/** The limit save_job applies: every job saved for this search, whichever source brought it. */
async function reachedSaveLimit(tx: Tx, task: Pick<TaskRow, "id" | "payload">, maxJobs: number) {
  if (task.payload.admissionMode === "full_ingestion") return false;
  const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(activityLog).where(and(eq(activityLog.type, "job_discovered"), sql`${activityLog.payload}->>'search_task_id' = ${task.id}`));
  return (count?.total ?? 0) >= maxJobs;
}

/** Pairs this attempt still has to search: not checked before, and not recorded since the attempt began. */
function pairsToDo(pairs: readonly PairRow[], run: Pick<RunRow, "evidence">, task: Pick<TaskRow, "startedAt">) {
  const states = webSearchPairStates(pairs, run.evidence);
  return pairs.filter((pair) => pair.planned && states.get(pair.id) !== "checked"
    && !(pair.recordedAt && task.startedAt && pair.recordedAt >= task.startedAt));
}

function pairForAssistant(pair: PairRow) {
  return {
    search_id: pair.id, role: pair.role, place: `${pair.city}, ${pair.countryCode}`,
    ...(pair.mode === "remote" ? { work: "remote" } : { work: pair.workModes, within_km: pair.radiusKm }),
    ...(pair.missed ? { missed_last_time: true } : {}),
  };
}

/**
 * The web_search part of a search's context, or null when its worker follows
 * no plan. Preferences changed since the plan was made give a new plan.
 */
export async function webSearchTaskContext(task: TaskRow, policy: EffectiveSearchPolicySnapshot, tx: Tx) {
  if (!searchesTheWeb(task)) return null;
  let run = await readRun(tx, task.id);
  if (!run) return null;
  if (run.policyHash !== policy.policyHash) {
    run = (await loadRun(tx, task.id))!;
    if (run.policyHash !== policy.policyHash) await writePlan(tx, task.id, policy, run, new Date());
    run = (await readRun(tx, task.id))!;
  }
  if (run.skipped) return { skipped: webSearchSkipLabel(run.skipped as WebSearchSkip) };
  const pairs = await loadPairs(tx, task.id);
  return {
    searches: pairsToDo(pairs, run, task).map(pairForAssistant),
    searches_left: Math.max(0, run.searchLimit - webSearchesUsed(pairs, run.evidence)),
    vacancies_per_search: VACANCIES_PER_SEARCH,
    // Fixed for the attempt, so reading the context in parts never sees it move.
    stop_searching_at: new Date(run.deadlineAt.getTime() - WEB_SEARCH_RESERVE_SECONDS * 1_000).toISOString(),
    waiting_for_the_next_search: pairs.filter((pair) => !pair.planned).length,
  };
}

export const webSearchRecordSchema = z.object({
  search_id: z.uuid(),
  query: z.string().min(1).max(4_000).describe("The exact words of the live web search you ran for this role and place"),
  outcome: z.enum(["results", "no_results", "blocked"]),
  vacancies: z.array(z.object({
    link: z.string().min(1).max(4_000).describe("The vacancy's own page, or the search result's link when you did not get further"),
    company: z.string().min(1).max(300),
    title: z.string().min(1).max(500),
    place: z.string().max(1_000).optional(),
    decision: z.enum(["saved", "already_known", "skipped"]),
    job_id: z.uuid().optional().describe("For saved and already_known: the job_id save_job returned"),
    reason: z.enum(SKIP_REASONS).optional().describe("For skipped: the first rule it failed"),
    opened_link: z.string().max(4_000).optional().describe("The page you opened to judge it, when it is not link"),
  })).max(VACANCIES_PER_SEARCH).default([]),
});

/** Checks what the assistant says about each vacancy against what the app knows. */
async function vacancyRows(tx: Tx, task: TaskRow, vacancies: z.infer<typeof webSearchRecordSchema>["vacancies"]) {
  const returned = new Set(searchJobIds(task));
  const links = vacancies.flatMap((vacancy) => [vacancy.link, vacancy.opened_link ?? ""]).filter(Boolean);
  const keys = vacancies.map((vacancy) => makeDedupeKey(vacancy.company, vacancy.title, vacancy.place));
  const inJobs = vacancies.length
    ? await tx.select({ id: jobs.id, url: jobs.url, dedupeKey: jobs.dedupeKey }).from(jobs).where(or(inArray(jobs.url, links), inArray(jobs.dedupeKey, keys)))
    : [];
  return vacancies.map((vacancy, index) => {
    const label = `Vacancy ${index + 1}`;
    if (vacancy.job_id && !returned.has(vacancy.job_id)) throw new WorkerHttpError(`${label}: job_id must be one that save_job returned to this search`, 400);
    const match = vacancy.job_id ?? inJobs.find((job) => job.url === vacancy.link || job.url === vacancy.opened_link || job.dedupeKey === keys[index])?.id ?? null;
    if (vacancy.decision !== "skipped" && !match) throw new WorkerHttpError(`${label}: ${vacancy.decision} needs the job_id that save_job returned`, 400);
    if (vacancy.decision === "skipped" && !vacancy.reason) throw new WorkerHttpError(`${label}: skipped needs a reason`, 400);
    return {
      position: index, linkHash: pageLinkHash(vacancy.link), identityHash: vacancyIdentityHash(vacancy.company, vacancy.title, vacancy.place),
      openedHash: vacancy.opened_link ? pageLinkHash(vacancy.opened_link) : null,
      known: match !== null, verified: match !== null && returned.has(match), jobId: match, reason: match ? null : vacancy.reason ?? null,
    };
  });
}

/** What the assistant does next, and the limit that ends the web part when one is reached. */
async function nextStep(tx: Tx, task: TaskRow, run: RunRow, pairs: PairRow[], maxJobs: number, now: Date) {
  const left = pairsToDo(pairs, run, task);
  const searchesLeft = Math.max(0, run.searchLimit - webSearchesUsed(pairs, run.evidence));
  const secondsLeft = Math.max(0, Math.floor((run.deadlineAt.getTime() - now.getTime()) / 1_000) - WEB_SEARCH_RESERVE_SECONDS);
  const postingsLeft = run.postingLimit === null ? null : Math.max(0, run.postingLimit - run.evidence.pages.length);
  const stop: WebSearchGapReason | null = secondsLeft === 0 ? "time_limit" : await reachedSaveLimit(tx, task, maxJobs) ? "vacancy_limit" : postingsLeft === 0 ? "posting_limit" : searchesLeft === 0 ? "search_limit" : null;
  return { left, stop, searchesLeft, secondsLeft, postingsLeft };
}

/**
 * The assistant's side of the plan: what it decided about the first vacancies
 * one live search returned. Whether the search counts is decided from what the
 * worker saw, so a claim alone never makes a pair checked.
 */
export async function recordWebSearch(task: TaskRow, input: z.infer<typeof webSearchRecordSchema>, tx: Tx) {
  if (!searchesTheWeb(task)) throw new WorkerHttpError("Public search is not enabled for this task", 403);
  const run = await loadRun(tx, task.id);
  if (!run || run.skipped) throw new WorkerHttpError("This search has no web search plan", 409);
  // Held until commit, as for save_job: no record is kept under preferences that just changed.
  const policy = await lockEffectiveSearchPolicy(tx);
  if (policy.policyHash !== run.policyHash) throw new WorkerHttpError("Search policy changed; reload get_task_context for the new searches", 409);
  let pairs = await loadPairs(tx, task.id);
  const pair = pairs.find((entry) => entry.id === input.search_id);
  if (!pair?.planned) throw new WorkerHttpError("search_id is not one of this search's web searches; reload get_task_context", 400);
  if (input.outcome === "results" ? !input.vacancies.length : input.vacancies.length) {
    throw new WorkerHttpError("results needs the vacancies you judged; no_results and blocked take none", 400);
  }
  const queryHash = searchWordsHash(input.query);
  if (!queryHash) throw new WorkerHttpError("query must hold the words you searched for", 400);
  if (pairs.some((entry) => entry.id !== pair.id && entry.queryHash === queryHash)) {
    throw new WorkerHttpError("That search is already recorded for another role and place. Each one needs its own live search", 400);
  }
  const rows = await vacancyRows(tx, task, input.vacancies);
  const seen = Object.values(run.evidence.searches).includes(queryHash);
  const already = webSearchPairStates(pairs, run.evidence).get(pair.id) === "checked";
  const now = new Date();
  // A confirmed pair is never replaced by an unconfirmed or blocked one.
  const keep = already && (!seen || input.outcome === "blocked");
  if (!keep) {
    await tx.update(webSearchPairs).set({ outcome: input.outcome, queryHash, recordedAt: now }).where(eq(webSearchPairs.id, pair.id));
    await tx.delete(webSearchVacancies).where(eq(webSearchVacancies.pairId, pair.id));
    if (rows.length) await tx.insert(webSearchVacancies).values(rows.map((row) => ({ pairId: pair.id, ...row })));
    pairs = await loadPairs(tx, task.id);
  }
  const step = await nextStep(tx, task, run, pairs, policy.settings.schedule.maxJobs, now);
  // Remembered as soon as it applies, so the report can say what cut the plan short.
  if (step.stop && step.left.length) await tx.update(webSearchRuns).set({ stopReason: step.stop, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
  await requireLiveLease(tx, task.id);
  const confirmed = keep || seen;
  return {
    outcome: keep ? "already_recorded" : "recorded",
    confirmed,
    ...(confirmed || input.outcome === "blocked" ? {} : { note: "The worker has not reported a live search with these words so far. If you searched with these exact words, go on and do not search again. If you used other words, record this search again with them; otherwise it stays unfinished." }),
    next_search: step.stop || !step.left.length ? null : pairForAssistant(step.left[0]),
    stop: step.left.length ? step.stop : "plan_finished",
    searches_left: step.searchesLeft, seconds_left: step.secondsLeft,
    ...(step.postingsLeft === null ? {} : { postings_left: step.postingsLeft }),
  };
}

export type WebSearchCoverage = {
  planned: number;
  checked: number;
  live_searches: number;
  complete: boolean;
  reason: WebSearchGapReason | null;
  new_matches: number;
  already_known: number;
  skipped: number;
} | { skipped_reason: WebSearchSkip };

/**
 * Ends a search's web part, however the search ended: decides what each pair
 * amounted to and freezes the report Activity shows. Null when the search
 * followed no plan.
 */
export async function finishWebSearchForTask(tx: Tx, task: TaskRow, now = new Date()): Promise<WebSearchCoverage | null> {
  if (task.kind !== "search") return null;
  const run = await loadRun(tx, task.id);
  if (!run) return null;
  const pairs = await loadPairs(tx, task.id);
  const states = webSearchPairStates(pairs, run.evidence);
  const checked = pairs.filter((pair) => states.get(pair.id) === "checked").map((pair) => pair.id);
  const vacancies = checked.length
    ? await tx.select({ vacancy: webSearchVacancies }).from(webSearchVacancies).innerJoin(webSearchPairs, eq(webSearchPairs.id, webSearchVacancies.pairId))
      .where(inArray(webSearchVacancies.pairId, checked)).orderBy(asc(webSearchPairs.runOrder), asc(webSearchVacancies.position))
    : [];
  const skipped = run.skipped as WebSearchSkip | null;
  const used = webSearchesUsed(pairs, run.evidence);
  const report: WebSearchReport = {
    version: 1,
    skipped,
    pairs: pairs.map((pair) => ({ role: pair.role, city: pair.city, countryCode: pair.countryCode, mode: pair.mode === "remote" ? "remote" : "office", workModes: pair.workModes, state: states.get(pair.id)!, missed: pair.missed })),
    limit: run.searchLimit,
    searches: used,
    reason: skipped ? null : webSearchGapReason({
      states: pairs.map((pair) => states.get(pair.id)!), leftOut: pairs.filter((pair) => !pair.planned).length, used, limit: run.searchLimit,
      stopReason: run.stopReason as WebSearchGapReason | null, unreadable: run.evidence.unreadable === true && Object.keys(run.evidence.searches).length === 0,
    }),
    known: skipped !== null || used > 0 || run.evidence.pages.length > 0 || failedWebCalls(run.evidence) > 0 || pairs.some((pair) => pair.outcome !== null),
    previousRunAt: run.previousRunAt?.toISOString() ?? null,
    vacancies: countWebVacancies(vacancies.map((row) => row.vacancy), { ...skipped ? { createdJobIds: new Set<string>(), watchlistJobIds: new Set<string>() } : await savedJobs(tx, task), pages: new Set(run.evidence.pages) }),
  };
  for (const state of ["checked", "blocked", "unconfirmed", "untried"] as const) {
    const ids = pairs.filter((pair) => states.get(pair.id) === state).map((pair) => pair.id);
    if (ids.length) await tx.update(webSearchPairs).set({ state }).where(inArray(webSearchPairs.id, ids));
  }
  await tx.update(webSearchRuns).set({ report, finishedAt: now, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
  if (skipped) return { skipped_reason: skipped };
  return {
    planned: pairs.length, checked: checkedPairs(report), live_searches: used, complete: webSearchComplete(report), reason: report.reason,
    new_matches: report.vacancies.new, already_known: report.vacancies.known,
    skipped: Object.values(report.vacancies.skipped).reduce((sum, count) => sum + count, 0),
  };
}

/** The finished reports of the searches a screen lists, by task. */
export async function getWebSearchReports(store: Tx | Database, taskIds: readonly string[]) {
  if (!taskIds.length) return new Map<string, WebSearchReport>();
  const rows = await store.select({ taskId: webSearchRuns.taskId, report: webSearchRuns.report }).from(webSearchRuns).where(and(inArray(webSearchRuns.taskId, [...taskIds]), isNotNull(webSearchRuns.report)));
  return new Map(rows.map((row) => [row.taskId, row.report!]));
}
