import { CV_TAILORING_PURPOSE } from "@/lib/cv-tailoring";
import { MOVED_TO_CLOSED_DAYS } from "@/lib/posting-status";
import "server-only";
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { getDb, hasDatabase } from "@/db";
import {
  activityLog,
  agentExecutionSettings,
  agentScheduleOccurrences,
  agentTasks,
  agentWorkerContacts,
  agentWorkerPauses,
  automationRuns,
  companies,
  cvDocuments,
  cvTailorings,
  cvVariants,
  feedback,
  interviews,
  interviewers,
  jobs,
  jobPostingOpens,
  jobStatusHistory,
  linkedinSnapshots,
  notificationPreferences,
  rejections,
  prepBriefs,
  requests,
  searchReviews,
  searchSettings,
  weeklyTargets,
  type JobStatus,
} from "@/db/schema";
import {
  computeAssistantStatus,
  getMostRecentElapsedDueOccurrence,
  interruptedRequestIdsFor,
  requestsWithTakenTasks,
  isInterruptedTask,
  taskWaitReason,
  workerSeenSinceQueued,
  type AssistantStatus,
} from "@/lib/assistant-status";
import { closedReviewTaskIds, reviewTaskTarget } from "@/lib/search-review";
import { finishedLinkedinReadings } from "@/lib/linkedin-pacing-store";
import { readSigninCardKind } from "@/lib/linkedin-connection-store";
import { DEFAULT_SEARCH_SETTINGS, normalizeLocations, normalizeRemote, normalizeSchedule, type SearchSettingsValues } from "@/lib/settings";
import { DEFAULT_TIME_ZONE, isValidTimeZone, startOfWeek } from "@/lib/time";
import { OWNER_CANCEL_REASONS } from "@/lib/owner-cancel";
import { APPLY_PROMPT_STATUSES } from "@/lib/review";
import { getWorkspace } from "@/lib/workspace";
import { DEFAULT_WORKSPACE, WORKSPACE_ID } from "@/lib/workspace-values";
import { roleName } from "@/lib/format";
import type { WebSearchLater, WebSearchReport } from "@/lib/web-search-report";
import { getWebSearchReports } from "@/lib/web-search-store";
import { workerRegistry } from "@/lib/worker-auth";
import { supportedExecutor } from "@/lib/executor-options";
import { executorsWithOfflineUnpausedSibling, heldExecutors } from "@/lib/worker-pauses";

export const DEFAULT_NOTIFICATION_PREFERENCES = {
  highFitJobs: false, interviewReminders: false, followUpsDue: false, automationFailures: false,
  dailySummary: false, weeklyDigest: false, tailoringReady: false, requestAnswered: false, watchlistFindings: false,
  interviewReminderHours: 24, minimumFitScore: 80, timeZone: DEFAULT_TIME_ZONE,
};

export function settingsFromRow(row: typeof searchSettings.$inferSelect | undefined): SearchSettingsValues {
  if (!row) return DEFAULT_SEARCH_SETTINGS;
  return {
    minimumFitScore: row.minimumFitScore,
    followUpDays: row.followUpDays,
    targetRoles: row.targetRoles,
    languages: row.languages,
    excludedCompanies: row.excludedCompanies,
    excludedKeywords: row.excludedKeywords,
    locations: normalizeLocations(row.locations),
    workModes: row.workModes,
    remote: normalizeRemote(row.remote),
    schedule: normalizeSchedule(row.schedule),
    tailorCvSuggestions: row.tailorCvSuggestions,
    notesMd: row.notesMd,
  };
}

export async function getSearchSettings(): Promise<SearchSettingsValues> {
  if (!hasDatabase()) return DEFAULT_SEARCH_SETTINGS;
  const [row] = await getDb().select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1);
  return settingsFromRow(row);
}

/** The workspace time zone used for display and scheduling. */
export async function getAppTimeZone() {
  if (!hasDatabase()) return DEFAULT_TIME_ZONE;
  const [rows, workspace] = await Promise.all([
    getDb().select({ timeZone: notificationPreferences.timeZone }).from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1),
    getWorkspace(),
  ]);
  return rows[0]?.timeZone && isValidTimeZone(rows[0].timeZone) ? rows[0].timeZone : workspace.timeZone;
}

type DbLike = ReturnType<typeof getDb> | Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

function defaultAssistantStatus(assistantLabel = DEFAULT_WORKSPACE.assistantLabel, timeZone = DEFAULT_TIME_ZONE): AssistantStatus {
  return computeAssistantStatus({
    assistantLabel,
    timeZone,
    chosenExecutors: [],
    registeredWorkers: [],
    workerContacts: [],
    workerPauses: [],
    runningTasks: [],
    waitingRequests: 0,
    lastSuccessfulSearchAt: null,
    schedule: DEFAULT_SEARCH_SETTINGS.schedule,
    hasElapsedScheduleOccurrence: false,
  });
}

