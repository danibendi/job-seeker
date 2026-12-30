import { LINKEDIN_PLACE } from "./executor-options";
import { formatShortDate } from "./format";
import { LINKEDIN_CATCH_UP_MAX_SECONDS, linkedinLookbackDays } from "./linkedin-connection-state";

// Every line the app shows about what a search read on LinkedIn, or why it
// left LinkedIn out, is worded here and nowhere else.

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * How many days back a first pass looked, from its own record (1 to 30). A
 * record from before the length was stored was a 30-day pass.
 */
function firstPassDays(backfill: unknown) {
  const firstPass = record(backfill)?.lookback_seconds_at_start;
  return typeof firstPass === "number" && Number.isFinite(firstPass) && firstPass >= 86_400 ? Math.min(30, Math.round(firstPass / 86_400)) : 30;
}

/** The first pass, named by the days it really covers, for the operator's coverage lines. */
export function firstPassCoverageName(backfill: unknown) {
  const days = firstPassDays(backfill);
  return days === 1 ? "Initial search, past day" : `Initial search, past ${days} days`;
}

function dailyWindow(value: unknown) {
  const fresh = record(value);
  const lookback = fresh?.lookback_seconds_at_start;
  const started = typeof fresh?.scan_started_at === "string" ? new Date(fresh.scan_started_at) : null;
  const days = typeof lookback === "number" ? linkedinLookbackDays(lookback) : 1;
  // A read never looks back more than 30 days, so a larger stored number is read as that
  // limit, as the day count is; a start the calendar cannot show falls back to the plain line.
  const since = started && typeof lookback === "number" ? new Date(started.getTime() - Math.min(lookback, LINKEDIN_CATCH_UP_MAX_SECONDS) * 1_000) : null;
  return days <= 1 || !since || Number.isNaN(since.getTime()) ? null : { days, since };
}

export function dailyCoverageName(fresh: unknown) {
  const window = dailyWindow(fresh);
  return window ? `Past ${window.days} days` : "Past day";
}

/**
 * Which days a search's LinkedIn read covered, in the app's own words: the first
 * read looks back as many days as the installation sets (14 unless it says
 * otherwise, at most 30), a daily read one day, and after a gap it catches up,
 * at most 30 days. Null for a search that read no LinkedIn.
 */
export function linkedinReadLabel(result: Record<string, unknown> | null | undefined, timeZone: string) {
  const coverage = record(result?.linkedin_coverage);
  if (coverage?.phase === "bootstrap_30d") {
    const days = firstPassDays(coverage.backfill);
    return days === 1 ? "LinkedIn initial search: past day." : `LinkedIn initial search: past ${days} days.`;
  }
  if (coverage?.phase !== "daily_1d") return null;
  const window = dailyWindow(coverage.fresh);
  if (!window) return "LinkedIn daily search: past day.";
  return `LinkedIn search: past ${window.days} days, since ${formatShortDate(window.since, timeZone)}.`;
}

const REST_CAUSES: Record<string, string> = {
  check: "LinkedIn asked for a check",
  refused: "LinkedIn refused a page",
  signed_out: "LinkedIn signed you out",
};

/**
 * Why a search left LinkedIn out, from the reason the app recorded when a
 * worker claimed the search. The same line is the message of a search that was
 * cancelled because LinkedIn was all it had to read.
 */
export function linkedinSkippedLabel(linkedinSkipped: unknown, detail?: unknown, timeZone?: string) {
  if (linkedinSkipped === "signed_out") return `LinkedIn skipped: signed out. Sign in again in ${LINKEDIN_PLACE}.`;
  if (linkedinSkipped === "not_connected") return "LinkedIn skipped: not connected.";
  if (linkedinSkipped === "daily_done") return "LinkedIn skipped: today's reading is done.";
  if (linkedinSkipped === "profile_saving") return "LinkedIn skipped: the browser is saving your sign-in.";
  if (linkedinSkipped === "busy") return "LinkedIn skipped: a LinkedIn reading is already running.";
  if (linkedinSkipped === "outside_hours") return "LinkedIn skipped: outside its reading hours.";
  if (linkedinSkipped === "month_spent") return "LinkedIn skipped: this month's LinkedIn budget is used up.";
  // A planned reading that waited past its day, or whose schedule or source was switched off meanwhile.
  if (linkedinSkipped === "plan_changed") return "LinkedIn skipped: this reading is no longer planned.";
  // LinkedIn was taken out of the search sources after this search was queued.
  if (linkedinSkipped === "source_off") return "LinkedIn skipped: it is not one of your search sources.";
  const info = record(detail);
  if (linkedinSkipped === "read_recently") {
    const hours = typeof info?.hours === "number" && Number.isInteger(info.hours) && info.hours >= 1 && info.hours <= 24 ? info.hours : null;
    if (hours === 1) return "LinkedIn skipped: it was read less than an hour ago.";
    return hours ? `LinkedIn skipped: it was read less than ${hours} hours ago.` : "LinkedIn skipped: it was read a short while ago.";
  }
  if (linkedinSkipped === "resting") {
    const cause = REST_CAUSES[typeof info?.cause === "string" ? info.cause : ""] ?? REST_CAUSES.check;
    const until = typeof info?.until === "string" ? new Date(info.until) : null;
    return until && !Number.isNaN(until.getTime())
      ? `LinkedIn skipped: resting until ${formatShortDate(until, timeZone)} after ${cause}.`
      : `LinkedIn skipped: resting after ${cause}.`;
  }
  return null;
}

/**
 * The reason to show beside one search. A queued search has not been decided:
 * its next claim reads the connection again, so a reason left by an earlier
 * attempt (before a Retry) is not shown.
 */
export function linkedinSkippedNote(search: { status: string; linkedinSkipped: unknown; linkedinSkippedDetail?: unknown }, timeZone?: string) {
  return search.status === "queued" ? null : linkedinSkippedLabel(search.linkedinSkipped, search.linkedinSkippedDetail, timeZone);
}

function counted(count: number, one: string) {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

/** One finished reading as it is on the record: which attempt of its task it was, and its numbers. */
export type LinkedinReadingSummary = {
  attempt: number;
  resultPages: number | null;
  jobPages: number | null;
  seconds: number | null;
  trafficMb: number | null;
  costUsd: number | null;
};

/**
 * What one LinkedIn reading did and cost, for the operator's task list: pages
 * opened, minutes, and the megabytes and US dollars the browser provider
 * reported for it. A task that was taken up again has one line per reading,
 * each named by its attempt (`several`). A reading that ended without its
 * worker's numbers says so, because it counted as its whole allowance.
 */
export function linkedinReadingLine(reading: LinkedinReadingSummary, several = false) {
  const name = several ? `LinkedIn reading (attempt ${reading.attempt})` : "LinkedIn reading";
  if (reading.resultPages === null || reading.jobPages === null) return `${name}: no report from the worker; counted as its whole allowance.`;
  const parts = [counted(reading.resultPages, "result page"), counted(reading.jobPages, "job page")];
  if (reading.seconds !== null) parts.push(reading.seconds < 60 ? "under 1 min" : `${Math.round(reading.seconds / 60)} min`);
  if (reading.trafficMb !== null && reading.costUsd !== null) {
    const dollars = reading.costUsd > 0 && reading.costUsd < 0.005 ? "under $0.01" : `$${reading.costUsd.toFixed(2)}`;
    parts.push(`${Number(reading.trafficMb.toFixed(1))} MB`, dollars);
  } else parts.push("size and cost not reported");
  return `${name}: ${parts.join(", ")}.`;
}
