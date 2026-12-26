import type { JobStatus } from "@/db/schema";

export const JOB_STATUSES = [
  "sourced", "to_apply", "applied", "screening", "interviewing", "offer",
  "rejected", "withdrawn", "irrelevant", "archived",
] as const satisfies readonly JobStatus[];

/** `sourced` covers both To review and Saved for later; stageLabel tells them apart where the role is known. */
export const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  sourced: "To review",
  to_apply: "Shortlisted",
  applied: "Applied",
  screening: "Recruiter screening",
  interviewing: "Interviewing",
  offer: "Offer",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  irrelevant: "Passed",
  archived: "Archived",
};

const ALLOWED_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  sourced: ["to_apply", "irrelevant", "archived"],
  to_apply: ["sourced", "applied", "irrelevant", "withdrawn", "archived"],
  applied: ["to_apply", "screening", "interviewing", "offer", "rejected", "withdrawn", "archived"],
  screening: ["applied", "interviewing", "offer", "rejected", "withdrawn", "archived"],
  interviewing: ["screening", "offer", "rejected", "withdrawn", "archived"],
  offer: ["interviewing", "rejected", "withdrawn", "archived"],
  rejected: ["archived"],
  withdrawn: ["archived"],
  irrelevant: ["sourced", "archived"],
  archived: [],
};

const QUICK_ADVANCE: Partial<Record<JobStatus, JobStatus>> = {
  sourced: "to_apply",
  to_apply: "applied",
  applied: "screening",
  screening: "interviewing",
  interviewing: "offer",
};

export function canTransitionJob(from: JobStatus, to: JobStatus) {
  return from !== to && ALLOWED_TRANSITIONS[from].includes(to);
}

export function availableJobTransitions(from: JobStatus) {
  return ALLOWED_TRANSITIONS[from];
}

export function quickAdvanceStatus(from: JobStatus) {
  return QUICK_ADVANCE[from] ?? null;
}

/** A place a job can be moved to. `sourced` means "back to review"; `later` is sourced but already looked at. */
export type JobDestination = JobStatus | "later";

export const JOB_DESTINATION_LABELS: Record<JobDestination, string> = { ...JOB_STATUS_LABELS, later: "Saved for later" };

/** The name a person sees for a role's current stage: the Pipeline tab it sits in. */
export function stageLabel(status: JobStatus, triaged: Date | string | boolean | null | undefined) {
  return status === "sourced" && triaged ? JOB_DESTINATION_LABELS.later : JOB_STATUS_LABELS[status];
}

/** The Timeline sentence for a move, naming both stages as the Pipeline tabs do. */
export function moveMessage(from: { status: JobStatus; triaged: Date | string | boolean | null | undefined }, to: { status: JobStatus; triaged: Date | string | boolean | null | undefined }) {
  return `Moved role from ${stageLabel(from.status, from.triaged)} to ${stageLabel(to.status, to.triaged)}.`;
}

type HistoryMove = { createdAt: Date | string; fromTriaged: boolean | null };
type ActivityLine = { type: string; createdAt: Date | string; payload: Record<string, unknown> | null };

/**
 * Whether each move in a role's history (newest first, as it is loaded) left the role saved for later.
 * A move records only the bucket the role came from, so the one it went to is read from what happened
 * next: the first later switch between To review and Saved for later (those write an activity line and
 * no history entry), else the bucket the next move started from, else the role as it is now.
 */
export function savedForLaterAfterMoves(history: HistoryMove[], activity: ActivityLine[], savedNow: boolean) {
  // Both kinds of switch only ever flip the bucket, so each tells what the role was just before it.
  const switches = activity.flatMap((line) => {
    if (line.type === "triage_changed" && typeof line.payload?.saved_for_later === "boolean") return [{ at: +new Date(line.createdAt), before: !line.payload.saved_for_later }];
    // "Later" from the review card: only a role still to review can get it.
    if (line.type === "feedback_added" && line.payload?.verdict === "maybe") return [{ at: +new Date(line.createdAt), before: false }];
    return [];
  }).sort((a, b) => a.at - b.at);
  return history.map((move, index) => {
    const next = index ? history[index - 1] : null;
    const from = +new Date(move.createdAt);
    const until = next ? +new Date(next.createdAt) : Infinity;
    const first = switches.find((item) => item.at > from && item.at < until);
    return first ? first.before : next ? Boolean(next.fromTriaged) : savedNow;
  });
}

const STAGE_CODES = new RegExp(`\\b(${[...JOB_STATUSES].sort((a, b) => b.length - a.length).join("|")})\\b`, "g");
const OLD_MOVE_LINE = /^(Moved role (from \w+ )?to \w+\.|Undid the move to \w+\.)$/;

/** Timeline lines stored before stages had plain names carry status codes ("Moved role from sourced to to_apply."); show them with the names used today. */
export function plainStageNames(message: string) {
  return OLD_MOVE_LINE.test(message) ? message.replace(STAGE_CODES, (code) => JOB_STATUS_LABELS[code as JobStatus]) : message;
}

export function isJobDestination(value: string): value is JobDestination {
  return value === "later" || (JOB_STATUSES as readonly string[]).includes(value);
}

export function resolveJobDestination(to: JobDestination): { status: JobStatus; triaged: boolean | null } {
  if (to === "later") return { status: "sourced", triaged: true };
  if (to === "sourced") return { status: "sourced", triaged: false };
  return { status: to, triaged: null };
}

/** Everywhere a job can go from its current state, including flipping between review and saved-for-later. */
export function jobDestinations(from: JobStatus, triaged: boolean): JobDestination[] {
  const out: JobDestination[] = [];
  if (from === "sourced") out.push(triaged ? "sourced" : "later");
  for (const status of ALLOWED_TRANSITIONS[from]) {
    out.push(status);
    if (status === "sourced") out.push("later");
  }
  return out;
}

export function canReachDestination(from: JobStatus, triaged: boolean, to: JobDestination) {
  return jobDestinations(from, triaged).includes(to);
}