async function loadAssistantStatus(
  store: DbLike,
  options: {
    settings: SearchSettingsValues;
    timeZone: string;
    assistantLabel: string;
    now: Date;
    sequential?: boolean;
    runningTasks?: Array<Pick<typeof agentTasks.$inferSelect, "id" | "kind" | "executor" | "status" | "requestId" | "claimedBy" | "leaseExpiresAt" | "startedAt" | "updatedAt" | "createdAt">>;
    workerPauses?: Array<typeof agentWorkerPauses.$inferSelect>;
    workerContacts?: Array<typeof agentWorkerContacts.$inferSelect>;
    waitingRequests?: number;
  },
) {
  const { settings, timeZone, assistantLabel, now, sequential = false } = options;
  const elapsedDue = getMostRecentElapsedDueOccurrence(settings.schedule, timeZone, now);

  const readExecution = () => store.select({
    searchExecutor: agentExecutionSettings.searchExecutor,
    evaluationExecutor: agentExecutionSettings.evaluationExecutor,
    searchSources: agentExecutionSettings.searchSources,
  }).from(agentExecutionSettings).where(eq(agentExecutionSettings.id, WORKSPACE_ID)).limit(1).then((rows) => rows[0]);
  const readContacts = () => options.workerContacts
    ? Promise.resolve(options.workerContacts)
    : store.select().from(agentWorkerContacts);
  const readPauses = () => options.workerPauses
    ? Promise.resolve(options.workerPauses)
    : store.select().from(agentWorkerPauses).orderBy(asc(agentWorkerPauses.pausedAt));
  const readRunning = () => options.runningTasks
    ? Promise.resolve(options.runningTasks)
    : store.select({
      id: agentTasks.id,
      kind: agentTasks.kind,
      executor: agentTasks.executor,
      status: agentTasks.status,
      requestId: agentTasks.requestId,
      claimedBy: agentTasks.claimedBy,
      leaseExpiresAt: agentTasks.leaseExpiresAt,
      startedAt: agentTasks.startedAt,
      updatedAt: agentTasks.updatedAt,
      createdAt: agentTasks.createdAt,
    }).from(agentTasks).where(eq(agentTasks.status, "running")).orderBy(asc(agentTasks.startedAt));
  const readWaiting = () => options.waitingRequests !== undefined
    ? Promise.resolve(options.waitingRequests)
    : store.select({ count: sql<number>`count(*)::int` }).from(requests).where(inArray(requests.status, ["open", "in_progress"])).then((rows) => rows[0]?.count ?? 0);
  const readLatestTaskSearch = () => store.select({ completedAt: agentTasks.completedAt, startedAt: agentTasks.startedAt })
    .from(agentTasks)
    .where(and(eq(agentTasks.kind, "search"), eq(agentTasks.status, "succeeded")))
    .orderBy(sql`coalesce(${agentTasks.completedAt}, ${agentTasks.startedAt}) desc nulls last`)
    .limit(1);
  const readLatestLegacySearch = () => store.select({ completedAt: automationRuns.completedAt, startedAt: automationRuns.startedAt })
    .from(automationRuns)
    .where(and(inArray(automationRuns.workflow, ["daily_search", "search"]), eq(automationRuns.status, "succeeded")))
    .orderBy(sql`coalesce(${automationRuns.completedAt}, ${automationRuns.startedAt}) desc nulls last`)
    .limit(1);
  const readOpenSearches = () => store.select({ status: agentTasks.status, leaseExpiresAt: agentTasks.leaseExpiresAt }).from(agentTasks)
    .where(and(eq(agentTasks.kind, "search"), inArray(agentTasks.status, ["queued", "running"])));
  const readElapsedOccurrence = () => elapsedDue
    ? store.select({ key: agentScheduleOccurrences.occurrenceKey })
      .from(agentScheduleOccurrences)
      .where(eq(agentScheduleOccurrences.occurrenceKey, elapsedDue.occurrenceKey))
      .limit(1)
    : Promise.resolve([]);

  let executionRow: Awaited<ReturnType<typeof readExecution>>;
  let workerContacts: Awaited<ReturnType<typeof readContacts>>;
  let workerPauses: Awaited<ReturnType<typeof readPauses>>;
  let runningTasks: Awaited<ReturnType<typeof readRunning>>;
  let waitingRequests: number;
  let latestTaskSearch: Awaited<ReturnType<typeof readLatestTaskSearch>>;
  let latestLegacySearch: Awaited<ReturnType<typeof readLatestLegacySearch>>;
  let openSearches: Awaited<ReturnType<typeof readOpenSearches>>;
  let elapsedOccurrence: Awaited<ReturnType<typeof readElapsedOccurrence>>;

  if (sequential) {
    executionRow = await readExecution();
    workerContacts = await readContacts();
    workerPauses = await readPauses();
    runningTasks = await readRunning();
    waitingRequests = await readWaiting();
    latestTaskSearch = await readLatestTaskSearch();
    latestLegacySearch = await readLatestLegacySearch();
    openSearches = await readOpenSearches();
    elapsedOccurrence = await readElapsedOccurrence();
  } else {
    [
      executionRow,
      workerContacts,
      workerPauses,
      runningTasks,
      waitingRequests,
      latestTaskSearch,
      latestLegacySearch,
      openSearches,
      elapsedOccurrence,
    ] = await Promise.all([
      readExecution(),
      readContacts(),
      readPauses(),
      readRunning(),
      readWaiting(),
      readLatestTaskSearch(),
      readLatestLegacySearch(),
      readOpenSearches(),
      readElapsedOccurrence(),
    ]);
  }

  const searchDates = [
    latestTaskSearch[0]?.completedAt ?? latestTaskSearch[0]?.startedAt ?? null,
    latestLegacySearch[0]?.completedAt ?? latestLegacySearch[0]?.startedAt ?? null,
  ].filter((date): date is Date => Boolean(date));
  const lastSuccessfulSearchAt = searchDates.sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const searchExecutor = supportedExecutor(executionRow?.searchExecutor);
  const evaluationExecutor = supportedExecutor(executionRow?.evaluationExecutor);
  const configuredSources = executionRow?.searchSources ?? [];
  const linkedinIsOnlySource = configuredSources.length > 0 && configuredSources.every((source) => source === "linkedin");

  // While a sign-in runs, the status says what its card in Settings shows.
  const signinCard = runningTasks.some((task) => task.kind === "linkedin_signin") ? await readSigninCardKind(store) : undefined;

  const status = computeAssistantStatus({
    assistantLabel,
    timeZone,
    now,
    chosenExecutors: [searchExecutor, evaluationExecutor],
    executorAssignments: { search: searchExecutor, evaluation: evaluationExecutor },
    registeredWorkers: registeredWorkers(),
    workerContacts,
    workerPauses,
    runningTasks,
    signinCard,
    waitingRequests,
    openSearches,
    noSearchSource: !executionRow?.searchSources.length,
    lastSuccessfulSearchAt,
    schedule: settings.schedule,
    // LinkedIn is read at its own time each day, not at the scheduled one. With
    // LinkedIn as the only source the scheduled time queues nothing, which is not a missed search.
    hasElapsedScheduleOccurrence: elapsedOccurrence.length > 0 || linkedinIsOnlySource,
  });

  return { status, lastSuccessfulSearchAt, workerContacts, workerPauses };
}

