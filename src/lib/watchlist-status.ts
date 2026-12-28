import { calendarDayDiff, getNextScheduledSearch, isInterruptedTask, resolveScheduledInstant, shiftIsoDate } from "./assistant-status";
import { daysAgo, formatTime, formatWeekday } from "./format";
import type { SearchSchedule } from "./settings";
import { DEFAULT_TIME_ZONE, isValidTimeZone, zonedDateParts } from "./time";

export type WatchlistCadence = "daily" | "weekly";
export const WATCHLIST_CHECK_METHODS = ["full_list", "assistant"] as const;
export type WatchlistCheckMethod = (typeof WATCHLIST_CHECK_METHODS)[number];
export const WATCHLIST_CHECK_OUTCOMES = ["checked", "failed", "not_checked", "deferred"] as const;
export type WatchlistCheckOutcome = (typeof WATCHLIST_CHECK_OUTCOMES)[number];
export const WATCHLIST_ROLE_DECISIONS = ["pending", "saved", "not_fit"] as const;
export type WatchlistRoleDecision = (typeof WATCHLIST_ROLE_DECISIONS)[number];

/** Where the operator switch lives, named on the Watchlist when it is off. */
export const WATCHLIST_SWITCH_LOCATION = "Operator → Setup";

const CADENCE_DAYS: Record<WatchlistCadence, number> = { daily: 1, weekly: 7 };

function zone(timeZone: string) {
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
}

/** The local date on which a site last checked successfully at `lastGood` is due again. */
export function watchlistDueDate(lastGood: Date, cadence: WatchlistCadence, timeZone: string) {
  return shiftIsoDate(zonedDateParts(lastGood, zone(timeZone)).date, CADENCE_DAYS[cadence]);
}

/**
 * A site is due when it has never been checked successfully, or when its cadence
 * has passed by the local calendar: a daily site checked yesterday is due today,
 * and a weekly site checked two days ago is not. Failed checks do not count, so
 * the next search tries again.
 */
export function isWatchlistSiteDue(lastGood: Date | null, cadence: WatchlistCadence, now: Date, timeZone: string) {
  if (!lastGood) return true;
  return zonedDateParts(now, zone(timeZone)).date >= watchlistDueDate(lastGood, cadence, timeZone);
}

/** "today", "yesterday", "tomorrow" or "Thu 4 Dec". */
export function relativeDay(date: Date, now: Date, timeZone: string) {
  const tz = zone(timeZone);
  const diff = calendarDayDiff(zonedDateParts(now, tz).date, zonedDateParts(date, tz).date);
  if (diff === 0) return "today";
  if (diff === -1) return "yesterday";
  if (diff === 1) return "tomorrow";
  return formatWeekday(date, tz).replace(",", "");
}

function relativeLocalDate(localDate: string, now: Date, timeZone: string) {
  const diff = calendarDayDiff(zonedDateParts(now, zone(timeZone)).date, localDate);
  if (diff === 0) return "today";
  if (diff === -1) return "yesterday";
  if (diff === 1) return "tomorrow";
  return formatWeekday(new Date(`${localDate}T12:00:00Z`), "UTC").replace(",", "");
}

/** When the next search runs: its day when a schedule is on, otherwise "at the next search". */
export function nextSearchLabel(schedule: SearchSchedule, now: Date, timeZone: string) {
  const next = getNextScheduledSearch(schedule, zone(timeZone), now);
  return next ? relativeDay(next.dueAt, now, timeZone) : "at the next search";
}

/**
 * When a site checked successfully at `lastGood` is checked next: the first
 * scheduled search on or after its due date. Without a schedule only a search
 * checks it, so a later due date reads "at a search from tomorrow": a bare
 * "tomorrow" left a tester unsure whether a check would happen without one.
 */
export function nextCheckLabel(lastGood: Date, cadence: WatchlistCadence, schedule: SearchSchedule, now: Date, timeZone: string) {
  const tz = zone(timeZone);
  const dueDate = watchlistDueDate(lastGood, cadence, tz);
  const dueStart = resolveScheduledInstant(dueDate, "00:00", tz);
  if (dueStart.getTime() <= now.getTime()) return nextSearchLabel(schedule, now, tz);
  const next = getNextScheduledSearch(schedule, tz, new Date(dueStart.getTime() - 1));
  return next ? relativeDay(next.dueAt, now, tz) : `at a search from ${relativeLocalDate(dueDate, now, tz)}`;
}

