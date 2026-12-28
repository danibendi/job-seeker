/** The reason kept on a task and its request when the person cancels it in the app. */
export const CANCELLED_IN_APP = "Cancelled from Job Seeker";
/** The same, when their assistant cancels it at their request (the MCP tool). */
export const CANCELLED_BY_ASSISTANT = "Cancelled";

/** Cancel on the LinkedIn card in Settings. */
export const CANCELLED_SIGNIN = "Cancelled the LinkedIn sign-in";
/** Dismissing a search review stops its tasks. */
export const DISMISSED_REVIEW = "Search review dismissed";

export const OWNER_CANCEL_REASONS = [CANCELLED_IN_APP, CANCELLED_BY_ASSISTANT];

/**
 * A cancelled task leaves its request "failed", which keeps Retry available.
 * One the person cancelled is their own choice, not a failure to report (DEV-263).
 */
export function cancelledByOwner(request: { status: string; errorMd: string | null }) {
  return request.status === "failed" && request.errorMd !== null && OWNER_CANCEL_REASONS.includes(request.errorMd);
}

/** What a cancelled task says when the person stopped it themselves, else null: its reason is then a problem to show. */
export function ownerCancelNote(task: { status: string; lastError: string | null }) {
  if (task.status !== "cancelled" || task.lastError === null) return null;
  if (task.lastError === DISMISSED_REVIEW) return DISMISSED_REVIEW;
  return task.lastError === CANCELLED_SIGNIN || OWNER_CANCEL_REASONS.includes(task.lastError) ? "Cancelled by you" : null;
}
