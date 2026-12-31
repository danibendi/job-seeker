import "server-only";

import { and, asc, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { getDb } from "@/db";
import { activityLog, agentTasks, companies, jobs, watchlistRoles, webSearchPairs, webSearchRuns, webSearchVacancies } from "@/db/schema";
import type { AgentTaskGrant } from "@/lib/agent-task-contract";
import { makeDedupeKey } from "@/lib/format";
import { loadEffectiveSearchPolicy, lockEffectiveSearchPolicy, type EffectiveSearchPolicySnapshot } from "@/lib/search-settings-store";
import { activeGrant, requireLiveLease, searchJobIds, watchlistWaits } from "@/lib/watchlist-checks";
import { assistantRoleId, comparableTitle } from "@/lib/watchlist-sources";
import {
  NO_WEB_SEARCH_EVIDENCE, WEB_SEARCH_RESERVE_SECONDS, countWebVacancies, knowsSearchWords, matchWebCalls, orderWebSearchPairs, pageLinkHash, releaseWebCall, sameVacancy, searchWordsHash,
  settleWebSearch, vacancyIdentityHash, webSearchGapReason, webSearchTargets, withoutSearches, type SavedVacancy, type WebSearchPairHistory,
} from "@/lib/web-search-plan";
import {
  SKIP_REASONS, VACANCIES_PER_SEARCH, WEB_SEARCH_LIMIT, checkedPairs, webSearchComplete, webSearchSkipLabel,
  type WebSearchCatchUp, type WebSearchEvidence, type WebSearchGapReason, type WebSearchPairState, type WebSearchReport, type WebSearchSkip,
} from "@/lib/web-search-report";
import { WorkerHttpError } from "@/lib/worker-auth";

type Database = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type TaskRow = typeof agentTasks.$inferSelect;
type RunRow = typeof webSearchRuns.$inferSelect;
type PairRow = typeof webSearchPairs.$inferSelect;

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
  /**
   * Finished live searches, numbered within this attempt, so a repeated report
   * changes nothing. One that failed without saying what for has no query. Each
   * names the plan the assistant had read when it began.
   */
  searches: z.array(z.object({ n: z.number().int().min(1).max(10_000), query: z.string().max(4_000), failed: z.boolean().optional(), plan: z.number().int().min(1).max(1_000_000) })).max(200).default([]),
  /** Finished live searches in this attempt, counted from its start: it stands even when one of them never arrives. */
  total_searches: z.number().int().min(0).max(10_000).default(0),
  /** Pages opened since this attempt's first live search, in order, and how many came before these. */
  pages: z.array(z.string().min(1).max(4_000)).max(200).default([]),
  pages_before: z.number().int().min(0).max(10_000).default(0),
  /** How many of them there are in this attempt, counted from its start. */
  opened_postings: z.number().int().min(0).max(10_000).default(0),
  /** The assistant program used the web without saying what for. */
  unreadable: z.boolean().optional(),
  stopped: z.enum(["time_limit", "search_limit", "posting_limit"]).optional(),
});
export type WebSearchUpdate = z.infer<typeof webSearchUpdateSchema>;

/** What the write that ends an attempt repeats: counts and reasons. Words that a worker names only there are taken out of the answer and prove nothing. */
export type WebSearchEnd = Pick<WebSearchUpdate, "total_searches" | "opened_postings" | "unreadable" | "stopped"> & Partial<Pick<WebSearchUpdate, "searches">>;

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

/** Whether this attempt's worker follows the plan. One that never started it reports nothing, so it gets no plan and no report. */
function followsPlan(run: Pick<RunRow, "attempt">, task: Pick<TaskRow, "attemptCount">) {
  return run.attempt === task.attemptCount;
}

/** The last search to end first: it alone decides what the next one takes up first. */
const LAST_TO_END = [desc(webSearchRuns.finishedAt), desc(webSearchRuns.taskId)];

/**
 * What every finished search since the last change of preferences did with each
 * pair, and which pairs the latest of them left unfinished.
 */
