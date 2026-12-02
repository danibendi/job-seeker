import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { getDb, hasDatabase } from "@/db";
import { activityLog, agentTasks, agentWorkerContacts, linkedinConnection, linkedinSearchPages } from "@/db/schema";
import { cancelAgentTask, enqueueAgentTask, getAgentExecutionSettings } from "@/lib/agent-tasks";
import { WORKER_OFFLINE_MS } from "@/lib/assistant-status";
import { endLinkedinSignin, linkedinSignInNeeded, lockLinkedinConnection, readLinkedinConnection, signinWindowSeconds } from "@/lib/linkedin-connection-store";
import { linkedinCardState, staleSigninOutcome, type LinkedinCardState, type SigninTaskRef } from "@/lib/linkedin-connection-state";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** A message the card shows next to its button, for example when the assistant is offline. */
export class LinkedinSigninUnavailable extends Error {}

async function signinTask(tx: Tx, taskId: string | null): Promise<SigninTaskRef | null> {
  if (!taskId) return null;
  const [task] = await tx.select({ id: agentTasks.id, status: agentTasks.status, leaseExpiresAt: agentTasks.leaseExpiresAt })
    .from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1);
  return task ?? null;
}

/** Ends a session whose task stopped or whose window passed, so no stale link survives. */
async function settleStaleSignin(tx: Tx, now: Date) {
  const row = await readLinkedinConnection(tx);
  if (!row?.signinTaskId || row.signinOutcome !== null) return;
  const task = await signinTask(tx, row.signinTaskId);
  const outcome = staleSigninOutcome(row, task, now);
  if (!outcome) return;
  const locked = await lockLinkedinConnection(tx);
  if (locked.signinTaskId !== row.signinTaskId || locked.signinOutcome !== null) return;
  // Record why it ended before cancelling, which would otherwise record "cancelled".
  await endLinkedinSignin(tx, row.signinTaskId, outcome, now);
  if (task && (task.status === "queued" || task.status === "running")) {
    await cancelAgentTask(task.id, "The LinkedIn sign-in window closed", now, tx);
  }
}

export type LinkedinCard = { state: LinkedinCardState; assistantLabel: string };

/** The Settings card's state. Returns null while LinkedIn is not a search source. */
export async function getLinkedinCard(now = new Date()): Promise<LinkedinCard | null> {
  const execution = await getAgentExecutionSettings();
  if (!execution.searchSources.includes("linkedin")) return null;
  return getDb().transaction(async (tx) => {
    await settleStaleSignin(tx, now);
    const [row, workspace, [read]] = await Promise.all([
      readLinkedinConnection(tx),
      getWorkspace(tx),
      tx.select({ at: sql<Date | null>`max(${linkedinSearchPages.createdAt})`.mapWith(linkedinSearchPages.createdAt) }).from(linkedinSearchPages),
    ]);
    const task = await signinTask(tx, row?.signinTaskId ?? null);
    return { state: linkedinCardState({ row, task, lastReadAt: read?.at ?? null, now }), assistantLabel: workspace.assistantLabel };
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
  return getDb().transaction(async (tx) => {
    const [execution, workspace] = await Promise.all([getAgentExecutionSettings(tx), getWorkspace(tx)]);
    if (!execution.searchSources.includes("linkedin")) throw new LinkedinSigninUnavailable("Switch LinkedIn on as a search source first.");
    await settleStaleSignin(tx, now);
    const row = await lockLinkedinConnection(tx);
    const current = await signinTask(tx, row.signinTaskId);
    if (row.signinOutcome === null && current && (current.status === "queued" || current.status === "running")) return { taskId: current.id, created: false };
    if (!(await searchWorkerOnline(tx, execution.searchExecutor, now))) {
      throw new LinkedinSigninUnavailable(`${workspace.assistantLabel} is offline. Try again when it’s back.`);
    }
    const windowSeconds = signinWindowSeconds();
    const { task } = await enqueueAgentTask({
      kind: "linkedin_signin",
      executor: execution.searchExecutor,
      dedupeKey: `linkedin-signin:${randomUUID()}`,
      maxAttempts: 1,
      // "switch" waits for a different account when the browser opens already signed in.
      payload: { windowSeconds, mode: row.status === "connected" ? "switch" : "connect" },
    }, tx);
    await tx.update(linkedinConnection).set({
      signinTaskId: task.id, signinLiveUrl: null, signinReadyAt: null,
      // A request no worker opens within the window ends as timed out.
      signinExpiresAt: new Date(now.getTime() + windowSeconds * 1_000),
      signinOutcome: null, signinEndedAt: null, updatedAt: now,
    }).where(eq(linkedinConnection.id, WORKSPACE_ID));
    await tx.insert(activityLog).values({ actor: "owner", type: "linkedin_signin_started", payload: { task_id: task.id }, message: "Started a LinkedIn sign-in." });
    return { taskId: task.id, created: true };
  });
}

/** Stops the current sign-in. The worker closes the hosted browser; nothing is saved. */
export async function cancelLinkedinSignin(now = new Date()) {
  return getDb().transaction(async (tx) => {
    const row = await lockLinkedinConnection(tx);
    if (!row.signinTaskId || row.signinOutcome !== null) return false;
    const [task] = await tx.select({ id: agentTasks.id }).from(agentTasks)
      .where(and(eq(agentTasks.id, row.signinTaskId), inArray(agentTasks.status, ["queued", "running", "waiting_for_user"]))).limit(1);
    if (task) await cancelAgentTask(task.id, "Cancelled the LinkedIn sign-in", now, tx);
    await endLinkedinSignin(tx, row.signinTaskId, "cancelled", now);
    return true;
  });
}

/** Home's Needs you row: LinkedIn is a search source and signed the owner out. */
export async function getLinkedinSignInNeeded() {
  if (!hasDatabase()) return false;
  const execution = await getAgentExecutionSettings();
  return linkedinSignInNeeded(getDb(), execution.searchSources);
}
