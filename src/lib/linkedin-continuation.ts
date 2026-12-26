/**
 * Cash ceilings for one search task, checked before a task that already used a
 * hosted browser is given another; provider usage can lag. A task is now one
 * sitting, read as whole pages over a home connection, which costs more per
 * page than the old blocked-media reads. How much is read in a day is bounded
 * by the sitting and day ceilings in linkedin-pacing.ts, not by this figure.
 */
export const DEFAULT_LINKEDIN_BROWSER_BUDGETS_USD = { bootstrap_30d: 2, daily_1d: 2 } as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function dollars(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Whether a finished search left LinkedIn work that is read later: by the next
 * reading (`next_sitting`), or, on records from before readings were paced, by
 * a follow-up task (`resume`).
 */
export function linkedinContinuesLater(result: Record<string, unknown> | null | undefined) {
  const continuation = record(result?.linkedin_continuation);
  return continuation.resume === true || continuation.reason === "next_sitting";
}

export function linkedinContinuation(input: {
  result: Record<string, unknown>;
  coverage: unknown;
  payload: Record<string, unknown>;
  currentPolicyHash: string;
}) {
  const coverage = record(input.coverage);
  const collection = record(input.result.linkedin_collection ?? input.result);
  const phase = coverage.phase;
  if (phase !== "bootstrap_30d" && phase !== "daily_1d") return null;
  const state = record(phase === "daily_1d" ? coverage.fresh : coverage.backfill);
  const usage = record(collection.browser_usage);
  const browserCost = dollars(usage.browserCost), networkCost = dollars(usage.proxyCost);
  const previousSpend = dollars(input.payload.browserSpendUsd ?? 0);
  const budgets = record(input.payload.browserBudgetsUsd);
  const ceiling = dollars(budgets[phase]) ?? DEFAULT_LINKEDIN_BROWSER_BUDGETS_USD[phase];
  const spent = previousSpend !== null && browserCost !== null && networkCost !== null
    ? previousSpend + browserCost + networkCost : null;
  const base = { phase, planHash: state.plan_hash, browserSpendUsd: spent, browserBudgetUsd: ceiling };
  if (coverage.complete === true) return { ...base, resume: false, reason: "complete" };
  if (state.policy_hash !== input.currentPolicyHash) return { ...base, resume: false, reason: "policy_changed" };
  const gaps = Array.isArray(coverage.gaps) ? coverage.gaps.map(record) : [];
  // A source limit in one lane must not strand accessible pages or stored
  // detail IDs elsewhere. The collector retains terminal lane/detail gaps and
  // explicitly reports whether any accessible work remains.
  const blockers = new Set(["authentication_required", "configuration_required", "browser_unavailable"]);
  if (collection.provider_blocked === true || gaps.some((gap) => blockers.has(String(gap.reason)))) return { ...base, resume: false, reason: "source_gap" };
  // A reading can use up its allowance with nothing waiting to be named in a
  // gap: its last permitted job page ended a result page, and further result
  // pages are still unread. Its own record says which allowance ended it.
  const allowanceStop = ["page_allowance", "job_allowance", "time_allowance"].includes(String(record(collection.pace).stopReason));
  const budgetStop = allowanceStop || gaps.some((gap) => ["page_budget", "detail_budget", "time_budget"].includes(String(gap.reason)));
  const counts = record(collection.collection);
  const advanced = Number(counts.page_receipts ?? 0) > 0 || Number(counts.detail_acknowledgements ?? 0) > 0
    || Number(counts.terminal_gap_receipts ?? 0) > 0;
  // What is left is not read by a follow-up task: one task is one sitting, and
  // the app decides when LinkedIn is read again (src/lib/linkedin-pacing.ts).
  // So whether the next reading carries on does not depend on this task's own
  // browser figures: a local browser has no provider receipt at all, and the
  // per-task spending figure only says whether this same task may use a
  // browser again, which it never does.
  if (budgetStop && advanced && collection.resume_required === true) return { ...base, resume: false, reason: "next_sitting" };
  if (usage.status !== "stopped" || spent === null) return { ...base, resume: false, reason: "browser_usage_unconfirmed" };
  if (spent >= ceiling) return { ...base, resume: false, reason: "browser_budget" };
  return { ...base, resume: false, reason: "no_resumable_progress" };
}
