// Pure rules for the owner's LinkedIn connection. The database code lives in
// linkedin-connection.ts; everything here is deterministic and unit-tested.
import { LINKEDIN_PLACE } from "./executor-options";

export const LINKEDIN_CONNECTION_STATUSES = ["not_connected", "connected", "signed_out"] as const;
export type LinkedinConnectionStatus = (typeof LINKEDIN_CONNECTION_STATUSES)[number];
export const LINKEDIN_SIGNIN_OUTCOMES = ["connected", "expired", "cancelled", "failed"] as const;
export type LinkedinSigninOutcome = (typeof LINKEDIN_SIGNIN_OUTCOMES)[number];

/** Only the provider's own live-view host may be shown as a sign-in link. */
export const LINKEDIN_SIGNIN_LINK_HOSTS = ["live.browser-use.com"] as const;
export const LINKEDIN_SIGNIN_DEFAULT_MINUTES = 30;
export const LINKEDIN_CATCH_UP_MAX_SECONDS = 30 * 24 * 60 * 60;
/** Time a worker may take to stop the hosted browser after its window closes. */
export const LINKEDIN_SIGNIN_STOP_GRACE_MS = 2 * 60_000;
/**
 * After an owner Cancel, the cancelled worker loses its authority within one
 * lease (120 s); an allocation it had already requested resolves within the
 * provider request timeout (35 s). After this, a new session's worker sees and
 * stops any browser it left, and the cancelled worker can start no other.
 */
export const LINKEDIN_SIGNIN_CANCEL_STOP_MS = 180_000;

/**
 * Upper bound on how long a hosted browser from a session claimed now can run:
 * the worker asks the provider for the window plus up to three minutes, from
 * allocation just after the claim; one more minute covers that delay.
 */
export function signinCleanupDeadline(claimedAt: Date, windowSeconds: number) {
  return new Date(claimedAt.getTime() + (windowSeconds + 240) * 1_000);
}
const DAY_SECONDS = 24 * 60 * 60;

/** The sign-in window, 30 minutes unless an operator shortens it (1–30) for testing. */
export function linkedinSigninWindowSeconds(raw: string | undefined) {
  const minutes = raw === undefined || raw.trim() === "" ? LINKEDIN_SIGNIN_DEFAULT_MINUTES : Number(raw);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > LINKEDIN_SIGNIN_DEFAULT_MINUTES) {
    throw new Error("COMPASS_LINKEDIN_SIGNIN_MINUTES must be a whole number from 1 to 30");
  }
  return minutes * 60;
}

