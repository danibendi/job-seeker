import type { AgentTaskExecutor } from "./agent-task-contract";

export type WorkerExecutor = Exclude<AgentTaskExecutor, "unassigned">;

const WORKER_EXECUTORS: readonly WorkerExecutor[] = ["codex", "hermes", "api"];

export const EXECUTOR_LABELS: Record<WorkerExecutor, string> = {
  codex: "Codex (ChatGPT subscription)",
  hermes: "Hermes",
  api: "Direct model API",
};

/**
 * The executors the operator may choose in Operator → Setup and when assigning
 * a task. Codex on a ChatGPT subscription is the supported default; an
 * installation that runs Hermes or the direct API worker lists them in
 * `COMPASS_SELECTABLE_EXECUTORS` (comma-separated, first is the default).
 */
export function selectableExecutors(env: Record<string, string | undefined> = process.env): WorkerExecutor[] {
  const listed = (env.COMPASS_SELECTABLE_EXECUTORS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value): value is WorkerExecutor => (WORKER_EXECUTORS as readonly string[]).includes(value));
  const unique = [...new Set(listed)];
  return unique.length ? unique : ["codex"];
}

/**
 * Reads a stored executor choice safely: a choice this installation no longer
 * offers (for example Hermes or the direct API after the move to Codex) is
 * treated as the default executor. "Not chosen yet" stays as it is, so a fresh
 * installation keeps its work queued until the operator saves Setup.
 */
export function supportedExecutor(value: string | null | undefined, allowed: readonly WorkerExecutor[] = selectableExecutors()): AgentTaskExecutor {
  if (!value || value === "unassigned") return "unassigned";
  return (allowed as readonly string[]).includes(value) ? value as WorkerExecutor : allowed[0];
}

/**
 * The only source list the direct model API's worker runs: public search and
 * nothing else. This mirrors the worker's own rule
 * (`scripts/compass_worker/api.py`: a list whose set is exactly `{"public"}`),
 * so Setup, queueing a new search, Assign and the retry of a request from before
 * tasks never give it a search it would refuse. A claim does not check this: a
 * search that reaches the API another way (queued before this rule, then
 * retried) is stopped by the worker's refusal.
 */
export function isPublicOnlySources(sources: unknown) {
  return Array.isArray(sources) && sources.length > 0 && sources.every((source) => source === "public");
}

/**
 * Whether the direct model API can run a queued search. Two lists must both be
 * public-only: `sources`, which is what the worker receives, and the sources
 * the search asked for (`requestedSources`, when a claim has recorded them),
 * because a search that lost LinkedIn while the owner was signed out gets it
 * back at its next claim.
 */
export function directApiCanRunSearch(payload: Record<string, unknown> | null) {
  if (!payload) return false;
  const requested = Array.isArray(payload.requestedSources) ? payload.requestedSources : payload.sources;
  return isPublicOnlySources(payload.sources) && isPublicOnlySources(requested);
}

/**
 * Why the direct model API cannot run a search with these sources, or null when
 * it can or another assistant runs the search. It cannot read sites, record
 * Watchlist decisions or open LinkedIn. Choosing no source at all is not refused here.
 */
export function searchExecutorSourcesRefusal(executor: string, sources: readonly string[]): string | null {
  if (executor !== "api") return null;
  if (sources.includes("watchlist")) return "The direct model API cannot check Watchlist sites. Choose Codex or Hermes for searches, or switch Watchlist sites off.";
  if (sources.includes("linkedin")) return "The direct model API cannot read LinkedIn. Choose Codex or Hermes for searches, or switch LinkedIn off.";
  if (sources.length > 0 && !isPublicOnlySources(sources)) return "The direct model API runs public search only. Choose Codex or Hermes for searches.";
  return null;
}

/** Where search sources are switched on, and where LinkedIn is connected. Messages link these words to the screen (PlaceText). */
export const SETUP_PLACE = "Operator → Setup";
export const LINKEDIN_PLACE = "Settings → Search";

/** Why a search cannot be queued, in words meant for the person who asked for it. */
export class SearchRefusedError extends Error {}

/** Refuses a search configuration the direct model API cannot run, in Operator → Setup and when a search is queued. */
export function assertSearchExecutorSources(executor: string, sources: readonly string[]) {
  const refusal = searchExecutorSourcesRefusal(executor, sources);
  if (refusal) throw new SearchRefusedError(refusal);
}

/**
 * The executors a queued task may be assigned to in Operator → Tasks. The
 * assign action applies the same rule, so the list never offers a choice it
 * would refuse or that no worker could take:
 * - a search review runs on Codex only;
 * - the direct model API runs a search only when it asked for public search alone;
 * - a LinkedIn sign-in is opened by the search worker it was queued for, within
 *   its short window, so it is never reassigned (a new one starts from Settings → Search).
 */
export function assignableExecutors(task: { kind: string; payload: Record<string, unknown> | null }, offered: readonly WorkerExecutor[] = selectableExecutors()): WorkerExecutor[] {
  if (task.kind === "linkedin_signin") return [];
  if (task.kind === "search_review") return offered.filter((executor) => executor === "codex");
  if (task.kind === "search" && !directApiCanRunSearch(task.payload)) return offered.filter((executor) => executor !== "api");
  return [...offered];
}