/** What each waiting task waits for, by its own executor and what was last seen of its workers. */
function taskWaits(options: {
  assistantLabel: string;
  workerPauses: Array<typeof agentWorkerPauses.$inferSelect>;
  workerContacts: Array<typeof agentWorkerContacts.$inferSelect>;
  now: Date;
}) {
  const { assistantLabel, workerPauses, workerContacts, now } = options;
  const registry = registeredWorkers();
  return (task: Parameters<typeof taskWaitReason>[0]["task"]) =>
    taskWaitReason({ task, assistantLabel, registeredWorkers: registry, workerContacts, workerPauses, now });
}

const waitingTaskColumns = {
  id: agentTasks.id,
  requestId: agentTasks.requestId,
  status: agentTasks.status,
  executor: agentTasks.executor,
  availableAt: agentTasks.availableAt,
  updatedAt: agentTasks.updatedAt,
  leaseExpiresAt: agentTasks.leaseExpiresAt,
};

function requestWaitReasonsFor(tasks: Array<Parameters<typeof taskWaitReason>[0]["task"] & { requestId: string | null }>, wait: ReturnType<typeof taskWaits>): Record<string, string> {
  return Object.fromEntries(tasks.flatMap((task) => task.requestId ? [[task.requestId, wait(task).reason]] : []));
}

/** Whether Activity's status row offers Resume right now: a usage-limit pause is holding the assistant. */
export async function isAssistantResumable() {
  if (!hasDatabase()) return false;
  const [settings, timeZone, workspace] = await Promise.all([getSearchSettings(), getAppTimeZone(), getWorkspace()]);
  const { status } = await loadAssistantStatus(getDb(), { settings, timeZone, assistantLabel: workspace.assistantLabel, now: new Date() });
  return status.resumable;
}

