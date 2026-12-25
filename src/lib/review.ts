import { z } from "zod";
import type { FitFactor, JobStatus } from "@/db/schema";
import { JOB_STATUSES } from "@/lib/job-workflow";

export type ReviewReason = { direction: "+" | "-"; factor: string };

/**
 * The two factors a Home review row shows: the best reason and the main concern.
 * Without a concern it shows the two best reasons; without reasons, the two main concerns.
 */
export function reviewReasons(factors: readonly FitFactor[] | null | undefined): ReviewReason[] {
  const usable = (factors ?? []).filter((item) => item.factor?.trim() && Number.isFinite(item.weight));
  const plus = usable.filter((item) => item.direction === "+").sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  const minus = usable.filter((item) => item.direction === "-").sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  const picked = [plus[0], minus[0]].filter(Boolean) as FitFactor[];
  for (const item of [...plus.slice(1), ...minus.slice(1)]) {
    if (picked.length >= 2) break;
    picked.push(item);
  }
  return picked.slice(0, 2).map((item) => ({ direction: item.direction, factor: item.factor.trim() }));
}

/** Statuses for which opening the posting leads to "Did you apply?". */
export const APPLY_PROMPT_STATUSES = ["sourced", "to_apply"] as const satisfies readonly JobStatus[];

export function asksDidYouApply(status: JobStatus) {
  return (APPLY_PROMPT_STATUSES as readonly JobStatus[]).includes(status);
}

/**
 * Whether Home still asks "Did you apply?": the posting was opened since the last answer, and
 * nothing has moved or reviewed the role since (data.ts applies the same rule in SQL).
 */
export function applyPromptOpen(
  job: { status: JobStatus; statusChangedAt: Date; triagedAt: Date | null },
  prompt: { openedAt: Date; answeredAt: Date | null },
) {
  return asksDidYouApply(job.status)
    && job.statusChangedAt <= prompt.openedAt
    && (!job.triagedAt || job.triagedAt <= prompt.openedAt)
    && (!prompt.answeredAt || prompt.answeredAt < prompt.openedAt);
}

/**
 * The time to record for a posting opened now, with the role's row locked: late enough that the question it raises is
 * open (applyPromptOpen). The clock alone does not promise that. A move or answer just before can be dated a
 * millisecond ahead, and times the database wrote carry microseconds that are cut off here, so each is passed by a
 * whole millisecond.
 */
export function postingOpenedAt(
  job: { statusChangedAt: Date; triagedAt: Date | null },
  answeredAt: Date | null | undefined,
  now: Date,
) {
  const earliest = Math.max(job.statusChangedAt.getTime(), job.triagedAt?.getTime() ?? 0, answeredAt?.getTime() ?? 0) + 1;
  return new Date(Math.max(now.getTime(), earliest));
}

const jobState = z.object({
  status: z.enum(JOB_STATUSES),
  triagedAt: z.iso.datetime().nullable(),
  statusChangedAt: z.iso.datetime(),
});

/**
 * What a one-tap decision changed, so Undo can put the role back exactly. The server signs it
 * (decision-receipt.ts) and Undo applies only while the role is still in the `result` state.
 */
export const decisionReceiptSchema = z.object({
  jobId: z.guid(),
  feedbackId: z.guid().nullable(),
  historyIds: z.array(z.guid()).max(2),
  prior: jobState,
  result: jobState,
  /** Present when the decision answered "Did you apply?". */
  promptAnsweredAt: z.iso.datetime().nullable().optional(),
});

export type DecisionReceipt = z.infer<typeof decisionReceiptSchema>;

/** What a decision returns to the browser: an opaque Undo token, and the pass to attach reasons to. */
export type DecisionResult = { token: string; feedbackId: string | null };
