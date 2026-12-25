import { desc, eq } from "drizzle-orm";
import type { getDb } from "@/db";
import { jobStatusHistory } from "@/db/schema";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** `now`, or one millisecond after `latest` when that is not already earlier than `now`. */
export function timeAfter(latest: Date | null | undefined, now: Date) {
  return latest && latest.getTime() >= now.getTime() ? new Date(latest.getTime() + 1) : now;
}

/**
 * The time for a role's next move and its history entry. Call it with the role's row locked.
 * Undo reads the latest entry by time, so entries have to sort in the order they were written. The clock
 * alone does not promise that: answering "Did you apply?" dates its second entry a millisecond ahead, and
 * two moves can land in the same millisecond. So the time is never earlier than just after the latest entry.
 */
export async function historyClock(tx: Tx, jobId: string) {
  const [latest] = await tx.select({ createdAt: jobStatusHistory.createdAt }).from(jobStatusHistory)
    .where(eq(jobStatusHistory.jobId, jobId)).orderBy(desc(jobStatusHistory.createdAt)).limit(1);
  return timeAfter(latest?.createdAt, new Date());
}
