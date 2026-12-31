import { isPartialSearchResult } from "./agent-tasks";
import { isInterruptedTask } from "./assistant-status";
import { linkedinContinuesLater } from "./linkedin-continuation";
import { DEFAULT_TIME_ZONE, isValidTimeZone, zonedDateParts } from "./time";
import { webSearchCaughtUp, webSearchComplete, webSearchGapLabel, webSearchMatches, webSearchProgress, webSearchSkipLabel, webSearchWatchlistMatches, type WebSearchLater, type WebSearchReport } from "./web-search-report";

/** How many searches Activity → Searches lists at first and adds per "Show more". */
export const SEARCH_PAGE_SIZE = 20;
/** Upper bound for the list, so a crafted link cannot ask for every search ever run. */
export const SEARCH_LIST_MAX = 500;

export type SearchRowTask = {
  id: string;
  status: string;
  createdAt: Date;
  leaseExpiresAt: Date | null;
  /** When a worker last took it. */
  startedAt?: Date | null;
  result: Record<string, unknown> | null;
};

/** LinkedIn evaluation tasks a search created, counted by outcome. */
export type EvaluationCounts = { total: number; active: number; succeeded: number };

export type SearchOutcomeKind = "done" | "checking" | "partly" | "skipped" | "failed" | "cancelled" | "running" | "waiting" | "hold";

export type SearchOutcome = {
  kind: SearchOutcomeKind;
  label: string;
  tone: "good" | "warn" | "bad" | "brand" | "neutral";
  /** Lines under the label: what the web search found or left, and other results it has room for. */
  notes: string[];
};

export const NO_EVALUATIONS: EvaluationCounts = { total: 0, active: 0, succeeded: 0 };

/**
 * Whether this request is a search the owner is waiting for, so Search now
 * stays hidden until it ends. A LinkedIn reading the app planned itself is not
 * one: it may wait hours for its drawn start, and whether a Search now may
 * read LinkedIn is decided when a worker claims it.
 */
export function ownerSearchInProgress(request: { purpose: string; status: string; payload?: Record<string, unknown> | null }) {
  return (request.purpose === "search_now" || request.purpose === "scheduled_search")
    && (request.status === "open" || request.status === "in_progress")
    && request.payload?.linkedinSitting !== true;
}

/** Parses the shown-row count from `?show=`, clamped to whole pages within the list bound. */
export function searchListLength(value: string | undefined) {
  const requested = Number(value);
  if (!Number.isInteger(requested) || requested <= SEARCH_PAGE_SIZE) return SEARCH_PAGE_SIZE;
  return Math.min(SEARCH_LIST_MAX, Math.ceil(requested / SEARCH_PAGE_SIZE) * SEARCH_PAGE_SIZE);
}

function rolesChecked(count: number) {
  return `${count} ${count === 1 ? "role" : "roles"} checked`;
}

const MINUTE_MS = 60_000;

/** How long this person's searches take: the middle one of the latest finished runs, in minutes, or null with fewer than three to go by. */
export function usualSearchMinutes(searches: ReadonlyArray<{ status: string; startedAt: Date | null; completedAt: Date | null }>) {
  const runs = searches
    .flatMap(({ status, startedAt, completedAt }) => status === "succeeded" && startedAt && completedAt && completedAt > startedAt ? [completedAt.getTime() - startedAt.getTime()] : [])
    .slice(0, 5)
    .sort((left, right) => left - right);
  return runs.length < 3 ? null : Math.max(1, Math.round(runs[Math.floor(runs.length / 2)] / MINUTE_MS));
}

/** "Searching · 3 min, usually about 5": how long it has run and what is normal, since a search reports nothing while it runs. */
function runningLabel(startedAt: Date | null | undefined, usualMinutes: number | null, now: Date) {
  const minutes = startedAt ? Math.floor((now.getTime() - startedAt.getTime()) / MINUTE_MS) : 0;
  const parts = [minutes >= 1 ? `${minutes} min` : null, usualMinutes ? `usually about ${usualMinutes}${minutes >= 1 ? "" : " min"}` : null].filter(Boolean);
  return parts.length ? `Searching · ${parts.join(", ")}` : "Searching";
}

/** What a finished search's web part adds: its count for the label, and the lines under it. */
function webSearchLines(web: WebSearchReport, stopped: unknown, later: WebSearchLater) {
  const gap = webSearchGapLabel(web);
  const caughtUp = webSearchCaughtUp(web, later);
  // Every search was done, but the time ran out on something after it.
  const cut = !gap && stopped === "time_limit" ? ["Time limit reached"] : [];
  return { progress: webSearchProgress(web), notes: gap ? [gap, ...(caughtUp ? [caughtUp] : []), ...(web.vacancies.new ? [webSearchMatches(web)] : []), ...webSearchWatchlistMatches(web)] : [...cut, webSearchMatches(web), ...webSearchWatchlistMatches(web)] };
}

/** Whether a search read anything besides the public web. */
function readOtherSources(result: SearchRowTask["result"]) {
  const watchlist = (result?.watchlist_coverage ?? {}) as Record<string, unknown>;
  // With no site due it may still have decided about roles from an earlier check.
  return Boolean(result?.linkedin_coverage) || ["due", "saved", "not_fit"].some((key) => Number(watchlist[key]) > 0);
}

