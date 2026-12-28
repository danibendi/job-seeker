import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { activityLog, agentTasks, eventsOutbox, linkedinConnection } from "@/db/schema";
import {
  isAllowedSigninLink,
  LINKEDIN_SIGNIN_CANCEL_STOP_MS,
  LINKEDIN_SIGNIN_STOP_GRACE_MS,
  linkedinCardState,
  linkedinSigninWindowSeconds,
  normalizedAccountName,
  staleSigninOutcome,
  type LinkedinSigninOutcome,
} from "@/lib/linkedin-connection-state";
import { queueLinkedinSignedOutNotification } from "@/lib/notifications";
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

/** The connection beside its own sign-in task. */
export async function readLinkedinConnectionTask(tx: Tx | ReturnType<typeof getDb>) {
  // The connection and its task in one statement, so a finish committed in
  // between cannot leave an old link beside a still-running task.
  const [joined] = await tx.select({ row: linkedinConnection, taskId: agentTasks.id, taskStatus: agentTasks.status, taskLease: agentTasks.leaseExpiresAt })
    .from(linkedinConnection).leftJoin(agentTasks, eq(agentTasks.id, linkedinConnection.signinTaskId))
    .where(eq(linkedinConnection.id, WORKSPACE_ID)).limit(1);
  return {
    row: joined?.row ?? null,
    task: joined?.taskId && joined.taskStatus ? { id: joined.taskId, status: joined.taskStatus, leaseExpiresAt: joined.taskLease } : null,
  };
}

/** What the LinkedIn card will show once Settings opens, for Home's status. Settings settles an ended session first; here it only reads as ended. */
export async function readSigninCardKind(tx: Tx | ReturnType<typeof getDb>) {
  const { row, task } = await readLinkedinConnectionTask(tx);
  const now = new Date();
  const ended = staleSigninOutcome(row, task, now);
  return linkedinCardState({ row: row && ended ? { ...row, signinOutcome: ended } : row, task, lastReadAt: null, now }).kind;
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

/**
 * A cancelled session's browser: none if no worker ever claimed it; a live
 * worker stops it within its next lease renewal. A worker that stopped renewing
 * keeps the full deadline, because its browser may still run until the provider
 * closes it.
 */
export async function cancelSigninCleanup(tx: Tx, task: Pick<TaskRow, "id" | "kind" | "startedAt" | "status" | "leaseExpiresAt">, now = new Date()) {
  if (task.kind !== "linkedin_signin") return;
  const neverClaimed = task.status === "queued" || !task.startedAt;
  const liveWorker = task.status === "running" && task.leaseExpiresAt !== null && task.leaseExpiresAt > now;
  if (!neverClaimed && !liveWorker) return;
  const until = neverClaimed ? null : new Date(now.getTime() + LINKEDIN_SIGNIN_CANCEL_STOP_MS);
  await tx.update(linkedinConnection).set({
    signinCleanupUntil: until === null ? null : sql`least(coalesce(${linkedinConnection.signinCleanupUntil}, ${until.toISOString()}::timestamptz), ${until.toISOString()}::timestamptz)`,
    updatedAt: now,
  }).where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.signinTaskId, task.id)));
}

/** A claimed session may run a hosted browser until this deadline unless the worker reports its stop. */
export async function startSigninCleanup(tx: Tx, taskId: string, until: Date, now = new Date()) {
  await tx.update(linkedinConnection).set({ signinCleanupUntil: until, updatedAt: now })
    .where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.signinTaskId, taskId)));
}

/**
 * Erase a link whose window has passed, keeping the session for a timely
 * finish. Run it in its own short transaction: holding the connection lock
 * while waiting for a task lock would invert the task tools' lock order.
 */
export async function eraseExpiredSigninLink(db: ReturnType<typeof getDb>) {
  await db.update(linkedinConnection).set({ signinLiveUrl: null })
    .where(and(eq(linkedinConnection.id, WORKSPACE_ID), sql`${linkedinConnection.signinLiveUrl} is not null`, sql`${linkedinConnection.signinExpiresAt} <= clock_timestamp()`));
}

/**
 * The task row is already locked by the task capability; the connection is
 * locked second, the same order as owner Cancel. Waiting on that lock can
 * outlast the lease, so the lease is checked again with database time.
 */
async function requireCurrentSession(tx: Tx, task: TaskRow) {
  if (task.kind !== "linkedin_signin") throw new WorkerHttpError("Capability is not available for this task kind", 403);
  const row = await lockLinkedinConnection(tx);
  if (row.signinTaskId !== task.id || row.signinOutcome !== null) throw new WorkerHttpError("This LinkedIn sign-in is no longer current", 409);
  const [lease] = await tx.select({ live: sql<boolean>`${agentTasks.leaseExpiresAt} > clock_timestamp()` }).from(agentTasks).where(eq(agentTasks.id, task.id));
  if (!lease?.live) throw new WorkerHttpError("Task claim is invalid or expired", 403);
  return row;
}