async function loadHistory(tx: Tx, taskId: string, policyHash: string): Promise<{ previousRunAt: Date | null; pairs: WebSearchPairHistory[] }> {
  const finished = and(ne(webSearchRuns.taskId, taskId), isNotNull(webSearchRuns.finishedAt));
  const [last] = await tx.select({ taskId: webSearchRuns.taskId, policyHash: webSearchRuns.policyHash, finishedAt: webSearchRuns.finishedAt }).from(webSearchRuns)
    .where(finished).orderBy(...LAST_TO_END).limit(1);
  if (!last || last.policyHash !== policyHash) return { previousRunAt: null, pairs: [] };
  const [changed] = await tx.select({ at: sql<string | null>`max(${webSearchRuns.finishedAt})::text` }).from(webSearchRuns).where(and(finished, ne(webSearchRuns.policyHash, policyHash)));
  const at = sql`coalesce(${webSearchPairs.recordedAt}, ${webSearchRuns.finishedAt})`;
  const pairs = await tx.select({
    pairIndex: webSearchPairs.pairIndex,
    missed: sql<boolean>`not bool_or(${webSearchPairs.taskId} = ${last.taskId} and ${webSearchPairs.state} = 'checked')`,
    checkedAt: sql<string | null>`max(${at}) filter (where ${webSearchPairs.state} = 'checked')`,
    attemptedAt: sql<string | null>`max(${at}) filter (where ${webSearchPairs.state} in ('checked', 'blocked', 'unconfirmed'))`,
  }).from(webSearchPairs).innerJoin(webSearchRuns, eq(webSearchRuns.taskId, webSearchPairs.taskId))
    .where(and(finished, eq(webSearchRuns.policyHash, policyHash), changed?.at ? sql`${webSearchRuns.finishedAt} > ${changed.at}::timestamptz` : undefined))
    .groupBy(webSearchPairs.pairIndex);
  const date = (value: string | null) => value === null ? null : new Date(value);
  return { previousRunAt: last.finishedAt, pairs: pairs.map((pair) => ({ ...pair, checkedAt: date(pair.checkedAt), attemptedAt: date(pair.attemptedAt) })) };
}

/** Writes the plan for the current preferences, replacing one made under others. Searches already used stay used, but prove nothing in the new plan. */
async function writePlan(tx: Tx, run: RunRow, policy: EffectiveSearchPolicySnapshot, now: Date) {
  const { targets, skipped } = webSearchTargets(policy.effectivePolicy);
  const history = await loadHistory(tx, run.taskId, policy.policyHash);
  await tx.delete(webSearchPairs).where(eq(webSearchPairs.taskId, run.taskId));
  const [planned] = await tx.update(webSearchRuns).set({ policyHash: policy.policyHash, plan: run.plan + 1, skipped, previousRunAt: history.previousRunAt, stopReason: null, updatedAt: now }).where(eq(webSearchRuns.taskId, run.taskId)).returning();
  if (targets.length) {
    await tx.insert(webSearchPairs).values(orderWebSearchPairs(targets.length, history.pairs).map(({ pairIndex, missed, runOrder }) => ({ taskId: run.taskId, pairIndex, missed, runOrder, ...targets[pairIndex] })));
  }
  return planned;
}

async function startWebSearch(tx: Tx, task: TaskRow, input: WebSearchUpdate, now: Date) {
  const policy = await loadEffectiveSearchPolicy(tx);
  let run = await loadRun(tx, task.id);
  // An attempt that asks again did not get the answer: its limits and its deadline stand.
  if (!run || !followsPlan(run, task)) {
    const used = run ? settleWebSearch(await loadPairs(tx, task.id), run.evidence).used : 0;
    const values = {
      attempt: task.attemptCount,
      // The limit is for the whole search with its retries; the operator's page limit is for each attempt.
      searchLimit: Math.min(WEB_SEARCH_LIMIT, used + (input.max_searches ?? WEB_SEARCH_LIMIT)),
      postingLimit: input.max_postings ?? null,
      deadlineAt: new Date(now.getTime() + (input.time_limit_seconds ?? 0) * 1_000),
      // A search tried again opens its report again; what it already covered stays.
      stopReason: null, report: null, finishedAt: null, updatedAt: now,
    };
    [run] = await tx.insert(webSearchRuns).values({ taskId: task.id, policyHash: policy.policyHash, plan: 0, evidence: NO_WEB_SEARCH_EVIDENCE, ...values })
      .onConflictDoUpdate({ target: webSearchRuns.taskId, set: values }).returning();
  }
  if (run.plan === 0 || run.policyHash !== policy.policyHash) run = await writePlan(tx, run, policy, now);
  const skipped = run.skipped as WebSearchSkip | null;
  // Without web searches to run, the worker starts its assistant only when Watchlist work is waiting.
  const watchlist = { watchlist_waits: await watchlistWaits(task, tx) };
  if (skipped) return { state: "skipped" as const, reason: skipped, message: `Web search skipped: ${webSearchSkipLabel(skipped).toLowerCase()}.`, ...watchlist };
  const pairs = await loadPairs(tx, task.id);
  const step = await webSearchStep(tx, task, run, pairs, policy.settings.schedule.maxJobs, now);
  if (step.stop) await tx.update(webSearchRuns).set({ stopReason: step.stop }).where(eq(webSearchRuns.taskId, task.id));
  return {
    state: "planned" as const, plan: run.plan, searches: pairs.length, searches_left: step.searchesLeft,
    ...(step.postingsLeft === null ? {} : { postings_left: step.postingsLeft }),
    // A limit already used up, or every pair checked by an earlier attempt.
    ...webSearchStop(step), ...watchlist,
  };
}

