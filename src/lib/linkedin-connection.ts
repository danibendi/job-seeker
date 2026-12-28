import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { getDb, hasDatabase } from "@/db";
import { activityLog, agentTasks, agentWorkerContacts, linkedinConnection, linkedinSearchPages } from "@/db/schema";
import { cancelAgentTask, enqueueAgentTask, getAgentExecutionSettings } from "@/lib/agent-tasks";
import { WORKER_OFFLINE_MS } from "@/lib/assistant-status";
import { endLinkedinSignin, eraseExpiredSigninLink, lockLinkedinConnection, readLinkedinConnection, signinWindowSeconds } from "@/lib/linkedin-connection-store";
import { linkedinCardState, linkedinSigninMode, staleSigninOutcome, type LinkedinCardState, type SigninTaskRef } from "@/lib/linkedin-connection-state";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** A message the card shows next to its button, for example when the assistant is offline. */
export class LinkedinSigninUnavailable extends Error {}

async function signinTask(tx: Tx, taskId: string | null, lock = false): Promise<SigninTaskRef | null> {
  if (!taskId) return null;
  const query = tx.select({ id: agentTasks.id, status: agentTasks.status, leaseExpiresAt: agentTasks.leaseExpiresAt })
    .from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1);
  const [task] = lock ? await query.for("update") : await query;
  return task ?? null;
}

/**
 * Locks a session's task row, then the connection: the order the worker's
 * task tools use, so Cancel and settlement cannot deadlock with them.
 */
async function lockSession(tx: Tx, taskId: string) {
  const task = await signinTask(tx, taskId, true);
  const row = await lockLinkedinConnection(tx);
  return { task, row, current: row.signinTaskId === taskId && row.signinOutcome === null };
}

/** Ends a session whose task stopped, whose worker went quiet, or whose window passed, so no stale link survives. */
async function settleStaleSignin(tx: Tx, now: Date) {
  const seen = await readLinkedinConnection(tx);
  if (!seen?.signinTaskId || seen.signinOutcome !== null) return;
  if (!staleSigninOutcome(seen, await signinTask(tx, seen.signinTaskId), now)) return;
  const { task, row, current } = await lockSession(tx, seen.signinTaskId);
  const outcome = current ? staleSigninOutcome(row, task, now) : null;
  if (!outcome || !task) return;
  // Record why it ended before cancelling, which would otherwise record "cancelled".
  await endLinkedinSignin(tx, task.id, outcome, now);
  if (task.status === "queued" || task.status === "running") {
    await cancelAgentTask(task.id, outcome === "expired" ? "The LinkedIn sign-in window closed" : "The LinkedIn sign-in worker stopped responding", now, tx);
  }
}

export type LinkedinCard = { state: LinkedinCardState; assistantLabel: string };

/** The Settings card's state. Returns null while LinkedIn is not a search source. */
export async function getLinkedinCard(now = new Date()): Promise<LinkedinCard | null> {
  if (!hasDatabase()) return null;
  const execution = await getAgentExecutionSettings();
  if (!execution.searchSources.includes("linkedin")) return null;
  await eraseExpiredSigninLink(getDb());
  return getDb().transaction(async (tx) => {
    await settleStaleSignin(tx, now);
    const [workspace, [read]] = await Promise.all([
      getWorkspace(tx),
      tx.select({ at: sql<Date | null>`max(${linkedinSearchPages.createdAt})`.mapWith(linkedinSearchPages.createdAt) }).from(linkedinSearchPages),
    ]);
    // The connection and its task in one statement, so a finish committed in
    // between cannot leave an old link beside a still-running task.
    const [joined] = await tx.select({ row: linkedinConnection, taskId: agentTasks.id, taskStatus: agentTasks.status, taskLease: agentTasks.leaseExpiresAt })
      .from(linkedinConnection).leftJoin(agentTasks, eq(agentTasks.id, linkedinConnection.signinTaskId))
      .where(eq(linkedinConnection.id, WORKSPACE_ID)).limit(1);
    const row = joined?.row ?? null;
    const task = joined?.taskId && joined.taskStatus ? { id: joined.taskId, status: joined.taskStatus, leaseExpiresAt: joined.taskLease } : null;
    // Decide visibility at the end of the reads, not when the request began.
    return { state: linkedinCardState({ row, task, lastReadAt: read?.at ?? null, now: new Date() }), assistantLabel: workspace.assistantLabel };
  });
}

