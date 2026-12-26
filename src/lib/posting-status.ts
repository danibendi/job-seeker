import type { JobStatus, PostingCheckResult, PostingMoveReason } from "@/db/schema";
import { formatShortDate } from "@/lib/format";

/** Roles whose postings are re-checked: to review, saved for later, and shortlisted. Applied roles are not. */
export const POSTING_CHECK_STATUSES = ["sourced", "to_apply"] as const satisfies readonly JobStatus[];
/** A run that stopped mid-check (a serverless limit, a crash) gives the role back after this. */
export const POSTING_CHECK_CLAIM_MS = 2 * 60_000;
export const POSTING_WARNING_DAYS = 7;
export const POSTING_NOT_SEEN_MOVE_DAYS = 30;
const DAY_MS = 86_400_000;

export type PostingFields = {
  status: JobStatus;
  statusChangedAt: Date;
  source: string;
  url: string;
  discoveredAt: Date;
  postingCheckedAt: Date | null;
  postingCheckResult: PostingCheckResult | null;
  postingCheckClaimedAt?: Date | null;
  postingSeenOpenAt: Date | null;
  postingMovedAt: Date | null;
  postingMovedReason: PostingMoveReason | null;
  postingBroughtBackAt: Date | null;
};

export function inPostingCheckScope(job: Pick<PostingFields, "status">) {
  return (POSTING_CHECK_STATUSES as readonly string[]).includes(job.status);
}

/** A role's source as these rules compare it: without surrounding white space, in lower case. */
function sourceName(job: Pick<PostingFields, "source">) {
  return job.source.trim().toLowerCase();
}

/** LinkedIn postings need the hosted browser, so this check never fetches them. */
export function isLinkedinPosting(job: Pick<PostingFields, "source" | "url">) {
  if (sourceName(job) === "linkedin") return true;
  try {
    return /(^|\.)linkedin\.com$/i.test(new URL(job.url).hostname);
  } catch {
    return false;
  }
}

export function isOwnerAddedRole(job: Pick<PostingFields, "source">) {
  return sourceName(job) === "manual";
}

export function postingLastSeenOpen(job: Pick<PostingFields, "postingSeenOpenAt" | "discoveredAt">) {
  return job.postingSeenOpenAt ?? job.discoveredAt;
}

/**
 * A role still in Closed because a posting check moved it there. Any later status
 * change (by the owner, the assistant or an import) supersedes the move, so a later
 * manual archive is never mistaken for an automatic one.
 */
export function isPostingMoved(job: Pick<PostingFields, "status" | "postingMovedReason" | "postingMovedAt" | "statusChangedAt">) {
  return job.status === "archived" && job.postingMovedReason != null && job.postingMovedAt != null && job.postingMovedAt.getTime() >= job.statusChangedAt.getTime();
}

/** How far back Home's "moved to Closed" line and Closed's first group look. */
export const MOVED_TO_CLOSED_DAYS = 7;

/** A posting check moved the role to Closed in the past MOVED_TO_CLOSED_DAYS days: the roles Home's line counts. */
export function movedToClosedRecently(job: Pick<PostingFields, "status" | "postingMovedReason" | "postingMovedAt" | "statusChangedAt">, now: Date) {
  return isPostingMoved(job) && job.postingMovedAt != null && job.postingMovedAt.getTime() >= now.getTime() - MOVED_TO_CLOSED_DAYS * 86_400_000;
}

function checkInProgress(job: PostingFields, now: Date) {
  return Boolean(job.postingCheckClaimedAt && now.getTime() - job.postingCheckClaimedAt.getTime() < POSTING_CHECK_CLAIM_MS);
}

/** At most once per calendar day in the workspace time zone, so a daily search always re-checks. */
export function postingCheckDue(job: PostingFields, now: Date, timeZone: string) {
  if (!inPostingCheckScope(job) || isLinkedinPosting(job)) return false;
  return !job.postingCheckedAt || calendarDay(job.postingCheckedAt, timeZone) < calendarDay(now, timeZone);
}