export type WatchlistCheckView = {
  id: string;
  checkedAt: Date;
  method: WatchlistCheckMethod;
  outcome: WatchlistCheckOutcome;
  /** Every role on the site's full lists was read; only then is it called a full list. */
  complete: boolean;
  openCount: number | null;
  newCount: number | null;
  error: string | null;
  noteMd: string | null;
};

/** What a search that reads Watchlist sites is doing now: at work, waiting to start, or nothing to wait for. */
export type WatchlistSearchState = "running" | "queued" | null;

/**
 * `searches` are the unfinished searches that read Watchlist sites. Only one a worker is at work on
 * counts as running. One that waits to start, or whose worker stopped before finishing, is queued, the
 * word Home and Activity use for it. One on hold does not carry on by itself, so it counts for nothing.
 */
export function watchlistSearchState(searches: ReadonlyArray<{ status: string; leaseExpiresAt: Date | null }>, now = new Date()): WatchlistSearchState {
  if (searches.some((task) => task.status === "running" && !isInterruptedTask(task, now))) return "running";
  if (searches.some((task) => task.status === "queued" || task.status === "running")) return "queued";
  return null;
}

/** When the roles still to look at get looked at: by the search at work, by the one waiting to start, or by the next one. */
function pendingWait(search: WatchlistSearchState, assistantLabel: string, nextSearch: string) {
  if (search === "running") return `${assistantLabel} is searching now`;
  if (search === "queued") return "search queued";
  return `${assistantLabel} continues ${nextSearch}`;
}

export type WatchlistRowInput = {
  cadence: WatchlistCadence;
  url: string;
  /** The most recent check of any outcome. */
  latest: WatchlistCheckView | null;
  latestGood: WatchlistCheckView | null;
  previousGood: WatchlistCheckView | null;
  goodChecks: number;
  /** Findings recorded through owner MCP record_watchlist_check. */
  legacy: { checkedAt: Date | null; findingsMd: string | null };
  /** Roles first seen in the latest good check. */
  saved: Array<{ roleId: string; jobId: string; title: string }>;
  notFit: number;
  /** Roles still listed at the latest good check that no search has decided yet. */
  pending: number;
  linkedIn: boolean;
  enabled: boolean;
  /** What a search that reads Watchlist sites is doing now (see watchlistSearchState). */
  search: WatchlistSearchState;
  assistantLabel: string;
  schedule: SearchSchedule;
  timeZone: string;
  now: Date;
};

export type WatchlistRowView =
  | { kind: "legacy"; meta: string; findingsMd: string | null; emptyText?: string }
  | {
    kind: "report";
    meta: { text: string; warn: boolean };
    headline: { text: string; warn: boolean };
    saved: WatchlistRowInput["saved"];
    notFit: string | null;
    pending: string | null;
    noteMd: string | null;
    when: string;
    coverage: string | null;
  };

function retryText(schedule: SearchSchedule, now: Date, timeZone: string) {
  const next = nextSearchLabel(schedule, now, timeZone);
  return next === "at the next search" ? "the next search tries again" : `next try ${next}`;
}

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function checkedWhen(check: WatchlistCheckView, now: Date, timeZone: string) {
  const day = relativeDay(check.checkedAt, now, timeZone);
  return day === "today" || day === "yesterday" ? `${day} ${formatTime(check.checkedAt, zone(timeZone))}` : day;
}

function coverageText(check: WatchlistCheckView | null, assistantLabel: string) {
  if (!check) return null;
  // Only a list read whole says "Read in full" (a statement: "Full list of …" was tapped as a link); one read in part says what was missed.
  if (check.method === "full_list") return check.complete
    ? `Read in full · ${plural(check.openCount ?? 0, "open role")}`
    : `${plural(check.openCount ?? 0, "open role")} read${check.error ? ` · ${check.error}` : ""}`;
  return `Read by ${assistantLabel} · may miss roles`;
}