function mergeEvidence(run: RunRow, input: WebSearchUpdate, attempt: number): WebSearchEvidence {
  const { evidence } = run;
  const calls = { ...evidence.calls };
  for (const { n, query, failed, plan } of input.searches) {
    // The first report of a call stands: a repeated or conflicting one changes nothing. One made for an earlier plan is counted but proves nothing now, however late it arrives.
    calls[`${attempt}:${n}`] ??= { words: searchWordsHash(query) ?? "", plan, ...(failed ? { failed } : {}) };
  }
  const most = (counts: Record<string, number>, count: number) => ({ ...counts, [attempt]: Math.max(counts[attempt] ?? 0, count) });
  return {
    ...evidence, calls,
    pages: [...new Set([...evidence.pages, ...input.pages.map(pageLinkHash)])].slice(0, MAX_PAGES),
    total: most(evidence.total, input.total_searches),
    opened: most(evidence.opened, input.opened_postings),
    listed: most(evidence.listed, input.pages_before + input.pages.length),
    ...(input.unreadable ? { unreadable: attempt } : {}),
  };
}

async function reportWebSearch(tx: Tx, task: Pick<TaskRow, "id" | "attemptCount">, run: RunRow, input: WebSearchUpdate, now: Date) {
  const pairs = await loadPairs(tx, task.id);
  const evidence = matchWebCalls(pairs, mergeEvidence(run, input, task.attemptCount), run.plan);
  await tx.update(webSearchRuns).set({ evidence, ...(input.stopped ? { stopReason: input.stopped } : {}), updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
  return { used: settleWebSearch(pairs, evidence).used, wordsKnown: knowsSearchWords(evidence, task.attemptCount) };
}

/**
 * The worker's last word on its web use, sent with the write that ends an
 * attempt, so none of it depends on an earlier report arriving. Any searches or
 * pages in it prove nothing; webSearchAnswer takes their words out of the answer.
 */
export async function closeWebSearchReport(tx: Tx, task: TaskRow, input: WebSearchEnd | undefined, now: Date) {
  if (!input || !searchesTheWeb(task)) return;
  const run = await loadRun(tx, task.id);
  if (run && followsPlan(run, task)) await reportWebSearch(tx, task, run, { ...input, event: "stop", searches: [], pages: [], pages_before: 0 }, now);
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
    if (!run || !followsPlan(run, task)) throw new WorkerHttpError("This search has no web search plan to report on", 409);
    const { used, wordsKnown } = await reportWebSearch(tx, task, run, input, now);
    await requireLiveLease(tx, task.id);
    // The worker keeps the assistant's answer only when the app knows every search it could repeat.
    return { state: run.skipped ? "skipped" as const : "planned" as const, searches_left: Math.max(0, run.searchLimit - used), words_known: wordsKnown };
  });
}