/** The worker hands over the hosted browser's live link. The window starts now. */
export async function openLinkedinSignin(task: TaskRow, input: { live_url: string }, tx: Tx) {
  const row = await requireCurrentSession(tx, task);
  // One window per session: a second open cannot extend it.
  if (row.signinReadyAt) throw new WorkerHttpError("This LinkedIn sign-in is already open", 409);
  // A request that waited past its own deadline opens no new window.
  const [inTime] = await tx.select({ ok: sql<boolean>`${linkedinConnection.signinExpiresAt} > clock_timestamp()` }).from(linkedinConnection).where(eq(linkedinConnection.id, WORKSPACE_ID));
  if (!inTime?.ok) throw new WorkerHttpError("This LinkedIn sign-in request has expired", 409);
  if (!isAllowedSigninLink(input.live_url)) throw new WorkerHttpError("The sign-in link must be the provider's HTTPS live view", 400);
  const now = new Date();
  // The session's own window, fixed when it was requested; a later setting applies to new sessions.
  const requested = task.payload.windowSeconds;
  const windowSeconds = typeof requested === "number" && Number.isInteger(requested) && requested >= 60 && requested <= 1_800 ? requested : signinWindowSeconds();
  const expiresAt = new Date(now.getTime() + windowSeconds * 1_000);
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
    // A sign-in seen after the window closed saves nothing. The worker may
    // report a little after the window while it stops the browser.
    // Only an opened window gets the stop grace, as in the reader's settlement.
    const [onTime] = await tx.select({ ok: sql<boolean>`${linkedinConnection.signinExpiresAt} + case when ${linkedinConnection.signinReadyAt} is null then interval '0' else make_interval(secs => ${LINKEDIN_SIGNIN_STOP_GRACE_MS / 1_000}) end > clock_timestamp()` })
      .from(linkedinConnection).where(eq(linkedinConnection.id, WORKSPACE_ID));
    if (!onTime?.ok) {
      await endLinkedinSignin(tx, task.id, "expired", now);
      await tx.update(linkedinConnection).set({ signinCleanupUntil: null }).where(eq(linkedinConnection.id, WORKSPACE_ID));
      return { status: row.status, outcome: "expired" };
    }
    await tx.update(linkedinConnection).set({
      status: "connected", accountName, connectedAt: now, signedOutAt: null,
      signinLiveUrl: null, signinOutcome: "connected", signinEndedAt: now, signinCleanupUntil: null, updatedAt: now,
    }).where(eq(linkedinConnection.id, WORKSPACE_ID));
    const payload = { task_id: task.id, previous_status: row.status };
    await tx.insert(eventsOutbox).values({ type: "linkedin_connected", payload });
    await tx.insert(activityLog).values({ actor: "system", type: "linkedin_connected", payload, message: `Connected LinkedIn as ${accountName}.` });
    return { status: "connected" };
  }
  await endLinkedinSignin(tx, task.id, input.outcome, now);
  // The worker reports only after it confirmed the browser stopped.
  await tx.update(linkedinConnection).set({ signinCleanupUntil: null }).where(eq(linkedinConnection.id, WORKSPACE_ID));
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
export async function markLinkedinSignedOut(tx: Tx, taskId: string, connectedAt: string | null, now = new Date()) {
  // Only the connection this search was admitted with: a search still running
  // from before a reconnect must not sign out the new connection.
  const generation = connectedAt ? new Date(connectedAt) : null;
  const sameConnection = generation && !Number.isNaN(generation.getTime())
    ? sql`date_trunc('milliseconds', ${linkedinConnection.connectedAt}) = ${generation.toISOString()}::timestamptz`
    : isNull(linkedinConnection.connectedAt);
  const [updated] = await tx.update(linkedinConnection).set({ status: "signed_out", signedOutAt: now, updatedAt: now })
    .where(and(eq(linkedinConnection.id, WORKSPACE_ID), eq(linkedinConnection.status, "connected"), sameConnection)).returning({ id: linkedinConnection.id });
  if (!updated) return false;
  const payload = { task_id: taskId, signed_out_at: now.toISOString() };
  // An outside notifier can deliver this event; Home's Needs you works without one.
  await tx.insert(eventsOutbox).values({ type: "linkedin_signed_out", payload });
  // The app's own phone notifications (DEV-121) tell the owner once per sign-out.
  await queueLinkedinSignedOutNotification(tx, now);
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

/**
 * Runs a sign-in tool call. A storage error can quote the query's parameters,
 * which include the sign-in link, and the MCP server would return that message
 * to the worker. Only this module's own fixed messages pass through.
 */
export async function withoutSigninSecrets<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WorkerHttpError) throw new WorkerHttpError(error.message, error.status);
    throw new WorkerHttpError("The LinkedIn sign-in could not be saved", 500);
  }
}
