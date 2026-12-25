import { formatShortDate } from "./format";
import { LINKEDIN_CATCH_UP_MAX_SECONDS, linkedinLookbackDays } from "./linkedin-connection-state";
import { paceFromTask } from "./linkedin-pacing";

// Every line the app shows about what a search read on LinkedIn, or why it
// left LinkedIn out, is worded here and nowhere else.

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Which days a search's LinkedIn read covered, in the app's own words: the first
 * read looks back 30 days (or the fewer days the installation sets), a daily
 * read one day, and after a gap it catches up, at most 30 days. Null for a
 * search that read no LinkedIn.
 */
export function linkedinReadLabel(result: Record<string, unknown> | null | undefined, timeZone: string) {
  const coverage = record(result?.linkedin_coverage);
  if (coverage?.phase === "bootstrap_30d") {
    const firstPass = record(coverage.backfill)?.lookback_seconds_at_start;
    const days = typeof firstPass === "number" && Number.isFinite(firstPass) && firstPass >= 86_400 ? Math.min(30, Math.round(firstPass / 86_400)) : 30;
    return days === 1 ? "LinkedIn initial search: past day." : `LinkedIn initial search: past ${days} days.`;
  }
  if (coverage?.phase !== "daily_1d") return null;
  const fresh = record(coverage.fresh);
  const lookback = fresh?.lookback_seconds_at_start;
  const started = typeof fresh?.scan_started_at === "string" ? new Date(fresh.scan_started_at) : null;
  const days = typeof lookback === "number" ? linkedinLookbackDays(lookback) : 1;
  // A read never looks back more than 30 days, so a larger stored number is read as that
  // limit, as the day count is; a start the calendar cannot show falls back to the plain line.
  const since = started && typeof lookback === "number" ? new Date(started.getTime() - Math.min(lookback, LINKEDIN_CATCH_UP_MAX_SECONDS) * 1_000) : null;
  if (days <= 1 || !since || Number.isNaN(since.getTime())) return "LinkedIn daily search: past day.";
  return `LinkedIn search: past ${days} days, since ${formatShortDate(since, timeZone)}.`;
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
  if (linkedinSkipped === "signed_out") return "LinkedIn skipped: signed out. Sign in again in Settings → Search.";
  if (linkedinSkipped === "not_connected") return "LinkedIn skipped: not connected.";
  if (linkedinSkipped === "daily_done") return "LinkedIn skipped: today's reading is done.";
  if (linkedinSkipped === "busy") return "LinkedIn skipped: a LinkedIn reading is already running.";
  if (linkedinSkipped === "outside_hours") return "LinkedIn skipped: outside its reading hours.";
  if (linkedinSkipped === "month_spent") return "LinkedIn skipped: this month's LinkedIn budget is used up.";
  // A planned reading that waited past its day, or whose schedule or source was switched off meanwhile.
  if (linkedinSkipped === "plan_changed") return "LinkedIn skipped: this reading is no longer planned.";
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

/**
 * What one LinkedIn reading did and cost, for the operator's task list: pages
 * opened, minutes, and the megabytes and US dollars the browser provider
 * reported for it. Null for a task whose current attempt reported no reading.
 */
export function linkedinReadingLine(task: { result?: unknown; checkpoint?: unknown; attemptCount: number }) {
  const reading = paceFromTask(task.result, task.checkpoint, task.attemptCount);
  if (!reading || reading.resultPages === null || reading.jobPages === null) return null;
  const parts = [counted(reading.resultPages, "result page"), counted(reading.jobPages, "job page")];
  if (reading.seconds !== null) parts.push(reading.seconds < 60 ? "under 1 min" : `${Math.round(reading.seconds / 60)} min`);
  if (reading.trafficMb !== null && reading.costUsd !== null) {
    const dollars = reading.costUsd > 0 && reading.costUsd < 0.005 ? "under $0.01" : `$${reading.costUsd.toFixed(2)}`;
    parts.push(`${Number(reading.trafficMb.toFixed(1))} MB`, dollars);
  } else parts.push("size and cost not reported");
  return `LinkedIn reading: ${parts.join(", ")}.`;
}