function finishedSearch(task: SearchRowTask, evaluations: EvaluationCounts, web: WebSearchReport | null, later: WebSearchLater): SearchOutcome {
  const lines = web && !web.skipped ? webSearchLines(web, task.result?.stopped, later) : null;
  const skipped = web?.skipped ? webSearchSkipLabel(web.skipped) : null;
  const skippedNotes = web && skipped ? [`Web search skipped: ${skipped.toLowerCase()}`, ...webSearchWatchlistMatches(web)] : [];
  if (evaluations.active > 0) {
    return {
      kind: "checking", tone: "brand", label: `Checking roles · ${evaluations.total - evaluations.active} of ${evaluations.total}`,
      notes: lines ? [`${lines.progress} done`, ...lines.notes] : skippedNotes,
    };
  }
  // Some checks can fail or be cancelled: say how many of the roles were actually checked.
  const roles = evaluations.succeeded < evaluations.total ? `${evaluations.succeeded} of ${evaluations.total} roles checked`
    : evaluations.succeeded > 0 ? rolesChecked(evaluations.succeeded) : null;
  if (isPartialSearchResult(task.result)) {
    const continues = linkedinContinuesLater(task.result);
    if (lines) return { kind: "partly", tone: "warn", label: `Partly done · ${lines.progress}`, notes: [...lines.notes, ...(continues ? ["LinkedIn continues next search"] : [])] };
    return { kind: "partly", tone: "warn", label: continues ? "Partly done · continues next search" : "Partly done", notes: skippedNotes };
  }
  if (lines) return { kind: "done", tone: "good", label: `Done · ${lines.progress}`, notes: [...lines.notes, ...(roles ? [roles] : [])] };
  if (skipped && !web?.watchlistNew && !readOtherSources(task.result)) return { kind: "skipped", tone: "warn", label: "Web search skipped", notes: [skipped] };
  return { kind: "done", tone: "good", label: roles ? `Done · ${roles}` : "Done", notes: skippedNotes };
}

/** A search that ended early: how far its web part got, or that nobody can tell. */
function endedSearch(kind: "failed" | "cancelled", label: string, web: WebSearchReport | null, later: WebSearchLater): SearchOutcome {
  const tone = kind === "failed" ? "bad" as const : "neutral" as const;
  if (!web) return { kind, tone, label, notes: [] };
  if (web.skipped) return { kind, tone, label, notes: [`Web search skipped: ${webSearchSkipLabel(web.skipped).toLowerCase()}`, ...webSearchWatchlistMatches(web)] };
  if (!web.known) return { kind, tone, label, notes: ["Web search progress unknown", ...webSearchWatchlistMatches(web)] };
  const caughtUp = webSearchCaughtUp(web, later);
  return { kind, tone, label: `${label} · ${webSearchProgress(web)}`, notes: [...(caughtUp ? [caughtUp] : []), ...(webSearchComplete(web) || web.vacancies.new ? [webSearchMatches(web)] : []), ...webSearchWatchlistMatches(web)] };
}

/**
 * One search in the job seeker's words: no worker names, attempts or log text.
 * `waitReason` is what a queued search waits for (for example "Orbit is paused",
 * see taskWaitReason). "Checking roles · 6 of 14" counts finished
 * checks, failed ones included, as progress. `web` is the report of a search
 * that planned its web searches, `later` what was checked since of the ones it
 * left; other searches are described as before.
 */
export function searchOutcome(task: SearchRowTask, evaluations: EvaluationCounts, waitReason: string | null, now = new Date(), usualMinutes: number | null = null, web: WebSearchReport | null = null, later: WebSearchLater = null): SearchOutcome {
  if (task.status === "succeeded") return finishedSearch(task, evaluations, web, later);
  if (task.status === "failed") return endedSearch("failed", "Didn’t finish", web, later);
  if (task.status === "cancelled") return endedSearch("cancelled", "Cancelled", web, later);
  if (task.status === "waiting_for_user") return { kind: "hold", tone: "warn", label: "On hold", notes: [] };
  if (task.status === "running" && !isInterruptedTask(task, now)) return { kind: "running", tone: "brand", label: runningLabel(task.startedAt, usualMinutes, now), notes: [] };
  // Queued, or running on a worker that stopped: it starts again when a worker can take it.
  return { kind: "waiting", tone: "neutral", label: waitReason ? `Waiting · ${waitReason}` : "Waiting", notes: [] };
}

const DAY_MS = 86_400_000;

function dayNumber(isoDate: string) {
  return Math.round(Date.parse(`${isoDate}T12:00:00Z`) / DAY_MS);
}

/** "Today 14:12", "Yesterday 09:00", "Fri 27 Nov 09:00" (with the year when it is not this year). */
export function formatSearchWhen(date: Date, now: Date, timeZone: string) {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const target = zonedDateParts(date, tz);
  const today = zonedDateParts(now, tz);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  const diff = dayNumber(today.date) - dayNumber(target.date);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Yesterday ${time}`;
  const sameYear = target.date.slice(0, 4) === today.date.slice(0, 4);
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) }).format(date).replaceAll(",", "");
  return `${day} ${time}`;
}

/** When the search before was, for "missed …", in the owner's time zone: only today's row can say "yesterday". */
export function missedWhen(previousRunAt: string | null, runAt: Date, now: Date, timeZone: string) {
  if (!previousRunAt) return "last time";
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const day = (date: Date) => dayNumber(zonedDateParts(date, tz).date);
  if (day(runAt) - day(new Date(previousRunAt)) !== 1) return "last time";
  return day(now) === day(runAt) ? "yesterday" : "the day before";
}
