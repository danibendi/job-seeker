import "server-only";
import { unstable_rethrow } from "next/navigation";
import { ReviewValidationError } from "@/lib/search-review";

export type ReviewActionResult = { ok: true; href?: string; message?: string } | { ok: false; error: string };

export const REVIEW_ACTION_FAILED = "That did not work. Please retry.";

/** A failure's SQLSTATE or short error code, taken from the error or its cause; never its message. */
export function reviewFailureCode(error: unknown) {
  for (const candidate of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = candidate && typeof candidate === "object" ? (candidate as { code?: unknown }).code : null;
    if (typeof code === "string" && /^[0-9A-Za-z_]{1,32}$/.test(code)) return code;
  }
  return "unavailable";
}

/**
 * Runs a signed-in search-review action. A validation problem returns its own
 * wording. Any other failure returns a fixed message and is logged by action
 * name and error code only: a database error's message quotes the query's
 * parameters, which here are the owner's note, answers or settings, and an
 * error thrown from a server action is written to the server log in full.
 */
export async function runReviewAction(action: string, work: () => Promise<ReviewActionResult>): Promise<ReviewActionResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ReviewValidationError) return { ok: false, error: error.message };
    // Next.js signals such as a redirect must pass through untouched.
    unstable_rethrow(error);
    console.error("[search-review] action failed", { action, code: reviewFailureCode(error) });
    return { ok: false, error: REVIEW_ACTION_FAILED };
  }
}