/** Jobs this search verifiably saved, by the same marks as the vacancies it recorded. */
async function savedVacancies(tx: Tx, task: Pick<TaskRow, "id">): Promise<SavedVacancy[]> {
  const created = await tx.selectDistinct({ jobId: jobs.id, url: jobs.url, title: jobs.title, location: jobs.location, company: companies.name })
    .from(activityLog).innerJoin(jobs, eq(jobs.id, activityLog.jobId)).innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(and(eq(activityLog.type, "job_discovered"), sql`${activityLog.payload}->>'task_id' = ${task.id}`));
  if (!created.length) return [];
  const watchlist = await tx.select({ jobId: watchlistRoles.jobId }).from(watchlistRoles)
    .where(and(eq(watchlistRoles.decision, "saved"), eq(watchlistRoles.decidedByTaskId, task.id), inArray(watchlistRoles.jobId, created.map(({ jobId }) => jobId))));
  const fromWatchlist = new Set(watchlist.map((row) => row.jobId));
  return created.map(({ jobId, url, title, location, company }) => ({
    jobId, linkHash: url ? pageLinkHash(url) : null, identityHash: vacancyIdentityHash(company, title, location), watchlist: fromWatchlist.has(jobId),
  }));
}

/** The limit save_job applies: every job saved for this search, whichever source brought it. */
async function reachedSaveLimit(tx: Tx, task: Pick<TaskRow, "id" | "payload">, maxJobs: number) {
  if (task.payload.admissionMode === "full_ingestion") return false;
  const [count] = await tx.select({ total: sql<number>`count(*)::int` }).from(activityLog).where(and(eq(activityLog.type, "job_discovered"), sql`${activityLog.payload}->>'search_task_id' = ${task.id}`));
  return (count?.total ?? 0) >= maxJobs;
}

/**
 * What this attempt still has to search, and the limit that ends the web part
 * when one is reached: pairs neither checked before nor recorded in this
 * attempt, as many as there are searches left. A search recorded before the
 * worker's report of it arrives is counted too, so none is offered in its place.
 */
async function webSearchStep(tx: Tx, task: TaskRow, run: RunRow, pairs: readonly PairRow[], maxJobs: number, now: Date) {
  const { states, used } = settleWebSearch(pairs, run.evidence);
  const mine = pairs.filter((pair) => pair.outcome !== null && pair.attempt === task.attemptCount);
  const left = pairs.filter((pair) => states.get(pair.id) !== "checked" && !mine.includes(pair));
  const claimed = mine.filter((pair) => states.get(pair.id) === "unconfirmed").length;
  const searchesLeft = Math.max(0, run.searchLimit - used - claimed);
  const secondsLeft = Math.max(0, Math.floor((run.deadlineAt.getTime() - now.getTime()) / 1_000) - WEB_SEARCH_RESERVE_SECONDS);
  const postingsLeft = run.postingLimit === null ? null : Math.max(0, run.postingLimit - (run.evidence.opened[task.attemptCount] ?? 0));
  const stop: WebSearchGapReason | null = !left.length ? null
    : secondsLeft === 0 ? "time_limit" : await reachedSaveLimit(tx, task, maxJobs) ? "vacancy_limit" : postingsLeft === 0 ? "posting_limit" : searchesLeft === 0 ? "search_limit" : null;
  return { next: stop ? [] : left.slice(0, searchesLeft), left: left.length, stop, searchesLeft, secondsLeft, postingsLeft };
}

/** Why nothing is handed out, when nothing is. */
function webSearchStop(step: Awaited<ReturnType<typeof webSearchStep>>) {
  return step.stop ? { stop: step.stop } : step.left ? {} : { stop: "plan_finished" as const };
}

function pairForAssistant(pair: PairRow) {
  return {
    search_id: pair.id, role: pair.role, place: `${pair.city}, ${pair.countryCode}`,
    ...(pair.mode === "remote" ? { work: "remote" } : { work: pair.workModes, within_km: pair.radiusKm }),
    ...(pair.missed ? { missed_last_time: true } : {}),
  };
}

/**
 * The web_search part of a search's context with the number of its plan, or
 * null when its worker follows none. Preferences changed since the plan was
 * made give a new one.
 */