/**
 * Whether a role in scope should move to Closed now. `outcome` is the result of a
 * check this run just completed, if any. Without one, a role whose check is due or
 * still in progress is never moved by the 30-day rule: the check might find it open.
 */
export function postingMoveReason(job: PostingFields, now: Date, timeZone: string, outcome?: PostingCheckResult): PostingMoveReason | null {
  if (!inPostingCheckScope(job) || job.postingBroughtBackAt) return null;
  if (outcome === "closed") return "posting_closed";
  if (outcome === "open") return null;
  if (outcome === undefined && (postingCheckDue(job, now, timeZone) || checkInProgress(job, now))) return null;
  if (isOwnerAddedRole(job)) return null;
  return now.getTime() - postingLastSeenOpen(job).getTime() >= POSTING_NOT_SEEN_MOVE_DAYS * DAY_MS ? "not_seen_open" : null;
}

function calendarDay(value: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}

/** "today", "yesterday", or a short date such as "3 Nov", in the workspace time zone. */
export function postingDayLabel(value: Date, now: Date, timeZone: string) {
  const day = calendarDay(value, timeZone);
  if (day === calendarDay(now, timeZone)) return "today";
  // The previous calendar date, not "24 hours ago": days are 23 or 25 hours long when clocks change.
  const [year, month, date] = calendarDay(now, timeZone).split("-").map(Number);
  if (day === new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10)) return "yesterday";
  return formatShortDate(value, timeZone);
}

export type PostingNotice = { text: string; warn: boolean };

/** The posting line on a role page, or null for roles the check does not cover. */
export function postingNotice(job: PostingFields, now: Date, timeZone: string): PostingNotice | null {
  if (isPostingMoved(job) && job.postingMovedReason === "not_seen_open") {
    return { text: `Not seen open since ${formatShortDate(postingLastSeenOpen(job), timeZone)}`, warn: true };
  }
  if (!isPostingMoved(job) && !inPostingCheckScope(job)) return null;
  if (job.postingCheckResult === "closed" && job.postingCheckedAt) {
    return { text: `Closed when checked ${postingDayLabel(job.postingCheckedAt, now, timeZone)}`, warn: true };
  }
  const seen = postingLastSeenOpen(job);
  if (now.getTime() - seen.getTime() >= POSTING_WARNING_DAYS * DAY_MS) {
    return { text: `Not seen open since ${formatShortDate(seen, timeZone)}`, warn: true };
  }
  return { text: `Seen open ${postingDayLabel(seen, now, timeZone)}`, warn: false };
}

/** The warning line under a list row, shown only when there is something to warn about. */
export function postingRowWarning(job: PostingFields, now: Date, timeZone: string) {
  if (isPostingMoved(job)) return job.postingMovedReason === "posting_closed" ? "Posting closed" : `Not seen open since ${formatShortDate(postingLastSeenOpen(job), timeZone)}`;
  const notice = postingNotice(job, now, timeZone);
  return notice?.warn ? notice.text : null;
}

/** Why the roles in Home's count (at least one) are in Closed. Two reasons each keep their own number, so neither is said of the other's roles. */
export function movedToClosedReason({ posting_closed: closed, not_seen_open: notSeen }: Record<PostingMoveReason, number>) {
  const age = `not seen open for ${POSTING_NOT_SEEN_MOVE_DAYS} days`;
  if (!notSeen) return "posting closed";
  return closed ? `${closed} posting closed, ${notSeen} ${age}` : age;
}

/** Why a check-moved role is in Closed, for the role page. */
export function postingMoveExplanation(job: PostingFields, now: Date, timeZone: string, assistantLabel: string) {
  if (!isPostingMoved(job)) return null;
  const when = job.postingMovedAt ? postingDayLabel(job.postingMovedAt, now, timeZone) : "recently";
  if (job.postingMovedReason === "posting_closed") {
    const checked = job.postingCheckedAt ? postingDayLabel(job.postingCheckedAt, now, timeZone) : when;
    return `The posting had closed when ${assistantLabel} checked it ${checked}.`;
  }
  return `Not seen open since ${formatShortDate(postingLastSeenOpen(job), timeZone)}, so ${assistantLabel} moved it ${when}. It may still be open.`;
}
