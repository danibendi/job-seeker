import { desc, eq } from "drizzle-orm";
import type { getDb } from "@/db";
import { jobPostingOpens, jobStatusHistory } from "@/db/schema";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** `now`, or one millisecond after `latest` when that is not already earlier than `now`. */
export function timeAfter(latest: Date | null | undefined, now: Date) {
  return latest && latest.getTime() >= now.getTime() ? new Date(latest.getTime() + 1) : now;
}

/** The latest of the given times, or null when there is none. */
export function latestTime(...times: Array<Date | null | undefined>) {
  return times.reduce<Date | null>((latest, time) => (time && (!latest || time > latest) ? time : latest), null);
}

/**
 * The time for a role's next move, review or answer, and its history entry. Call it with the role's row locked.
 * It is later than two things the clock alone does not promise to be earlier:
 * - the role's latest history entry. Undo reads the latest entry by time, so entries have to sort in the order they
 *   were written, yet answering "Did you apply?" dates its second entry a millisecond ahead and two moves can land in
 *   the same millisecond;
 * - the last time its posting was opened. "Did you apply?" stays open while the opening is not earlier than the
 *   role's last move or review (applyPromptOpen), so a decision in the opening's millisecond would leave it open.
 */
export async function historyClock(tx: Tx, jobId: string) {
  const [entry] = await tx.select({ createdAt: jobStatusHistory.createdAt }).from(jobStatusHistory)
    .where(eq(jobStatusHistory.jobId, jobId)).orderBy(desc(jobStatusHistory.createdAt)).limit(1);
  const [opening] = await tx.select({ openedAt: jobPostingOpens.openedAt }).from(jobPostingOpens).where(eq(jobPostingOpens.jobId, jobId)).limit(1);
  return timeAfter(latestTime(entry?.createdAt, opening?.openedAt), new Date());
}
