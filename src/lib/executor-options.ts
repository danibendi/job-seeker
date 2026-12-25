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
 * The executors a queued task may be assigned to in Operator → Tasks. The
 * assign action applies the same rule, so the list never offers a choice it
 * would refuse or that no worker could take:
 * - a search review runs on Codex only;
 * - the direct model API cannot check Watchlist sites;
 * - a LinkedIn sign-in is opened by the search worker it was queued for, within
 *   its short window, so it is never reassigned (a new one starts from Settings → Search).
 */
export function assignableExecutors(task: { kind: string; payload: Record<string, unknown> | null }, offered: readonly WorkerExecutor[] = selectableExecutors()): WorkerExecutor[] {
  if (task.kind === "linkedin_signin") return [];
  if (task.kind === "search_review") return offered.filter((executor) => executor === "codex");
  const sources = Array.isArray(task.payload?.sources) ? task.payload.sources : [];
  if (task.kind === "search" && sources.includes("watchlist")) return offered.filter((executor) => executor !== "api");
  return [...offered];
}
