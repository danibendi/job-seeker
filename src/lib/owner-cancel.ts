/** The reason kept on a task and its request when the person cancels it in the app. */
export const CANCELLED_IN_APP = "Cancelled from Job Seeker";
/** The same, when their assistant cancels it at their request (the MCP tool). */
export const CANCELLED_BY_ASSISTANT = "Cancelled";

export const OWNER_CANCEL_REASONS = [CANCELLED_IN_APP, CANCELLED_BY_ASSISTANT];

/**
 * A cancelled task leaves its request "failed", which keeps Retry available.
 * One the person cancelled is their own choice, not a failure to report (DEV-263).
 */
export function cancelledByOwner(request: { status: string; errorMd: string | null }) {
  return request.status === "failed" && request.errorMd !== null && OWNER_CANCEL_REASONS.includes(request.errorMd);
}