async function searchWorkerOnline(tx: Tx, executor: string, now: Date) {
  if (executor === "unassigned" || executor === "api") return false;
  const [contact] = await tx.select({ workerId: agentWorkerContacts.workerId }).from(agentWorkerContacts).where(and(
    eq(agentWorkerContacts.executor, executor as "codex" | "hermes"),
    gt(agentWorkerContacts.lastSeenAt, new Date(now.getTime() - WORKER_OFFLINE_MS)),
  )).limit(1);
  return Boolean(contact);
}

/**
 * Queues a sign-in session for the search worker. It is claimed before other
 * queued work. One session at a time: pressing again keeps the current one.
 */
export async function startLinkedinSignin(now = new Date()) {
  await eraseExpiredSigninLink(getDb());
  const outcome = await getDb().transaction(async (tx) => {
    // One start at a time, so two quick presses cannot create two sessions.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${WORKSPACE_ID}:linkedin-signin-start`}))`);
    const [execution, workspace] = await Promise.all([getAgentExecutionSettings(tx), getWorkspace(tx)]);
    if (!execution.searchSources.includes("linkedin")) throw new LinkedinSigninUnavailable("Switch LinkedIn on as a search source first.");
    await settleStaleSignin(tx, now);
    const seen = await readLinkedinConnection(tx);
    const { task: current, row } = seen?.signinTaskId ? await lockSession(tx, seen.signinTaskId) : { task: null, row: await lockLinkedinConnection(tx) };
    if (row.signinOutcome === null && current && (current.status === "queued" || current.status === "running")) return { taskId: current.id, created: false };
    // A browser from the last session may still be running; never start a second one beside it.
    // Returned, not thrown, so the settlement above still commits.
    if (row.signinCleanupUntil && row.signinCleanupUntil > now) {
      const minutes = Math.max(1, Math.ceil((row.signinCleanupUntil.getTime() - now.getTime()) / 60_000));
      return { blocked: `The last sign-in browser is still closing. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.` };
    }
    if (!(await searchWorkerOnline(tx, execution.searchExecutor, now))) {
      return { blocked: `${workspace.assistantLabel} is offline. Try again when it’s back.` };
    }
    const windowSeconds = signinWindowSeconds();
    // A request no worker opens within the window ends as timed out.
    const requestExpiresAt = new Date(now.getTime() + windowSeconds * 1_000);
    const { task } = await enqueueAgentTask({
      kind: "linkedin_signin",
      executor: execution.searchExecutor,
      dedupeKey: `linkedin-signin:${randomUUID()}`,
      maxAttempts: 1,
      // The mode says what the session does about an account the browser already
      // holds (see linkedinSigninMode): after a sign-out or a check, only a
      // sign-in seen in the session itself connects. The worker of a browser
      // with no live view watches for it until shortly before the request ends.
      payload: { windowSeconds, mode: linkedinSigninMode(row), requestExpiresAt: requestExpiresAt.toISOString() },
    }, tx);
    await tx.update(linkedinConnection).set({
      signinTaskId: task.id, signinLiveUrl: null, signinReadyAt: null,
      signinExpiresAt: requestExpiresAt,
      signinOutcome: null, signinEndedAt: null, updatedAt: now,
    }).where(eq(linkedinConnection.id, WORKSPACE_ID));
    await tx.insert(activityLog).values({ actor: "owner", type: "linkedin_signin_started", payload: { task_id: task.id }, message: "Started a LinkedIn sign-in." });
    return { taskId: task.id, created: true };
  });
  if ("blocked" in outcome) throw new LinkedinSigninUnavailable(outcome.blocked);
  return outcome;
}

/**
 * Stops the sign-in the owner's card showed. The worker closes the hosted
 * browser; nothing is saved. A card left open from an earlier session cannot
 * cancel a newer one.
 */
export async function cancelLinkedinSignin(taskId: string, now = new Date()) {
  return getDb().transaction(async (tx) => {
    const { task, current } = await lockSession(tx, taskId);
    if (!current || !task) return false;
    if (["queued", "running", "waiting_for_user"].includes(task.status)) await cancelAgentTask(task.id, "Cancelled the LinkedIn sign-in", now, tx);
    await endLinkedinSignin(tx, task.id, "cancelled", now);
    await tx.insert(activityLog).values({ actor: "owner", type: "linkedin_signin_cancelled", payload: { task_id: task.id }, message: "Cancelled the LinkedIn sign-in." });
    return true;
  });
}

/** Only Settings gets the live URL. Home needs the phase and a shortcut to Settings. */
export async function getHomeLinkedinPhase() {
  const state = (await getLinkedinCard())?.state;
  if (state?.kind === "window_closed" && state.settling) return "finishing";
  if (state?.kind === "opening" || state?.kind === "ready" || state?.kind === "signed_out") return state.kind;
  return null;
}