/** The report each Watchlist row shows: when it was checked, what was new and what went wrong. */
export function watchlistRowView(input: WatchlistRowInput): WatchlistRowView {
  const { latest, latestGood, now, timeZone, assistantLabel } = input;
  const legacyNewer = input.legacy.checkedAt && (!latest || input.legacy.checkedAt > latest.checkedAt);
  if (!latest || legacyNewer) {
    if (input.linkedIn && !input.legacy.checkedAt) return { kind: "legacy", meta: "skipped · LinkedIn has its own search", findingsMd: null, emptyText: "Searches skip LinkedIn links here: LinkedIn has its own search." };
    return {
      kind: "legacy",
      // A site just added is checked by the next search, not from its row; "not checked yet" sent a tester looking for a way to check it.
      meta: input.legacy.checkedAt ? `checked ${daysAgo(input.legacy.checkedAt, now)}` : input.enabled ? "waits for the next search" : "not checked yet",
      findingsMd: input.legacy.findingsMd,
    };
  }

  const pending = input.pending > 0
    ? `${input.pending} still to look at${input.enabled ? ` · ${pendingWait(input.search, assistantLabel, nextSearchLabel(input.schedule, now, timeZone))}` : ""}`
    : null;

  if (latest.outcome !== "checked") {
    const day = relativeDay(latest.checkedAt, now, timeZone);
    const time = formatTime(latest.checkedAt, zone(timeZone));
    const reason = latest.outcome === "failed"
      ? (latest.error ?? "The check failed")
      : latest.outcome === "deferred"
        ? "The last search had more sites than it reads at once; this one waits for the next"
        : `The search ended before ${latest.method === "assistant" ? `${assistantLabel} read this site` : "this site was checked"}`;
    const lastGood = latestGood ? `Last good check ${relativeDay(latestGood.checkedAt, now, timeZone)}` : "No good check yet";
    const deferred = latest.outcome === "deferred";
    return {
      kind: "report",
      meta: { text: latest.outcome === "failed" ? `couldn't check ${day}` : deferred ? "waits for the next search" : `not checked ${day}`, warn: !deferred },
      headline: { text: deferred ? reason : `${reason} ${day === "today" ? "at" : `${day} at`} ${time}`, warn: true },
      saved: [],
      notFit: null,
      pending,
      noteMd: null,
      when: `${lastGood}${input.enabled ? ` · ${retryText(input.schedule, now, timeZone)}` : ""}`,
      coverage: coverageText(latestGood, assistantLabel),
    };
  }

  const open = latest.openCount ?? 0;
  const fresh = latest.newCount ?? 0;
  const day = relativeDay(latest.checkedAt, now, timeZone);
  const first = input.goodChecks <= 1;
  const savedCount = input.saved.length;
  let meta: string;
  let headline: string;
  if (first) {
    // A list read only in part that yielded no role is not an empty site.
    const unread = open === 0 && !latest.complete && latest.method !== "assistant";
    meta = `first check ${day}${savedCount ? ` · ${savedCount} saved` : fresh ? ` · ${fresh} new` : unread ? " · nothing could be read" : " · nothing open"}`;
    headline = open === 0 ? (unread ? "First check: no roles could be read" : "First check: no open roles")
      : fresh === open ? `First check: all ${open} are new` : `First check: ${fresh} of ${open} are new`;
  } else if (fresh > 0) {
    meta = `checked ${day} · ${fresh} new${savedCount ? `, ${savedCount} saved` : ""}`;
    const since = input.previousGood ? relativeDay(input.previousGood.checkedAt, now, timeZone) : null;
    headline = `${fresh} new${since ? ` since ${since === "today" ? "earlier today" : since}` : ""}`;
  } else {
    meta = `checked ${day} · nothing new`;
    headline = "Nothing new";
  }
  return {
    kind: "report",
    meta: { text: meta, warn: false },
    headline: { text: headline, warn: false },
    saved: input.saved,
    notFit: input.notFit > 0 ? `${input.notFit} didn’t fit` : null,
    pending,
    noteMd: latest.noteMd,
    when: `Checked ${checkedWhen(latest, now, timeZone)}${input.enabled ? ` · next check ${nextCheckLabel(latest.checkedAt, input.cadence, input.schedule, now, timeZone)}` : ""}`,
    coverage: coverageText(latest, assistantLabel),
  };
}