export async function getTodayData() {
  if (!hasDatabase()) return {
    jobs: [], applyPrompts: [], tailorings: [], interviews: [], followUps: [], failedRequests: [], pendingRequests: 0, recentFailure: null,
    stats: { applications: 0, target: 0, interviewing: 0, review: 0, hidden: 0, movedToClosed: { posting_closed: 0, not_seen_open: 0 } }, timeZone: DEFAULT_TIME_ZONE, workspace: DEFAULT_WORKSPACE,
    assistantStatus: defaultAssistantStatus(),
  };
  const db = getDb();
  const now = new Date();
  const [settings, timeZone, workspace] = await Promise.all([getSearchSettings(), getAppTimeZone(), getWorkspace()]);
  const weekStart = startOfWeek(now, timeZone);
  const followUpCutoff = new Date(now.getTime() - settings.followUpDays * 86_400_000);
  const inboxFilter = and(isNull(jobs.triagedAt), eq(jobs.status, "sourced"));
  const visibleFilter = and(inboxFilter, or(isNull(jobs.fitScore), gte(jobs.fitScore, settings.minimumFitScore)));
  const [untriaged, reviewCount, totalCount, pendingTailorings, upcoming, failedRequests, pendingRequests, applicationCount, interviewCount, target, followUps, recentFailure, applyPrompts, movedToClosed] = await Promise.all([
    db.select({ job: jobs, company: companies }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(visibleFilter).orderBy(sql`${jobs.fitScore} desc nulls last`, asc(jobs.discoveredAt)).limit(40),
    db.select({ count: sql<number>`count(*)::int` }).from(jobs).where(visibleFilter),
    db.select({ count: sql<number>`count(*)::int` }).from(jobs).where(inboxFilter),
    db.select({ tailoring: cvTailorings, job: jobs, company: companies }).from(cvTailorings).innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(eq(cvTailorings.status, "proposed")).orderBy(desc(cvTailorings.createdAt)).limit(10),
    db.select({ interview: interviews, job: jobs, company: companies }).from(interviews).innerJoin(jobs, eq(interviews.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(and(gte(interviews.scheduledAt, now), eq(interviews.outcome, "pending"))).orderBy(asc(interviews.scheduledAt)).limit(3),
    db.select({ request: requests, jobTitle: jobs.title, company: companies.name }).from(requests).leftJoin(jobs, eq(requests.jobId, jobs.id)).leftJoin(companies, eq(jobs.companyId, companies.id)).where(and(eq(requests.status, "failed"), or(isNull(requests.errorMd), notInArray(requests.errorMd, OWNER_CANCEL_REASONS)))).orderBy(asc(requests.createdAt)).limit(5),
    db.select({ count: sql<number>`count(*)::int` }).from(requests).where(inArray(requests.status, ["open", "in_progress"])),
    db.select({ count: sql<number>`count(distinct ${jobStatusHistory.jobId})::int` }).from(jobStatusHistory).where(and(eq(jobStatusHistory.toStatus, "applied"), gte(jobStatusHistory.createdAt, sql`(${weekStart}::date::timestamp at time zone ${timeZone})`))),
    db.select({ count: sql<number>`count(*)::int` }).from(jobs).where(inArray(jobs.status, ["screening", "interviewing", "offer"])),
    db.select().from(weeklyTargets).where(sql`${weeklyTargets.weekStart} <= ${weekStart}::date`).orderBy(desc(weeklyTargets.weekStart)).limit(1),
    db.select({ job: jobs, company: companies }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(and(eq(jobs.status, "applied"), lte(jobs.statusChangedAt, followUpCutoff), sql`not exists (select 1 from activity_log followup where followup.job_id = ${jobs.id} and followup.type = 'followup_completed' and followup.created_at > ${jobs.statusChangedAt})`)).orderBy(asc(jobs.statusChangedAt)).limit(10),
    db.select().from(automationRuns).where(and(eq(automationRuns.status, "failed"), gte(automationRuns.startedAt, new Date(now.getTime() - 48 * 3_600_000)))).orderBy(desc(automationRuns.startedAt)).limit(1),
    // "Did you apply?": the same rule as applyPromptOpen in review.ts.
    db.select({ job: { id: jobs.id, title: jobs.title }, company: { name: companies.name }, openedAt: jobPostingOpens.openedAt }).from(jobPostingOpens)
      .innerJoin(jobs, eq(jobPostingOpens.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id))
      .where(and(
        inArray(jobs.status, [...APPLY_PROMPT_STATUSES]),
        lte(jobs.statusChangedAt, jobPostingOpens.openedAt),
        or(isNull(jobs.triagedAt), lte(jobs.triagedAt, jobPostingOpens.openedAt)),
        or(isNull(jobPostingOpens.answeredAt), lt(jobPostingOpens.answeredAt, jobPostingOpens.openedAt)),
      ))
      .orderBy(desc(jobPostingOpens.openedAt)).limit(5),
    // Roles a posting check moved in the past 7 days that are still in Closed for it (the rule of isPostingMoved),
    // so the number matches the rows from those 7 days that Pipeline's Closed marks; one brought back or decided since no longer counts.
    db.select({
      posting_closed: sql<number>`(count(*) filter (where ${jobs.postingMovedReason} = 'posting_closed'))::int`,
      not_seen_open: sql<number>`(count(*) filter (where ${jobs.postingMovedReason} = 'not_seen_open'))::int`,
    }).from(jobs).where(and(eq(jobs.status, "archived"), sql`${jobs.postingMovedReason} is not null`, sql`${jobs.postingMovedAt} >= ${jobs.statusChangedAt}`, gte(jobs.postingMovedAt, new Date(now.getTime() - MOVED_TO_CLOSED_DAYS * 86_400_000)))),
  ]);
  const waitingRequests = pendingRequests[0]?.count ?? 0;
  const { status: assistantStatus } = await loadAssistantStatus(db, {
    settings,
    timeZone,
    assistantLabel: workspace.assistantLabel,
    now,
    waitingRequests,
  });
  return {
    jobs: untriaged,
    applyPrompts,
    tailorings: pendingTailorings,
    interviews: upcoming,
    followUps,
    failedRequests: failedRequests.map(({ request, jobTitle, company }) => ({ ...request, jobTitle, company })),
    pendingRequests: waitingRequests,
    recentFailure: recentFailure[0] ?? null,
    timeZone,
    workspace,
    assistantStatus,
    stats: {
      applications: applicationCount[0]?.count ?? 0,
      target: target[0]?.applicationsTarget ?? 0,
      interviewing: interviewCount[0]?.count ?? 0,
      review: reviewCount[0]?.count ?? 0,
      hidden: Math.max(0, (totalCount[0]?.count ?? 0) - (reviewCount[0]?.count ?? 0)),
      movedToClosed: movedToClosed[0] ?? { posting_closed: 0, not_seen_open: 0 },
    },
  };
}

export async function getPipelineData() {
  if (!hasDatabase()) return [];
  // Archived roles stay hidden, except those a posting check moved: they show under Closed with Bring back.
  return getDb().select({ job: jobs, company: companies }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(sql`(${jobs.status} not in ('archived') or (${jobs.postingMovedReason} is not null and ${jobs.postingMovedAt} >= ${jobs.statusChangedAt}))`).orderBy(sql`${jobs.fitScore} desc nulls last`, desc(jobs.statusChangedAt));
}

export async function getJobDetail(id: string) {
  if (!hasDatabase()) return null;
  const db = getDb();
  const now = new Date();
  const rows = await db.select({ job: jobs, company: companies, cv: cvVariants }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).leftJoin(cvVariants, eq(jobs.recommendedCvVariantId, cvVariants.id)).where(eq(jobs.id, id)).limit(1);
  if (!rows[0]) return null;
  const [history, notes, tailorings, jobFeedback, jobInterviews, rejection, jobRequests, settings, timeZone, workspace, cvCount, tailoringRequests] = await Promise.all([
    db.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, id)).orderBy(desc(jobStatusHistory.createdAt)),
    db.select().from(activityLog).where(eq(activityLog.jobId, id)).orderBy(desc(activityLog.createdAt)).limit(50),
    db.select({ tailoring: cvTailorings, cv: cvVariants }).from(cvTailorings).innerJoin(cvVariants, eq(cvTailorings.cvVariantId, cvVariants.id)).where(eq(cvTailorings.jobId, id)).orderBy(desc(cvTailorings.createdAt)),
    db.select().from(feedback).where(eq(feedback.jobId, id)).orderBy(desc(feedback.createdAt)),
    db.select().from(interviews).where(eq(interviews.jobId, id)).orderBy(asc(interviews.scheduledAt)),
    db.select().from(rejections).where(eq(rejections.jobId, id)).limit(1),
    db.select().from(requests).where(eq(requests.jobId, id)).orderBy(desc(requests.createdAt)).limit(20),
    getSearchSettings(),
    getAppTimeZone(),
    getWorkspace(),
    db.select({ count: sql<number>`count(*)::int` }).from(cvVariants),
    // Read separately so ordinary questions never push the role's tailoring state out of view.
    db.select().from(requests).where(and(eq(requests.jobId, id), eq(requests.purpose, CV_TAILORING_PURPOSE))).orderBy(desc(requests.updatedAt)).limit(20),
  ]);
  const watchedRequests = [...jobRequests, ...tailoringRequests.filter((request) => !jobRequests.some((item) => item.id === request.id))];
  const activeRequestIds = watchedRequests.filter((request) => request.status === "open" || request.status === "in_progress").map((request) => request.id);
  const [requestTasks, { status: assistantStatus, workerContacts, workerPauses }] = await Promise.all([
    activeRequestIds.length
      ? db.select(waitingTaskColumns)
        .from(agentTasks)
        .where(and(inArray(agentTasks.requestId, activeRequestIds), inArray(agentTasks.status, ["queued", "running"])))
      : Promise.resolve([]),
    loadAssistantStatus(db, { settings, timeZone, assistantLabel: workspace.assistantLabel, now }),
  ]);
  const interruptedRequestIds = interruptedRequestIdsFor(watchedRequests, requestTasks, now);
  const requestWaitReasons = requestWaitReasonsFor(requestTasks, taskWaits({ assistantLabel: assistantStatus.assistantLabel, workerPauses, workerContacts, now }));
  return { ...rows[0], history, activity: notes, tailorings, feedback: jobFeedback, interviews: jobInterviews, rejection: rejection[0] ?? null, requests: requestsWithTakenTasks(jobRequests, requestTasks, now), assistantStatus, interruptedRequestIds, requestWaitReasons, workspace, hasCv: (cvCount[0]?.count ?? 0) > 0, tailoringRequests: requestsWithTakenTasks(tailoringRequests, requestTasks, now) };
}

export async function getInterviewCandidateJobs() {
  if (!hasDatabase()) return [];
  return getDb().select({ job: jobs, company: companies }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(sql`${jobs.status} not in ('rejected','withdrawn','irrelevant','archived')`).orderBy(asc(companies.name), asc(jobs.title));
}

export async function getInterviewsData() {
  if (!hasDatabase()) return [];
  return getDb().select({ interview: interviews, job: jobs, company: companies }).from(interviews).innerJoin(jobs, eq(interviews.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).orderBy(asc(interviews.scheduledAt));
}

export async function getInterviewDetail(id: string) {
  if (!hasDatabase()) return null;
  const db = getDb();
  const now = new Date();
  const rows = await db.select({ interview: interviews, job: jobs, company: companies }).from(interviews).innerJoin(jobs, eq(interviews.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(eq(interviews.id, id)).limit(1);
  if (!rows[0]) return null;
  const [people, briefs, interviewRequests, settings, timeZone, workspace] = await Promise.all([
    db.select().from(interviewers).where(eq(interviewers.interviewId, id)),
    db.select().from(prepBriefs).where(eq(prepBriefs.interviewId, id)).orderBy(desc(prepBriefs.createdAt)),
    db.select().from(requests).where(eq(requests.jobId, rows[0].job.id)).orderBy(desc(requests.createdAt)).limit(10),
    getSearchSettings(),
    getAppTimeZone(),
    getWorkspace(),
  ]);
  const activeRequestIds = interviewRequests.filter((request) => request.status === "open" || request.status === "in_progress").map((request) => request.id);
  const [requestTasks, { status: assistantStatus, workerContacts, workerPauses }] = await Promise.all([
    activeRequestIds.length
      ? db.select(waitingTaskColumns)
        .from(agentTasks)
        .where(and(inArray(agentTasks.requestId, activeRequestIds), inArray(agentTasks.status, ["queued", "running"])))
      : Promise.resolve([]),
    loadAssistantStatus(db, { settings, timeZone, assistantLabel: workspace.assistantLabel, now }),
  ]);
  const interruptedRequestIds = interruptedRequestIdsFor(interviewRequests, requestTasks, now);
  const requestWaitReasons = requestWaitReasonsFor(requestTasks, taskWaits({ assistantLabel: assistantStatus.assistantLabel, workerPauses, workerContacts, now }));
  return { ...rows[0], interviewers: people, briefs, requests: requestsWithTakenTasks(interviewRequests, requestTasks, now), assistantStatus, interruptedRequestIds, requestWaitReasons };
}

/** A role's CV: the copy saved with a proposal, for the review and the finished CV. */
export async function getRoleCvData(tailoringId: string) {
  if (!hasDatabase() || !/^[0-9a-f-]{36}$/i.test(tailoringId)) return null;
  const [row] = await getDb().select({ tailoring: cvTailorings, job: jobs, company: companies, sourceName: cvVariants.name }).from(cvTailorings)
    .innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).innerJoin(cvVariants, eq(cvTailorings.cvVariantId, cvVariants.id))
    .where(eq(cvTailorings.id, tailoringId)).limit(1);
  if (!row || row.tailoring.baseContentMd === null) return null;
  return { ...row, baseContentMd: row.tailoring.baseContentMd };
}

export async function getCvData(slug?: string, tailoringId?: string) {
  if (!hasDatabase()) return { variants: [], selected: null, tailoring: null, pending: [], document: null };
  const db = getDb();
  const variants = await db.select().from(cvVariants).orderBy(asc(cvVariants.name));
  let selected = variants.find((item) => item.slug === slug) ?? variants[0] ?? null;
  if (tailoringId) {
    const [requested] = await db.select({ cvVariantId: cvTailorings.cvVariantId }).from(cvTailorings).where(eq(cvTailorings.id, tailoringId)).limit(1);
    selected = variants.find((item) => item.id === requested?.cvVariantId) ?? selected;
  }
  const pending = await db.select({ id: cvTailorings.id, cvVariantId: cvTailorings.cvVariantId, roleCopy: sql<boolean>`${cvTailorings.baseContentMd} is not null`, changes: cvTailorings.changes, jobTitle: jobs.title, company: companies.name }).from(cvTailorings).innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(eq(cvTailorings.status, "proposed")).orderBy(desc(cvTailorings.createdAt));
  if (!selected) return { variants, selected: null, tailoring: null, pending, document: null };
  const [tailorings, documents] = await Promise.all([
    db.select({ tailoring: cvTailorings, job: jobs, company: companies }).from(cvTailorings).innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(tailoringId ? and(eq(cvTailorings.cvVariantId, selected.id), eq(cvTailorings.id, tailoringId)) : and(eq(cvTailorings.cvVariantId, selected.id), eq(cvTailorings.status, "proposed"), isNull(cvTailorings.baseContentMd))).orderBy(desc(cvTailorings.createdAt)).limit(1),
    db.select({ variantId: cvDocuments.variantId, fileName: cvDocuments.fileName, updatedAt: cvDocuments.updatedAt }).from(cvDocuments).where(eq(cvDocuments.variantId, selected.id)).limit(1),
  ]);
  return { variants, selected, tailoring: tailorings[0] ?? null, pending, document: documents[0] ?? null };
}

export async function getSettingsData() {
  if (!hasDatabase()) return { settings: DEFAULT_SEARCH_SETTINGS, preferences: DEFAULT_NOTIFICATION_PREFERENCES, target: null, timeZone: DEFAULT_TIME_ZONE };
  const db = getDb();
  const timeZone = await getAppTimeZone();
  const weekStart = startOfWeek(new Date(), timeZone);
  const [settings, preferences, target] = await Promise.all([
    getSearchSettings(),
    db.select().from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1),
    db.select().from(weeklyTargets).where(sql`${weeklyTargets.weekStart} <= ${weekStart}::date`).orderBy(desc(weeklyTargets.weekStart)).limit(1),
  ]);
  return { settings, preferences: preferences[0] ?? DEFAULT_NOTIFICATION_PREFERENCES, target: target[0] ?? null, timeZone };
}

export async function searchJobs(query: string, status?: JobStatus) {
  const filters = [or(ilike(jobs.title, `%${query}%`), ilike(companies.name, `%${query}%`))];
  if (status) filters.push(eq(jobs.status, status));
  return getDb().select({ job: jobs, company: companies }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(and(...filters)).limit(50);
}

function registeredWorkers() {
  try {
    return workerRegistry();
  } catch {
    // Invalid worker configuration is reported by health checks; treat it as
    // no available worker here rather than failing the activity page.
    return [];
  }
}

/** Agent bookkeeping events that belong to the operator's task list, not the job seeker's timeline. */
const OPERATOR_EVENT_PATTERNS = ["agent\\_task\\_%", "agent\\_worker\\_%"] as const;
const OPERATOR_EVENT_TYPES = ["scheduled_search_occurrence"] as const;

function jobSeekerTimelineFilter() {
  return and(
    ...OPERATOR_EVENT_PATTERNS.map((pattern) => sql`${activityLog.type} not like ${pattern}`),
    notInArray(activityLog.type, [...OPERATOR_EVENT_TYPES]),
  );
}

export type SearchHistoryRow = {
  id: string;
  status: string;
  createdAt: Date;
  leaseExpiresAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  result: Record<string, unknown> | null;
  /** Why this search left LinkedIn out ("signed_out", "resting" and so on), if it did. */
  linkedinSkipped: string | null;
  /** What that reason needs to be put in words: when a rest ends and why, or how long the gap is. */
  linkedinSkippedDetail: Record<string, unknown> | null;
  evaluations: { total: number; active: number; succeeded: number };
  /** What its web searches covered, once it ended; null for a search that planned none. */
  webSearch: WebSearchReport | null;
  webSearchLater: WebSearchLater;
  /** What this search waits for while it is queued, else null. */
  waitReason: string | null;
  /** Why this search did not finish, if it failed. */
  failure: string | null;
};

/**
 * The job seeker's Activity: the assistant's status, the timeline without
 * task and worker bookkeeping, her requests, and the latest `searchLimit`
 * searches with their LinkedIn evaluations folded in.
 */
export async function getActivityData(searchLimit: number) {
  if (!hasDatabase()) return { events: [], requests: [], workMoving: false, requestWaitReasons: {} as Record<string, string>, requestTaskIds: {} as Record<string, string>, interruptedRequestIds: [] as string[], searches: [] as SearchHistoryRow[], hasMoreSearches: false, timeZone: DEFAULT_TIME_ZONE, assistantStatus: defaultAssistantStatus() };
  const db = getDb();
  const now = new Date();
  const [timeZone, settings, workspace] = await Promise.all([getAppTimeZone(), getSearchSettings(), getWorkspace()]);
  const [events, snapshot] = await Promise.all([
    db.select({ entry: activityLog, job: { id: jobs.id, title: jobs.title }, company: { name: companies.name } }).from(activityLog).leftJoin(jobs, eq(activityLog.jobId, jobs.id)).leftJoin(companies, eq(jobs.companyId, companies.id)).where(jobSeekerTimelineFilter()).orderBy(desc(activityLog.createdAt)).limit(120),
    // Searches, requests and assistant status come from one snapshot so the
    // header card never disagrees with rows below it.
    // Keep queries inside the transaction sequential for postgres.js compatibility.
    db.transaction(async (tx) => {
      const searchRows = await tx.select({ id: agentTasks.id, status: agentTasks.status, executor: agentTasks.executor, availableAt: agentTasks.availableAt, updatedAt: agentTasks.updatedAt, createdAt: agentTasks.createdAt, leaseExpiresAt: agentTasks.leaseExpiresAt, startedAt: agentTasks.startedAt, completedAt: agentTasks.completedAt, result: agentTasks.result, lastError: agentTasks.lastError,
        // Only the reason LinkedIn was left out; the rest of the payload stays with the operator.
        linkedinSkipped: sql<string | null>`${agentTasks.payload}->>'linkedinSkipped'`,
        linkedinSkippedDetail: sql<Record<string, unknown> | null>`${agentTasks.payload}->'linkedinSkippedDetail'` })
        .from(agentTasks).where(eq(agentTasks.kind, "search")).orderBy(desc(agentTasks.createdAt), desc(agentTasks.id)).limit(searchLimit + 1);
      const shown = searchRows.slice(0, searchLimit);
      const shownIds = shown.map((row) => row.id);
      const evaluationRows = shownIds.length
        ? await tx.select({ parentTaskId: agentTasks.parentTaskId, status: agentTasks.status, count: sql<number>`count(*)::int` })
          .from(agentTasks).where(and(eq(agentTasks.kind, "linkedin_evaluate"), inArray(agentTasks.parentTaskId, shownIds)))
          .groupBy(agentTasks.parentTaskId, agentTasks.status)
        : [];
      const webSearches = await getWebSearchReports(tx, shownIds);
      const requestRows = await tx.select({ request: requests, job: { id: jobs.id, title: jobs.title }, company: { name: companies.name } }).from(requests).leftJoin(jobs, eq(requests.jobId, jobs.id)).leftJoin(companies, eq(jobs.companyId, companies.id)).orderBy(desc(requests.createdAt)).limit(40);
      const runningTasks = await tx.select({
        id: agentTasks.id,
        kind: agentTasks.kind,
        executor: agentTasks.executor,
        status: agentTasks.status,
        requestId: agentTasks.requestId,
        claimedBy: agentTasks.claimedBy,
        leaseExpiresAt: agentTasks.leaseExpiresAt,
        startedAt: agentTasks.startedAt,
        updatedAt: agentTasks.updatedAt,
        createdAt: agentTasks.createdAt,
      }).from(agentTasks).where(eq(agentTasks.status, "running")).orderBy(asc(agentTasks.startedAt));
      const workerPauses = await tx.select().from(agentWorkerPauses).orderBy(asc(agentWorkerPauses.pausedAt));
      const workerContacts = await tx.select().from(agentWorkerContacts);
      // One queued task per executor is enough to tell whether that executor's work can move.
      const queuedTasks = await tx.selectDistinctOn([agentTasks.executor], waitingTaskColumns).from(agentTasks).where(eq(agentTasks.status, "queued")).orderBy(agentTasks.executor);
      // A request can be answered while its task still runs; only an unfinished one waits for its task.
      const requestIds = requestRows.filter((row) => row.request.status === "open" || row.request.status === "in_progress").map((row) => row.request.id);
      const requestTasks = requestIds.length
        ? await tx.select(waitingTaskColumns).from(agentTasks).where(and(inArray(agentTasks.requestId, requestIds), inArray(agentTasks.status, ["queued", "running", "waiting_for_user"])))
        : [];
      const { status: assistantStatus } = await loadAssistantStatus(tx, {
        settings,
        timeZone,
        assistantLabel: workspace.assistantLabel,
        now,
        sequential: true,
        runningTasks,
        workerPauses,
        workerContacts,
      });
      return { searchRows, shown, evaluationRows, webSearches, requestRows, requestTasks, runningTasks, workerPauses, workerContacts, queuedTasks, assistantStatus };
    }, { isolationLevel: "repeatable read", accessMode: "read only" }),
  ]);
  const evaluations = new Map<string, SearchHistoryRow["evaluations"]>();
  for (const row of snapshot.evaluationRows) {
    if (!row.parentTaskId) continue;
    const counts = evaluations.get(row.parentTaskId) ?? { total: 0, active: 0, succeeded: 0 };
    counts.total += row.count;
    if (["queued", "running", "waiting_for_user"].includes(row.status)) counts.active += row.count;
    if (row.status === "succeeded") counts.succeeded += row.count;
    evaluations.set(row.parentTaskId, counts);
  }
  const wait = taskWaits({ assistantLabel: snapshot.assistantStatus.assistantLabel, workerPauses: snapshot.workerPauses, workerContacts: snapshot.workerContacts, now });
  return {
    events,
    requests: snapshot.requestRows,
    // Work is moving while a task runs or queued work has an online, unpaused worker to take it.
    workMoving: snapshot.runningTasks.some((task) => !isInterruptedTask(task, now))
      || snapshot.queuedTasks.some((task) => !wait(task).blocked),
    requestWaitReasons: requestWaitReasonsFor(snapshot.requestTasks.filter((task) => task.status !== "waiting_for_user"), wait),
    /** The unfinished task of each request, where it can be cancelled. */
    requestTaskIds: Object.fromEntries(snapshot.requestTasks.flatMap((task) => task.requestId ? [[task.requestId, task.id]] : [])) as Record<string, string>,
    interruptedRequestIds: interruptedRequestIdsFor(snapshot.requestRows.map((row) => row.request), snapshot.runningTasks, now),
    searches: snapshot.shown.map(({ lastError, ...row }): SearchHistoryRow => ({ ...row, failure: row.status === "failed" ? lastError : null, evaluations: evaluations.get(row.id) ?? { total: 0, active: 0, succeeded: 0 }, webSearch: snapshot.webSearches.get(row.id)?.report ?? null, webSearchLater: snapshot.webSearches.get(row.id)?.later ?? null, waitReason: row.status === "queued" || row.status === "running" ? wait(row).reason : null })),
    hasMoreSearches: snapshot.searchRows.length > searchLimit,
    timeZone,
    assistantStatus: snapshot.assistantStatus,
  };
}

/**
 * The operator's view: every recent task with its worker details, worker
 * pauses, and the legacy run log of automation runs reported from outside.
 */
export async function getOperatorData() {
  if (!hasDatabase()) return { tasks: [], dismissedRequestIds: [] as string[], closedReviewTaskIds: [] as string[], interruptedTaskIds: [] as string[], seenTaskIds: [] as string[], evaluatedRoles: {} as Record<string, string>, runs: [], workerPauses: [], heldExecutors: [], offlineSiblingExecutors: [] as string[], registeredExecutors: [] as string[], timeZone: DEFAULT_TIME_ZONE, assistantStatus: defaultAssistantStatus(), linkedinReadings: {} as Awaited<ReturnType<typeof finishedLinkedinReadings>> };
  const db = getDb();
  const now = new Date();
  const [timeZone, settings, workspace] = await Promise.all([getAppTimeZone(), getSearchSettings(), getWorkspace()]);
  const [runs, snapshot] = await Promise.all([
    db.select().from(automationRuns).orderBy(desc(automationRuns.startedAt)).limit(30),
    // Tasks, pauses, contacts and assistant status come from one snapshot.
    // Keep queries inside the transaction sequential for postgres.js compatibility.
    db.transaction(async (tx) => {
      const tasks = await tx.select().from(agentTasks).orderBy(desc(agentTasks.createdAt)).limit(100);
      const workerPauses = await tx.select().from(agentWorkerPauses).orderBy(agentWorkerPauses.pausedAt);
      const workerContacts = await tx.select().from(agentWorkerContacts);
      // Every task running (including interrupted), waiting for the owner, queued
      // as a search or for a request, or a cancelled search (Activity links to these), or held by a paused worker stays reachable when newer tasks push it out
      // of the recent window.
      const listedTaskIds = tasks.map((task) => task.id);
      const pausedTaskIds = workerPauses.map((pause) => pause.taskId).filter((id): id is string => Boolean(id));
      tasks.push(...await tx.select().from(agentTasks).where(and(
        or(eq(agentTasks.status, "running"), eq(agentTasks.status, "waiting_for_user"), and(eq(agentTasks.kind, "search"), eq(agentTasks.status, "cancelled")), and(eq(agentTasks.status, "queued"), or(isNotNull(agentTasks.requestId), eq(agentTasks.kind, "search"))), pausedTaskIds.length ? inArray(agentTasks.id, pausedTaskIds) : undefined),
        listedTaskIds.length ? notInArray(agentTasks.id, listedTaskIds) : undefined,
      )).orderBy(desc(agentTasks.updatedAt)));
      // After the out-of-window additions, so those tasks carry the dismissal too.
      const taskRequestIds = [...new Set(tasks.map((task) => task.requestId).filter((id): id is string => Boolean(id)))];
      const dismissedRequests = taskRequestIds.length
        ? await tx.select({ id: requests.id }).from(requests).where(and(inArray(requests.id, taskRequestIds), eq(requests.status, "dismissed")))
        : [];
      // Review tasks whose review has moved on or was dismissed; their Retry would be refused.
      const reviewIds = [...new Set(tasks.map((task) => reviewTaskTarget(task)?.reviewId).filter((id): id is string => Boolean(id)))];
      const reviewStatuses = reviewIds.length
        ? await tx.select({ id: searchReviews.id, status: searchReviews.status }).from(searchReviews).where(inArray(searchReviews.id, reviewIds))
        : [];
      const snapshotIds = [...new Set(tasks.map((task) => task.snapshotId).filter((id): id is string => Boolean(id)))];
      const evaluatedRoles = snapshotIds.length
        ? await tx.select({ id: linkedinSnapshots.id, title: linkedinSnapshots.title, company: linkedinSnapshots.company }).from(linkedinSnapshots).where(inArray(linkedinSnapshots.id, snapshotIds))
        : [];
      const { status: assistantStatus } = await loadAssistantStatus(tx, {
        settings,
        timeZone,
        assistantLabel: workspace.assistantLabel,
        now,
        sequential: true,
        runningTasks: tasks.filter((task) => task.status === "running"),
        workerPauses,
        workerContacts,
      });
      // Every finished LinkedIn reading of the listed searches, so one stays on show after its task is taken up again.
      const linkedinReadings = await finishedLinkedinReadings(tx, tasks.filter((task) => task.kind === "search").map((task) => task.id));
      return { tasks, workerPauses, workerContacts, dismissedRequestIds: dismissedRequests.map((row) => row.id), closedReviewTaskIds: closedReviewTaskIds(tasks, reviewStatuses), evaluatedRoles, assistantStatus, linkedinReadings };
    }, { isolationLevel: "repeatable read", accessMode: "read only" }),
  ]);
  const { tasks, workerPauses, workerContacts, dismissedRequestIds, closedReviewTaskIds: closedReviewTasks, evaluatedRoles, assistantStatus, linkedinReadings } = snapshot;
  const registry = registeredWorkers();
  return {
    tasks: tasks.map(({ claimTokenHash, ...task }) => { void claimTokenHash; return task; }),
    dismissedRequestIds,
    closedReviewTaskIds: closedReviewTasks,
    interruptedTaskIds: tasks.filter((task) => isInterruptedTask(task, now)).map((task) => task.id),
    /** Queued tasks whose worker has been in contact since they could be taken. */
    seenTaskIds: tasks.filter((task) => workerSeenSinceQueued(task, { registeredWorkers: registry, workerContacts, workerPauses }, now)).map((task) => task.id),
    /** The role each evaluation is about, by snapshot. */
    evaluatedRoles: Object.fromEntries(evaluatedRoles.map((role) => [role.id, roleName(role.title, role.company)])) as Record<string, string>,
    runs,
    workerPauses,
    heldExecutors: heldExecutors(workerPauses, registry, workerContacts, now),
    offlineSiblingExecutors: executorsWithOfflineUnpausedSibling(workerPauses, registry, workerContacts, now),
    registeredExecutors: [...new Set(registry.map((worker) => worker.executor as string))],
    timeZone,
    assistantStatus,
    linkedinReadings,
  };
}
