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
 * What a one-tap decision changed, so Undo can put the role back exactly.
 * The server re-checks every field against the database before restoring it.
 */
export const decisionReceiptSchema = z.object({
  jobId: z.guid(),
  feedbackId: z.guid().nullable(),
  historyIds: z.array(z.guid()).max(2),
  prior: z.object({
    status: z.enum(JOB_STATUSES),
    triagedAt: z.iso.datetime().nullable(),
    statusChangedAt: z.iso.datetime(),
  }),
  /** Present when the decision answered "Did you apply?". */
  promptAnsweredAt: z.iso.datetime().nullable().optional(),
});

export type DecisionReceipt = z.infer<typeof decisionReceiptSchema>;

export function parseDecisionReceipt(value: unknown): DecisionReceipt {
  const text = typeof value === "string" ? value : "";
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error("That decision can no longer be undone"); }
  const parsed = decisionReceiptSchema.safeParse(raw);
  if (!parsed.success) throw new Error("That decision can no longer be undone");
  return parsed.data;
}