/** A sign-in link must be an HTTPS URL on the provider's live-view host. */
export function isAllowedSigninLink(value: string) {
  if (value.length > 4_000 || /[\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.port === ""
      && (LINKEDIN_SIGNIN_LINK_HOSTS as readonly string[]).includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The visible account name LinkedIn showed, normalized for storage. */
export function normalizedAccountName(value: string) {
  const name = value.replace(/\s+/g, " ").trim();
  return name.length >= 1 && name.length <= 200 ? name : null;
}

/**
 * The connection a sign-in was made on, as its worker reports it: the
 * two-letter country of the home-type connection the browser provider
 * confirmed, or `local` for a browser on the operator's own computer, which
 * the operator declared to be on the user's home connection.
 */
export function normalizedSigninConnection(value: unknown) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z]{2}$/.test(text) || text === "local" ? text : null;
}

export type LinkedinConnectionRow = {
  status: string;
  accountName: string | null;
  /** The connection the sign-in was made on (a country, or `local`); missing on a connection from before readings were paced. */
  signinConnection?: string | null;
  signedOutAt: Date | null;
  signinTaskId: string | null;
  signinLiveUrl: string | null;
  signinReadyAt: Date | null;
  signinExpiresAt: Date | null;
  signinOutcome: string | null;
  signinEndedAt: Date | null;
};

/**
 * The sign-in's task. `accountUnconfirmed`: its worker saw LinkedIn signed in
 * but could not read which account while the live view was open, and said so
 * (the task's checkpoint, `linkedin_signin_page`). `signInPageNotShown`: a
 * sign-in that had to be seen failed because LinkedIn showed another page
 * than its sign-in page once the worker had removed its session; signing in
 * again would meet the same page, so the card points to the operator.
 */
export type SigninTaskRef = { id: string; status: string; leaseExpiresAt: Date | null; accountUnconfirmed?: boolean; signInPageNotShown?: boolean };

/** What a sign-in task's worker last reported about the page, from its checkpoint. */
export const SIGNIN_ACCOUNT_UNCONFIRMED = "signed_in_unconfirmed";
export function signinAccountUnconfirmed(checkpoint: unknown) {
  return Boolean(checkpoint && typeof checkpoint === "object" && (checkpoint as Record<string, unknown>).linkedin_signin_page === SIGNIN_ACCOUNT_UNCONFIRMED);
}
export const SIGNIN_PAGE_NOT_SHOWN = "sign_in_page_not_shown";
export function signinPageNotShown(checkpoint: unknown) {
  return Boolean(checkpoint && typeof checkpoint === "object" && (checkpoint as Record<string, unknown>).linkedin_signin_page === SIGNIN_PAGE_NOT_SHOWN);
}

/**
 * `settling` on a failed sign-in: its worker has said the sign-in failed and
 * is still writing why (its task is running with a live lease). The card
 * waits for that reason, checking again, instead of offering a retry that
 * may be the wrong advice.
 */
export type LinkedinCardState =
  | { kind: "not_connected"; attemptFailed: boolean; stoppedAfterOpening?: boolean; signInPageNotShown?: boolean; settling?: boolean }
  | { kind: "opening"; taskId: string }
  | { kind: "ready"; taskId: string; liveUrl: string; expiresAt: Date; accountUnconfirmed?: boolean }
  | { kind: "connected"; accountName: string; lastReadAt: Date | null }
  | { kind: "signed_out"; signedOutAt: Date | null; attemptFailed: boolean; stoppedAfterOpening?: boolean; signInPageNotShown?: boolean; settling?: boolean }
  | { kind: "window_closed"; closedAt: Date; settling?: boolean; accountUnconfirmed?: boolean };

/** True while the sign-in session's task can still produce or use a link. */
export function signinSessionActive(row: LinkedinConnectionRow | null, task: SigninTaskRef | null) {
  return Boolean(row?.signinTaskId && task && task.id === row.signinTaskId && row.signinOutcome === null
    && (task.status === "queued" || task.status === "running"));
}

/**
 * The link is shown only to the signed-in owner, only while its worker holds a
 * live lease, and only before the window closes.
 */
export function visibleSigninLink(row: LinkedinConnectionRow | null, task: SigninTaskRef | null, now: Date) {
  if (!row || !signinSessionActive(row, task) || task?.status !== "running") return null;
  if (!task.leaseExpiresAt || task.leaseExpiresAt <= now) return null;
  if (!row.signinLiveUrl || !row.signinReadyAt || !row.signinExpiresAt || row.signinExpiresAt <= now) return null;
  return isAllowedSigninLink(row.signinLiveUrl) ? { taskId: task.id, liveUrl: row.signinLiveUrl, expiresAt: row.signinExpiresAt } : null;
}

/**
 * Whether the owner's connection may be read: connected, with the account
 * name, by a sign-in whose worker said which home connection it used.
 */
export function linkedinReadable(row: Pick<LinkedinConnectionRow, "status" | "accountName" | "signinConnection"> | null) {
  return row?.status === "connected" && Boolean(row.accountName) && Boolean(row.signinConnection);
}

/**
 * A connection that needs the owner to sign in again: LinkedIn signed her out,
 * or the sign-in was made before readings were paced, so nothing says which
 * connection it used. Both are shown and treated as signed out.
 */
export function linkedinSignedOut(row: Pick<LinkedinConnectionRow, "status" | "accountName" | "signinConnection"> | null) {
  return row?.status === "signed_out" || (row?.status === "connected" && !linkedinReadable(row));
}

export type LinkedinSigninMode = "connect" | "switch" | "fresh";

/**
 * What a sign-in session does about an account its browser already holds when
 * it opens. `switch`: the owner is connected and wants another account, so the
 * session waits for a different account or a new sign-in. `fresh`: a
 * connection existed and is not read now (LinkedIn signed her out, asked for a
 * check or showed another account, or the sign-in is from before readings
 * were paced). Only a sign-in the worker sees happen in that session connects,
 * so its worker first makes sure the browser holds no LinkedIn session; a
 * session that survived in the browser never reconnects by itself. `connect`:
 * there has never been a connection.
 */
export function linkedinSigninMode(row: Pick<LinkedinConnectionRow, "status" | "accountName" | "signinConnection"> | null): LinkedinSigninMode {
  if (linkedinReadable(row)) return "switch";
  return linkedinSignedOut(row) ? "fresh" : "connect";
}

export function linkedinCardState(input: { row: LinkedinConnectionRow | null; task: SigninTaskRef | null; lastReadAt: Date | null; now: Date }): LinkedinCardState {
  const { row, task, now } = input;
  const link = visibleSigninLink(row, task, now);
  const unconfirmed = Boolean(task?.accountUnconfirmed && row?.signinTaskId === task.id);
  if (link) return { kind: "ready", ...link, ...(unconfirmed ? { accountUnconfirmed: true } : {}) };
  if (signinSessionActive(row, task) && task) {
    // An opened window that has passed, while the worker stops the browser and reports.
    if (row?.signinReadyAt && row.signinExpiresAt && row.signinExpiresAt <= now) {
      return { kind: "window_closed", closedAt: row.signinExpiresAt, settling: true, ...(unconfirmed ? { accountUnconfirmed: true } : {}) };
    }
    // A queued request past its deadline is expired by the reader before it gets here.
    return { kind: "opening", taskId: task.id };
  }
  const attemptFailed = row?.signinOutcome === "failed";
  // The last sign-in failed after its link was shown: it was open, and stopped.
  // Or it failed before, because LinkedIn did not show its sign-in page.
  // Or no reason is known yet while its worker still holds the task: the reason comes with the task's end.
  const stopped = attemptFailed && Boolean(row?.signinReadyAt) ? { stoppedAfterOpening: true }
    : attemptFailed && task?.signInPageNotShown && row?.signinTaskId === task.id ? { signInPageNotShown: true }
    : attemptFailed && task && row?.signinTaskId === task.id && task.status === "running"
      && task.leaseExpiresAt !== null && task.leaseExpiresAt > now ? { settling: true } : {};
  if (row && linkedinReadable(row) && row.accountName) return { kind: "connected", accountName: row.accountName, lastReadAt: input.lastReadAt };
  if (row && linkedinSignedOut(row)) return { kind: "signed_out", signedOutAt: row.signedOutAt, attemptFailed, ...stopped };
  if (row?.signinOutcome === "expired" && (row.signinExpiresAt ?? row.signinEndedAt)) {
    return { kind: "window_closed", closedAt: (row.signinExpiresAt ?? row.signinEndedAt) as Date, ...(unconfirmed ? { accountUnconfirmed: true } : {}) };
  }
  return { kind: "not_connected", attemptFailed, ...stopped };
}

/** Settings shows the card while LinkedIn is a search source, and until an open sign-in ends when it no longer is. */
export function linkedinCardShown(state: LinkedinCardState, isSource: boolean) {
  return isSource || state.kind === "opening" || state.kind === "ready" || (state.kind === "window_closed" && state.settling === true);
}

/** Whether a sign-in session should be ended now, and why. */
export function staleSigninOutcome(row: LinkedinConnectionRow | null, task: SigninTaskRef | null, now: Date): LinkedinSigninOutcome | null {
  if (!row?.signinTaskId || row.signinOutcome !== null) return null;
  if (!task || task.id !== row.signinTaskId) return "failed";
  if (task.status === "cancelled") return "cancelled";
  if (task.status !== "queued" && task.status !== "running") return "failed";
  // A worker that stopped reporting holds no live session.
  if (task.status === "running" && (!task.leaseExpiresAt || task.leaseExpiresAt <= now)) return "failed";
  if (!row.signinExpiresAt) return null;
  // A request no worker opened in time ends at its deadline. An open window
  // gets a short grace for the worker to stop the browser and report.
  const grace = task.status === "running" && row.signinReadyAt ? LINKEDIN_SIGNIN_STOP_GRACE_MS : 0;
  if (row.signinExpiresAt.getTime() + grace <= now.getTime()) return "expired";
  return null;
}

/**
 * Search skips LinkedIn unless the owner's account is connected. Returns the
 * sources a claimed search may use and the account name it must see.
 */
export function linkedinSearchAdmission(sources: readonly string[], row: { status: string; accountName: string | null; signinConnection?: string | null; connectedAt?: Date | null } | null) {
  if (!sources.includes("linkedin")) return { sources: [...sources], skipped: null, expectedName: null, connectedAt: null };
  if (row && linkedinReadable(row)) {
    return { sources: [...sources], skipped: null, expectedName: row.accountName, connectedAt: row.connectedAt?.toISOString() ?? null };
  }
  return {
    sources: sources.filter((source) => source !== "linkedin"),
    skipped: (linkedinSignedOut(row) ? "signed_out" : "not_connected") as LinkedinSkipReason,
    expectedName: null,
    connectedAt: null,
  };
}

/**
 * The sources a search asked for when it was queued. Claim-time admission
 * narrows `sources`; a retry after reconnecting starts again from these.
 */
export function requestedSearchSources(payload: Record<string, unknown>) {
  const raw = Array.isArray(payload.requestedSources) ? payload.requestedSources : payload.sources;
  return Array.isArray(raw) ? raw.filter((source): source is string => typeof source === "string") : [];
}

/** Why a search left LinkedIn out because of the connection. */
export type LinkedinSkipReason = "signed_out" | "not_connected";
/** Why a search left LinkedIn out because of how much, and when, LinkedIn is read (src/lib/linkedin-pacing.ts). */
export const LINKEDIN_PACING_SKIPS = ["daily_done", "resting", "read_recently", "busy", "profile_saving", "outside_hours", "month_spent", "plan_changed", "source_off"] as const;
export type LinkedinPacingSkip = (typeof LINKEDIN_PACING_SKIPS)[number];
export type LinkedinSkip = LinkedinSkipReason | LinkedinPacingSkip;
/** What a pacing reason needs to be put in words: when a rest ends and why, or how long the gap is. */
export type LinkedinSkipDetail = { until?: string; cause?: string; hours?: number };

/** What the owner is told when a search is cancelled because LinkedIn was its only source and could not be read. */
export function sourcelessSearchMessage(skipped: LinkedinSkipReason) {
  return skipped === "signed_out"
    ? `Skipped: LinkedIn signed you out. Sign in again in ${LINKEDIN_PLACE}.`
    : `Skipped: LinkedIn is not connected. Connect it in ${LINKEDIN_PLACE}.`;
}

/**
 * What such a cancelled search keeps in its payload: why LinkedIn was left out,
 * which Activity shows, and the sources it asked for, which a retry starts
 * from. The account of an earlier connection is dropped; `sources` stays as it
 * was, because the search read nothing.
 */
export function sourcelessSearchPayload(payload: Record<string, unknown>, skipped: LinkedinSkip, detail: LinkedinSkipDetail | null = null) {
  const { linkedinAccount: _account, linkedinPace: _pace, linkedinSkippedDetail: _detail, ...kept } = payload;
  void _account; void _pace; void _detail;
  return { ...kept, requestedSources: requestedSearchSources(payload), linkedinSkipped: skipped, ...(detail ? { linkedinSkippedDetail: detail } : {}) };
}

/**
 * The payload a task is queued again with at an owner Retry. Why an earlier
 * attempt left LinkedIn out is dropped, so a search held later (for example at
 * its browser budget) never asks an owner who has since connected to sign in
 * again. The sources the search asked for, and everything else, stay.
 */
export function payloadForRetry(payload: Record<string, unknown>) {
  const { linkedinSkipped: _skipped, linkedinSkippedDetail: _detail, ...kept } = payload;
  void _skipped; void _detail;
  return kept;
}

/**
 * A daily LinkedIn read looks back to the start of the last finished read of the
 * same plan: at least one day, at most 30 days. With no finished read in the
 * last 30 days it looks back the full 30 days.
 */
export function linkedinCatchUpLookbackSeconds(scanStartedAt: Date, lastFinishedScanStartedAt: Date | null) {
  if (!lastFinishedScanStartedAt) return LINKEDIN_CATCH_UP_MAX_SECONDS;
  const gap = Math.ceil((scanStartedAt.getTime() - lastFinishedScanStartedAt.getTime()) / 1_000);
  return Math.min(LINKEDIN_CATCH_UP_MAX_SECONDS, Math.max(DAY_SECONDS, gap));
}

/** Whole days a daily read covers, for Activity. A read up to an hour over a day still counts as one day. */
export function linkedinLookbackDays(lookbackSeconds: number) {
  if (!Number.isFinite(lookbackSeconds) || lookbackSeconds <= DAY_SECONDS + 3_600) return 1;
  return Math.min(30, Math.ceil(lookbackSeconds / DAY_SECONDS));
}