export async function webSearchTaskContext(task: TaskRow, policy: EffectiveSearchPolicySnapshot, tx: Tx) {
  if (!searchesTheWeb(task)) return null;
  let run = await readRun(tx, task.id);
  if (!run || !followsPlan(run, task)) return null;
  if (run.policyHash !== policy.policyHash) {
    run = (await loadRun(tx, task.id))!;
    if (run.policyHash !== policy.policyHash) run = await writePlan(tx, run, policy, new Date());
    await requireLiveLease(tx, task.id);
  }
  const { plan } = run;
  if (run.skipped) return { plan, skipped: webSearchSkipLabel(run.skipped as WebSearchSkip) };
  const step = await webSearchStep(tx, task, run, await loadPairs(tx, task.id), policy.settings.schedule.maxJobs, new Date());
  if (step.stop && step.stop !== run.stopReason) {
    // The assistant is told to stop here, and may never come back to say why.
    await tx.update(webSearchRuns).set({ stopReason: step.stop }).where(eq(webSearchRuns.taskId, task.id));
    await requireLiveLease(tx, task.id);
  }
  return {
    plan,
    searches: step.next.map(pairForAssistant),
    ...webSearchStop(step),
    searches_left: step.searchesLeft,
    vacancies_per_search: VACANCIES_PER_SEARCH,
    // Fixed for the attempt, so reading the context in parts never sees it move.
    stop_searching_at: new Date(run.deadlineAt.getTime() - WEB_SEARCH_RESERVE_SECONDS * 1_000).toISOString(),
    waiting_for_the_next_search: step.left - step.next.length,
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

/** Jobs whose address is one of these but for its query and fragment, which may hold tracking parts. Compare the pages themselves with pageLinkHash. */
export function jobsNearAddress(links: readonly string[]) {
  const addresses = links.flatMap((link) => [link, assistantRoleId(link) ?? link]).map((link) => link.split(/[?#]/)[0].replace(/\/+$/, "").toLowerCase());
  return inArray(sql`lower(rtrim(regexp_replace(${jobs.url}, '[?#].*$', ''), '/'))`, addresses);
}

/** Checks what the assistant says about each vacancy against what the app knows. */
async function vacancyRows(tx: Tx, task: TaskRow, vacancies: z.infer<typeof webSearchRecordSchema>["vacancies"], pairs: readonly PairRow[]) {
  if (!vacancies.length) return [];
  // One job in two of the plan's cities is two vacancies, however alike they read.
  const cities = [...new Set(pairs.map((pair) => comparableTitle(pair.city)).filter(Boolean))].sort((left, right) => right.length - left.length);
  const citiesIn = (place: string | null | undefined) => {
    // The longest name first, and each part of a place read once: New York is not York.
    let rest = ` ${comparableTitle(place ?? "")} `;
    return cities.filter((city) => rest !== (rest = rest.replaceAll(` ${city} `, " | ")));
  };
  const elsewhere = (place: string | null, other: string | undefined) => {
    const [here, there] = [citiesIn(place), citiesIn(other)];
    return here.length > 0 && there.length > 0 && !here.some((city) => there.includes(city));
  };
  const returned = new Set(searchJobIds(task));
  const links = vacancies.flatMap((vacancy) => [vacancy.link, vacancy.opened_link ?? ""]).filter(Boolean);
  const keys = vacancies.map((vacancy) => makeDedupeKey(vacancy.company, vacancy.title, vacancy.place));
  const named = vacancies.flatMap((vacancy) => vacancy.job_id ? [vacancy.job_id] : []);
  const inJobs = await tx.select({ id: jobs.id, url: jobs.url, title: jobs.title, location: jobs.location, dedupeKey: jobs.dedupeKey, company: companies.name }).from(jobs).innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(or(jobsNearAddress(links), inArray(jobs.dedupeKey, keys), ...(named.length ? [inArray(jobs.id, named)] : [])));
  return vacancies.map((vacancy, index) => {
    const label = `Vacancy ${index + 1}`;
    const pages = [vacancy.link, ...(vacancy.opened_link ? [vacancy.opened_link] : [])].map(pageLinkHash);
    const samePage = (job: (typeof inJobs)[number]) => job.url !== null && pages.includes(pageLinkHash(job.url));
    const sameNames = (job: (typeof inJobs)[number]) => sameVacancy({ company: job.company, title: job.title }, vacancy) && !elsewhere(job.location, vacancy.place);
    const job = vacancy.job_id
      ? inJobs.find(({ id }) => id === vacancy.job_id)
      : inJobs.find(samePage) ?? inJobs.find((entry) => entry.dedupeKey === keys[index] && sameNames(entry));
    if (vacancy.job_id && !returned.has(vacancy.job_id)) throw new WorkerHttpError(`${label}: job_id must be one that save_job returned to this search`, 400);
    if (vacancy.job_id && !(job && (samePage(job) || sameNames(job)))) {
      throw new WorkerHttpError(`${label}: job_id belongs to another vacancy. Use the company, title and place you saved, or give the page you saved it from as opened_link`, 400);
    }
    if (vacancy.decision !== "skipped" && !job) throw new WorkerHttpError(`${label}: ${vacancy.decision} needs the job_id that save_job returned`, 400);
    if (vacancy.decision === "skipped" && !vacancy.reason) throw new WorkerHttpError(`${label}: skipped needs a reason`, 400);
    return {
      position: index, linkHash: pageLinkHash(vacancy.link), identityHash: vacancyIdentityHash(vacancy.company, vacancy.title, vacancy.place),
      openedHash: vacancy.opened_link ? pageLinkHash(vacancy.opened_link) : null,
      known: job !== undefined, verified: job !== undefined && returned.has(job.id), jobId: job?.id ?? null, reason: job ? null : vacancy.reason ?? null,
    };
  });
}

/**
 * The assistant's side of the plan: what it decided about the first vacancies
 * one live search returned. Whether the search counts is decided from what the
 * worker saw, so a claim alone never makes a pair checked.
 */
export async function recordWebSearch(task: TaskRow, input: z.infer<typeof webSearchRecordSchema>, tx: Tx) {
  if (!searchesTheWeb(task)) throw new WorkerHttpError("Public search is not enabled for this task", 403);
  let run = await loadRun(tx, task.id);
  if (!run || !followsPlan(run, task) || run.skipped) throw new WorkerHttpError("This search has no web search plan", 409);
  // Held until commit, as for save_job: no record is kept under preferences that just changed.
  const policy = await lockEffectiveSearchPolicy(tx);
  if (policy.policyHash !== run.policyHash) throw new WorkerHttpError("Search policy changed; reload get_task_context for the new searches", 409);
  let pairs = await loadPairs(tx, task.id);
  const pair = pairs.find((entry) => entry.id === input.search_id);
  if (!pair) throw new WorkerHttpError("search_id is not one of this search's web searches; reload get_task_context", 400);
  if (input.outcome === "results" ? !input.vacancies.length : input.vacancies.length) {
    throw new WorkerHttpError("results needs the vacancies you judged; no_results and blocked take none", 400);
  }
  const queryHash = searchWordsHash(input.query);
  if (!queryHash) throw new WorkerHttpError("query must hold the words you searched for", 400);
  const now = new Date();
  const state = settleWebSearch(pairs, run.evidence).states.get(pair.id);
  const repeated = pair.outcome === input.outcome && pair.queryHash === queryHash && pair.attempt === task.attemptCount;
  // What is confirmed stays as it was first recorded, and so does a blocked search sent twice.
  const keep = state === "checked" || (state === "blocked" && repeated);
  if (!keep) {
    const rows = await vacancyRows(tx, task, input.vacancies, pairs);
    // A record sent again keeps its turn: when two pairs name the same words, the first one gets the search.
    await tx.update(webSearchPairs).set({ outcome: input.outcome, queryHash, attempt: task.attemptCount, recordedAt: repeated ? pair.recordedAt : now }).where(eq(webSearchPairs.id, pair.id));
    await tx.delete(webSearchVacancies).where(eq(webSearchVacancies.pairId, pair.id));
    if (rows.length) await tx.insert(webSearchVacancies).values(rows.map((row) => ({ pairId: pair.id, ...row })));
    pairs = await loadPairs(tx, task.id);
    const evidence = matchWebCalls(pairs, releaseWebCall(run.evidence, pair.id), run.plan);
    [run] = await tx.update(webSearchRuns).set({ evidence, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id)).returning();
  }
  const step = await webSearchStep(tx, task, run, pairs, policy.settings.schedule.maxJobs, now);
  // Remembered as soon as it applies, so the report can say what cut the plan short.
  if (step.stop) await tx.update(webSearchRuns).set({ stopReason: step.stop, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
  await requireLiveLease(tx, task.id);
  const confirmed = settleWebSearch(pairs, run.evidence).states.get(pair.id) !== "unconfirmed";
  return {
    outcome: keep ? "already_recorded" : "recorded",
    confirmed,
    ...(confirmed || input.outcome === "blocked" ? {} : { note: "The worker has not reported a live search with these words for this role and place so far. If you searched with these exact words, go on and do not search again. If you used other words, record this search again with them. One live search counts for one role and place only; without its own it stays unfinished." }),
    next_search: step.next.length ? pairForAssistant(step.next[0]) : null,
    stop: null, ...webSearchStop(step),
    searches_left: step.searchesLeft, seconds_left: step.secondsLeft,
    ...(step.postingsLeft === null ? {} : { postings_left: step.postingsLeft }),
  };
}

/**
 * Takes the words this search looked for and links out of what is written about
 * it, as its report holds targets and counts only. An attempt that follows no
 * plan keeps its text as it is.
 */
export async function webSearchAnswer(tx: Tx, task: Pick<TaskRow, "id" | "attemptCount">, last?: WebSearchEnd): Promise<(text: string) => string> {
  const run = await readRun(tx, task.id);
  if (!run || !followsPlan(run, task)) return (text) => text;
  const hashes = [...Object.values(run.evidence.calls).map((call) => call.words), ...(await loadPairs(tx, task.id)).map((pair) => pair.queryHash ?? ""), ...(last?.searches ?? []).map((search) => searchWordsHash(search.query) ?? "")].filter(Boolean);
  return (text) => withoutSearches(text, hashes) || "The search ended.";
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
 * followed no plan, or when an attempt that followed none completed it: what
 * that attempt searched is unknown, so there is no report, but the pairs
 * earlier attempts confirmed still count for the next search's order.
 */
export async function finishWebSearchForTask(tx: Tx, task: TaskRow, now = new Date(), ended: "completed" | "stopped" = "stopped"): Promise<WebSearchCoverage | null> {
  if (task.kind !== "search") return null;
  const run = await loadRun(tx, task.id);
  if (!run) return null;
  const pairs = await loadPairs(tx, task.id);
  const { states, used } = settleWebSearch(pairs, run.evidence);
  for (const state of ["checked", "blocked", "unconfirmed", "untried"] as const) {
    const ids = pairs.filter((pair) => states.get(pair.id) === state).map((pair) => pair.id);
    if (ids.length) await tx.update(webSearchPairs).set({ state }).where(inArray(webSearchPairs.id, ids));
  }
  if (ended === "completed" && !followsPlan(run, task)) {
    await tx.update(webSearchRuns).set({ report: null, finishedAt: now, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
    return null;
  }
  const inState = (state: WebSearchPairState) => pairs.filter((pair) => states.get(pair.id) === state);
  const checked = inState("checked").map((pair) => pair.id);
  const vacancies = checked.length
    ? await tx.select({ vacancy: webSearchVacancies }).from(webSearchVacancies).innerJoin(webSearchPairs, eq(webSearchPairs.id, webSearchVacancies.pairId))
      .where(inArray(webSearchVacancies.pairId, checked)).orderBy(asc(webSearchPairs.runOrder), asc(webSearchVacancies.position))
    : [];
  const skipped = run.skipped as WebSearchSkip | null;
  const claimed = inState("unconfirmed").filter((pair) => pair.attempt === run.attempt).length;
  const settled = checked.length + inState("blocked").length;
  const counted = countWebVacancies(vacancies.map((row) => row.vacancy), {
    saved: skipped ? [] : await savedVacancies(tx, task), pages: new Set(run.evidence.pages), unfinished: settled < pairs.length && used > settled,
    unlisted: Object.entries(run.evidence.opened).reduce((sum, [attempt, count]) => sum + Math.max(0, count - (run.evidence.listed[attempt] ?? 0)), 0),
  });
  // An assistant that saw a limit coming and finished says nothing about it.
  const stopReason = run.stopReason as WebSearchGapReason | null
    ?? (ended === "completed" && !skipped && settled < pairs.length ? (await webSearchStep(tx, task, run, pairs, (await loadEffectiveSearchPolicy(tx)).settings.schedule.maxJobs, now)).stop : null);
  const report: WebSearchReport = {
    version: 1,
    skipped,
    pairs: pairs.map((pair) => ({ role: pair.role, city: pair.city, countryCode: pair.countryCode, mode: pair.mode === "remote" ? "remote" : "office", workModes: pair.workModes, state: states.get(pair.id)!, missed: pair.missed })),
    limit: run.searchLimit,
    searches: used,
    reason: skipped ? null : webSearchGapReason({
      states: [...states.values()], used: used + claimed, limit: run.searchLimit,
      stopReason, unreadable: run.evidence.unreadable === run.attempt,
    }),
    known: skipped !== null || stopReason !== null || counted.distinct > 0 || Object.keys(run.evidence.total).length > 0 || pairs.some((pair) => pair.outcome !== null),
    previousRunAt: run.previousRunAt?.toISOString() ?? null,
    vacancies: counted,
  };
  await tx.update(webSearchRuns).set({ report, finishedAt: now, updatedAt: now }).where(eq(webSearchRuns.taskId, task.id));
  if (skipped) return { skipped_reason: skipped };
  return {
    planned: pairs.length, checked: checkedPairs(report), live_searches: used, complete: webSearchComplete(report), reason: report.reason,
    new_matches: report.vacancies.new, already_known: report.vacancies.known,
    skipped: Object.values(report.vacancies.skipped).reduce((sum, count) => sum + count, 0),
  };
}

/**
 * The finished reports of the searches a screen lists, by task, each with which
 * of its gaps were checked since and by which search. That is read from every
 * search, also from those the screen does not list.
 */
export async function getWebSearchReports(store: Tx | Database, taskIds: readonly string[]) {
  const reports = new Map<string, { report: WebSearchReport; later: Map<number, WebSearchCatchUp> | null }>();
  if (!taskIds.length) return reports;
  const listed = and(inArray(webSearchRuns.taskId, [...taskIds]), isNotNull(webSearchRuns.report));
  const rows = await store.select({ taskId: webSearchRuns.taskId, report: webSearchRuns.report }).from(webSearchRuns).where(listed);
  const [last] = await store.select({ taskId: webSearchRuns.taskId }).from(webSearchRuns).where(isNotNull(webSearchRuns.finishedAt)).orderBy(...LAST_TO_END).limit(1);
  for (const row of rows) reports.set(row.taskId, { report: row.report!, later: row.taskId === last?.taskId ? null : new Map() });
  // The first to check the same role and place since, with at least its work modes and its area.
  // When it was checked decides, not when its search ended: an old search can be tried again.
  const other = alias(webSearchPairs, "other_pairs");
  const [own, since] = [alias(agentTasks, "own_task"), alias(agentTasks, "later_task")];
  const gaps = await store.selectDistinctOn([webSearchPairs.taskId, webSearchPairs.runOrder], { taskId: webSearchPairs.taskId, runOrder: webSearchPairs.runOrder, askedAt: own.createdAt, by: { taskId: since.id, askedAt: since.createdAt } }).from(webSearchPairs)
    .innerJoin(webSearchRuns, eq(webSearchRuns.taskId, webSearchPairs.taskId))
    .innerJoin(other, and(
      eq(other.state, "checked"), sql`${other.recordedAt} > ${webSearchRuns.finishedAt}`,
      sql`lower(${other.role}) = lower(${webSearchPairs.role})`, sql`lower(${other.city}) = lower(${webSearchPairs.city})`,
      eq(other.countryCode, webSearchPairs.countryCode), eq(other.mode, webSearchPairs.mode),
      sql`${other.workModes} @> ${webSearchPairs.workModes}`, sql`coalesce(${other.radiusKm}, 0) >= coalesce(${webSearchPairs.radiusKm}, 0)`,
    ))
    .innerJoin(own, eq(own.id, webSearchPairs.taskId)).innerJoin(since, eq(since.id, other.taskId))
    .where(and(listed, ne(webSearchPairs.state, "checked")))
    .orderBy(asc(webSearchPairs.taskId), asc(webSearchPairs.runOrder), asc(other.recordedAt));
  for (const { taskId, runOrder, askedAt, by } of gaps) reports.get(taskId)?.later?.set(runOrder, { ...by, older: by.askedAt < askedAt });
  return reports;
}
