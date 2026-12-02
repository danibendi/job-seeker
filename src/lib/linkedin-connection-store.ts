import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { activityLog, agentTasks, eventsOutbox, linkedinConnection } from "@/db/schema";
import {
  isAllowedSigninLink,
  linkedinSigninWindowSeconds,
  normalizedAccountName,
  type LinkedinSigninOutcome,
} from "@/lib/linkedin-connection-state";
import { WORKSPACE_ID } from "@/lib/workspace-values";
import { WorkerHttpError } from "@/lib/worker-auth";

// Low-level reads and writes of the owner's LinkedIn connection. This module
// must not import agent-tasks: task claim and completion call into it.

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type TaskRow = typeof agentTasks.$inferSelect;
export type LinkedinConnectionRecord = typeof linkedinConnection.$inferSelect;

export function signinWindowSeconds() {
  return linkedinSigninWindowSeconds(process.env.COMPASS_LINKEDIN_SIGNIN_MINUTES);
}

export async function readLinkedinConnection(tx: Tx | ReturnType<typeof getDb>): Promise<LinkedinConnectionRecord | null> {
  const [row] = await tx.select().from(linkedinConnection).where(eq(linkedinConnection.id, WORKSPACE_ID)).limit(1);
  return row ?? null;
}

/** Locks the single connection row, creating it on first use. */
export async function lockLinkedinConnection(tx: Tx): Promise<LinkedinConnectionRecord> {
  await tx.insert(linkedinConnection).values({ id: WORKSPACE_ID }).onConflictDoNothing({ target: linkedinConnection.id });
  const [row] = await tx.select().from(linkedinConnection).where(eq(linkedinConnection.id, WORKSPACE_ID)).for("update").limit(1);
  if (!row) throw new Error("LinkedIn connection could not be read");
  return row;
}

/**
 * Ends a sign-in session: erases its link and records how it ended, unless an
 * outcome is already recorded. Safe to call from any terminal task transition.
 */
export async function endLinkedinSignin(tx: Tx, taskId: string, outcome: LinkedinSigninOutcome, now = new Date()) {
  await tx.update(linkedinConnection).set({
    signinLiveUrl: null,
    signinOutcome: sql`coalesce(${linkedinConnection.signinOutcome}, ${outcome})`,
    signinEndedAt: sql`coalesce(${linkedinConnection.signinEndedAt}, ${now.toISOString()}::timestamptz)`,
    updatedAt: now,
  }).where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.signinTaskId, taskId)));
}

/** A task leaving the running state takes its sign-in link with it. */
export async function endSigninForTask(tx: Tx, task: Pick<TaskRow, "id" | "kind">, outcome: LinkedinSigninOutcome, now = new Date()) {
  if (task.kind === "linkedin_signin") await endLinkedinSignin(tx, task.id, outcome, now);
}

async function requireCurrentSession(tx: Tx, task: TaskRow) {
  if (task.kind !== "linkedin_signin") throw new WorkerHttpError("Capability is not available for this task kind", 403);
  const row = await lockLinkedinConnection(tx);
  if (row.signinTaskId !== task.id || row.signinOutcome !== null) throw new WorkerHttpError("This LinkedIn sign-in is no longer current", 409);
  return row;
}

/** The worker hands over the hosted browser's live link. The window starts now. */
export async function openLinkedinSignin(task: TaskRow, input: { live_url: string }, tx: Tx) {
  await requireCurrentSession(tx, task);
  if (!isAllowedSigninLink(input.live_url)) throw new WorkerHttpError("The sign-in link must be the provider's HTTPS live view", 400);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + signinWindowSeconds() * 1_000);
  await tx.update(linkedinConnection).set({ signinLiveUrl: input.live_url, signinReadyAt: now, signinExpiresAt: expiresAt, updatedAt: now })
    .where(eq(linkedinConnection.id, WORKSPACE_ID));
  return { expires_at: expiresAt.toISOString(), window_seconds: Math.round((expiresAt.getTime() - now.getTime()) / 1_000) };
}

/**
 * The worker reports how the session ended, after it has stopped the browser.
 * Only a session that saw exactly one signed-in account can connect.
 */
export async function finishLinkedinSignin(task: TaskRow, input: { outcome: "connected" | "expired" | "failed"; account_name?: string }, tx: Tx) {
  const row = await requireCurrentSession(tx, task);
  const now = new Date();
  if (input.outcome === "connected") {
    const accountName = normalizedAccountName(input.account_name ?? "");
    if (!accountName) throw new WorkerHttpError("A connected sign-in needs the account name LinkedIn showed", 400);
    await tx.update(linkedinConnection).set({
      status: "connected", accountName, connectedAt: now, signedOutAt: null,
      signinLiveUrl: null, signinOutcome: "connected", signinEndedAt: now, updatedAt: now,
    }).where(eq(linkedinConnection.id, WORKSPACE_ID));
    const payload = { task_id: task.id, previous_status: row.status };
    await tx.insert(eventsOutbox).values({ type: "linkedin_connected", payload });
    await tx.insert(activityLog).values({ actor: "system", type: "linkedin_connected", payload, message: `Connected LinkedIn as ${accountName}.` });
    return { status: "connected" };
  }
  await endLinkedinSignin(tx, task.id, input.outcome, now);
  await tx.insert(activityLog).values({
    actor: "system", type: input.outcome === "expired" ? "linkedin_signin_expired" : "linkedin_signin_failed", payload: { task_id: task.id },
    message: input.outcome === "expired" ? "The LinkedIn sign-in closed before anyone signed in. Nothing was saved." : "The LinkedIn sign-in could not be completed.",
  });
  return { status: row.status };
}

/**
 * LinkedIn showed no signed-in account, a challenge or another account during
 * a search. Searches skip LinkedIn until the owner signs in again.
 */
export async function markLinkedinSignedOut(tx: Tx, taskId: string, now = new Date()) {
  const [updated] = await tx.update(linkedinConnection).set({ status: "signed_out", signedOutAt: now, updatedAt: now })
    .where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.status, "connected"))).returning({ id: linkedinConnection.id });
  if (!updated) return false;
  const payload = { task_id: taskId, signed_out_at: now.toISOString() };
  // A phone notifier can deliver this event; Home's Needs you works without one.
  await tx.insert(eventsOutbox).values({ type: "linkedin_signed_out", payload });
  await tx.insert(activityLog).values({ actor: "system", type: "linkedin_signed_out", payload, message: "LinkedIn signed you out. Searches skip LinkedIn until you sign in again." });
  return true;
}

/** Owner-facing: true when Home should ask the owner to sign in to LinkedIn again. */
export async function linkedinSignInNeeded(db: ReturnType<typeof getDb>, sources: readonly string[]) {
  if (!sources.includes("linkedin")) return false;
  const [row] = await db.select({ status: linkedinConnection.status }).from(linkedinConnection)
    .where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.status, "signed_out"))).limit(1);
  return Boolean(row);
}
