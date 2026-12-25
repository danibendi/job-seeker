import { LINKEDIN_PLACE } from "./executor-options";
import { formatShortDate } from "./format";
import { LINKEDIN_CATCH_UP_MAX_SECONDS, linkedinLookbackDays } from "./linkedin-connection-state";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Which days a search's LinkedIn read covered, in the app's own words: the first
 * read looks back 30 days, a daily read one day, and after a gap it catches up,
 * at most 30 days. Null for a search that read no LinkedIn.
 */
export function linkedinReadLabel(result: Record<string, unknown> | null | undefined, timeZone: string) {
  const coverage = record(result?.linkedin_coverage);
  if (coverage?.phase === "bootstrap_30d") return "LinkedIn initial search: past 30 days.";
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

/** Why a search left LinkedIn out, from the reason the app recorded when a worker claimed the search. */
export function linkedinSkippedLabel(linkedinSkipped: unknown) {
  if (linkedinSkipped === "signed_out") return `LinkedIn skipped: signed out. Sign in again in ${LINKEDIN_PLACE}.`;
  if (linkedinSkipped === "not_connected") return "LinkedIn skipped: not connected.";
  return null;
}

/**
 * The reason to show beside one search. A queued search has not been decided:
 * its next claim reads the connection again, so a reason left by an earlier
 * attempt (before a Retry) is not shown.
 */
export function linkedinSkippedNote(search: { status: string; linkedinSkipped: unknown }) {
  return search.status === "queued" ? null : linkedinSkippedLabel(search.linkedinSkipped);
}
